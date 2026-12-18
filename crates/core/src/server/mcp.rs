use std::io::{BufRead, BufReader, Read, Write};

use serde_json::{json, Value};

use crate::error::CoreError;
use crate::shell;

use crate::netproxy::{Proxy, Rules};

use super::{Event, Server};

const MAX_LINE_BYTES: usize = 1024 * 1024;
const MAX_ENVIRONMENT: usize = 100;
const MAX_ENV_VALUE_BYTES: usize = 32 * 1024;
const MAX_SCOPE_NETWORK: usize = 50;

/// One external MCP stdio server owned and confined by this core.
pub struct McpProcess {
    process: shell::Piped,
    writer: Box<dyn Write + Send>,
    command: String,
    generation: u64,
    /// A narrowed-network server's own proxy, with the server's own list:
    /// the pair rebuilds the narrowed rules when the command list changes.
    pub(super) proxy: Option<(Proxy, Vec<String>)>,
}

/// The scope an MCP server is confined to (ADR 0090). Under a signed policy
/// the bundle's fields decide and the host's `scope` parameter is ignored;
/// unsigned, the host's words stand for themselves.
fn scope(
    params: &Value,
    policy: &crate::bundle::Bundle,
    command: &str,
) -> Result<(Option<String>, Option<Vec<String>>), CoreError> {
    if policy.signed {
        let server = policy
            .mcp_servers
            .iter()
            .find(|server| server.command == command);
        return Ok((
            server.and_then(|server| server.dir.clone()),
            server.and_then(|server| server.network.clone()),
        ));
    }
    let Some(scope) = params.get("scope") else {
        return Ok((None, None));
    };
    let scope = scope
        .as_object()
        .ok_or_else(|| CoreError::InvalidArgs("mcp.start scope must be an object".into()))?;
    let dir = scope
        .get("dir")
        .map(|value| {
            let dir = value
                .as_str()
                .filter(|dir| !dir.is_empty() && dir.len() <= 500)
                .ok_or_else(|| {
                    CoreError::InvalidArgs("mcp.start scope.dir must be a path".into())
                })?;
            if dir.starts_with('/') || dir.contains("..") || dir.contains(':') {
                return Err(CoreError::InvalidArgs(
                    "mcp.start scope.dir must stay inside the workspace".into(),
                ));
            }
            Ok(dir.to_owned())
        })
        .transpose()?;
    let network = scope
        .get("network")
        .map(|value| {
            let listed = value
                .as_array()
                .filter(|list| list.len() <= MAX_SCOPE_NETWORK)
                .ok_or_else(|| {
                    CoreError::InvalidArgs("mcp.start scope.network must be a small list".into())
                })?;
            listed
                .iter()
                .map(|pattern| {
                    let pattern = pattern.as_str().ok_or_else(|| {
                        CoreError::InvalidArgs("mcp.start scope.network needs strings".into())
                    })?;
                    if !crate::netproxy::valid_pattern(pattern) {
                        return Err(CoreError::InvalidArgs(format!(
                            "\"{pattern}\" is not a valid network destination"
                        )));
                    }
                    Ok(pattern.to_owned())
                })
                .collect::<Result<Vec<_>, CoreError>>()
        })
        .transpose()?;
    Ok((dir, network))
}

fn text<'a>(params: &'a Value, key: &str) -> Option<&'a str> {
    params.get(key).and_then(Value::as_str)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 120 && !id.chars().any(char::is_control)
}

fn notification(method: &str, params: Value) -> String {
    json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string()
}

impl Server {
    /// Starts one MCP stdio server inside the same confinement as a command.
    /// The core owns the process and forwards its stdout one line at a time.
    pub(super) fn mcp_start(&mut self, params: &Value) -> Result<Value, CoreError> {
        let id = text(params, "id")
            .filter(|id| valid_id(id))
            .ok_or_else(|| CoreError::InvalidArgs("mcp.start needs a usable id".into()))?
            .to_owned();
        let command = text(params, "command")
            .map(str::trim)
            .filter(|command| !command.is_empty() && command.len() <= 4000)
            .ok_or_else(|| CoreError::InvalidArgs("mcp.start needs a command".into()))?
            .to_owned();
        if self.mcp.contains_key(&id) {
            return Err(CoreError::InvalidArgs(
                "an MCP server with this id is already running".into(),
            ));
        }
        if self.policy.signed
            && !self
                .policy
                .mcp_servers
                .iter()
                .any(|server| server.command == command)
        {
            self.audit.record(
                "mcp",
                &id,
                "denied",
                "not among the signed policy's servers",
            );
            return Err(CoreError::PolicyRejected(
                "the signed policy does not permit this MCP server".into(),
            ));
        }
        let mut environment = Vec::new();
        if let Some(values) = params.get("env") {
            let values = values
                .as_object()
                .filter(|values| values.len() <= MAX_ENVIRONMENT)
                .ok_or_else(|| {
                    CoreError::InvalidArgs("mcp.start env must be a small object".into())
                })?;
            for (name, value) in values {
                let value = value.as_str().ok_or_else(|| {
                    CoreError::InvalidArgs("MCP environment values must be strings".into())
                })?;
                if name.is_empty()
                    || name.contains('=')
                    || name.contains('\0')
                    || value.contains('\0')
                    || value.len() > MAX_ENV_VALUE_BYTES
                {
                    return Err(CoreError::InvalidArgs(
                        "MCP environment contains an unusable name or value".into(),
                    ));
                }
                environment.push((name.clone(), value.to_owned()));
            }
        }
        let (dir, network) = scope(params, &self.policy, &command)?;
        let root = match &dir {
            Some(dir) => self.workspace.resolve(dir).map_err(|error| {
                CoreError::PolicyRejected(format!("the MCP server's dir is not usable: {error}"))
            })?,
            None => self.workspace.root().to_path_buf(),
        };
        let events = self
            .commands
            .as_ref()
            .map(|commands| commands.events.clone())
            .ok_or_else(|| {
                CoreError::Unavailable("interactive MCP requires the core event loop".into())
            })?;
        // A narrowed destination list gets a proxy of its own, AND-ed with the
        // command list so a server can only lose reach, never gain it.
        let narrowed = match &network {
            Some(allow) => Some(
                Proxy::start(
                    Rules {
                        open: false,
                        allow: allow.clone(),
                        extra: Some(Box::new(self.network_rules())),
                    },
                    self.proxy_upstream(),
                )
                .map_err(|error| {
                    CoreError::NetworkUnavailable(format!(
                        "the server's own allowlist proxy could not start: {error}"
                    ))
                })?,
            ),
            None => None,
        };
        let proxy = match &narrowed {
            Some(proxy) => Some(proxy.addr),
            None => self.proxy_for_commands()?,
        };
        let mut process = shell::Piped::start(&root, &command, proxy, &environment)
            .map_err(CoreError::Execution)?;
        let writer = process
            .stdin
            .take()
            .ok_or_else(|| CoreError::Execution("the MCP server's stdin is unavailable".into()))?;
        let stdout = process
            .stdout
            .take()
            .ok_or_else(|| CoreError::Execution("the MCP server's stdout is unavailable".into()))?;
        let key = id.clone();
        let generation = self.next_mcp;
        self.next_mcp += 1;
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut bytes = Vec::new();
            loop {
                bytes.clear();
                // A server may not use stdout as a memory-corruption or
                // denial-of-service channel: one protocol line is bounded just
                // like one line written into it. `take` is rebuilt for every
                // line because it counts bytes cumulatively.
                let count = reader
                    .by_ref()
                    .take((MAX_LINE_BYTES + 1) as u64)
                    .read_until(b'\n', &mut bytes);
                match count {
                    Ok(0) => {
                        let _ = events.send(Event::McpEnded {
                            id: key,
                            generation,
                            error: None,
                        });
                        break;
                    }
                    Ok(_) if bytes.len() > MAX_LINE_BYTES => {
                        let _ = events.send(Event::McpEnded {
                            id: key,
                            generation,
                            error: Some("the MCP protocol line is too long".to_owned()),
                        });
                        break;
                    }
                    Ok(_) => {
                        while matches!(bytes.last(), Some(b'\n' | b'\r')) {
                            bytes.pop();
                        }
                        let line = String::from_utf8_lossy(&bytes).into_owned();
                        if events
                            .send(Event::McpOutput {
                                id: key.clone(),
                                generation,
                                line,
                            })
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(error) => {
                        let _ = events.send(Event::McpEnded {
                            id: key,
                            generation,
                            error: Some(error.to_string()),
                        });
                        break;
                    }
                }
            }
        });
        let detail = match (&dir, &network) {
            (None, None) => command.clone(),
            (dir, network) => format!(
                "{command} [dir={}, network={}]",
                dir.as_deref().unwrap_or("workspace"),
                network.as_ref().map_or("as commands".to_owned(), |list| {
                    format!("{} destination(s)", list.len())
                })
            ),
        };
        self.audit.record("mcp", &id, "started", &detail);
        self.mcp.insert(
            id,
            McpProcess {
                process,
                writer,
                command,
                generation,
                proxy: narrowed.map(|proxy| (proxy, network.unwrap_or_default())),
            },
        );
        Ok(json!({ "started": true }))
    }

    /// Writes one newline-terminated JSON-RPC message to a server.
    pub(super) fn mcp_write(&mut self, params: &Value) -> Result<Value, CoreError> {
        let id = text(params, "id")
            .filter(|id| valid_id(id))
            .ok_or_else(|| CoreError::InvalidArgs("mcp.write needs a usable id".into()))?;
        let line = text(params, "line")
            .filter(|line| !line.is_empty() && line.len() <= MAX_LINE_BYTES)
            .ok_or_else(|| CoreError::InvalidArgs("mcp.write needs one line".into()))?;
        if line.chars().any(char::is_control) {
            return Err(CoreError::InvalidArgs(
                "an MCP protocol line may not contain control characters".into(),
            ));
        }
        let server = self
            .mcp
            .get_mut(id)
            .ok_or_else(|| CoreError::NotFound("the MCP server is not running".into()))?;
        if server.process.exit().is_some() {
            return Err(CoreError::NotFound("the MCP server has exited".into()));
        }
        let written = server
            .writer
            .write_all(line.as_bytes())
            .and_then(|()| server.writer.write_all(b"\n"))
            .and_then(|()| server.writer.flush());
        if let Err(error) = written {
            let detail = server.process.last_error(300);
            return Err(CoreError::Execution(format!(
                "could not write to the MCP server: {error}{}",
                if detail.is_empty() {
                    String::new()
                } else {
                    format!("; {detail}")
                }
            )));
        }
        Ok(json!({}))
    }

    /// Stops a server and its process tree. Unknown ids are not an error.
    pub(super) fn mcp_stop(&mut self, params: &Value) -> Result<Value, CoreError> {
        let id = text(params, "id")
            .filter(|id| valid_id(id))
            .ok_or_else(|| CoreError::InvalidArgs("mcp.stop needs a usable id".into()))?;
        if let Some(server) = self.mcp.remove(id) {
            self.audit
                .record("mcp", id, "stopped", "stopped by the host");
            drop(server);
            return Ok(json!({ "stopped": true }));
        }
        Ok(json!({ "stopped": false }))
    }

    /// Emits one stdout line if the server is still known.
    pub(super) fn mcp_output(&mut self, id: &str, generation: u64, line: &str) -> Option<String> {
        self.mcp
            .get(id)
            .is_some_and(|server| server.generation == generation)
            .then(|| notification("mcp.output", json!({ "id": id, "line": line })))
    }

    /// Reports the end of a server once, and drops whatever is left of it.
    pub(super) fn mcp_exit(
        &mut self,
        id: &str,
        generation: u64,
        error: Option<&str>,
    ) -> Option<String> {
        if self
            .mcp
            .get(id)
            .is_none_or(|server| server.generation != generation)
        {
            return None;
        }
        let mut server = self.mcp.remove(id)?;
        let exit = server.process.exit().map(str::to_owned);
        let stderr = server.process.last_error(500);
        let mut parts = Vec::new();
        if let Some(error) = error {
            parts.push(format!("stdout could not be read: {error}"));
        }
        if let Some(exit) = exit {
            parts.push(exit);
        } else {
            parts.push("stdout closed".to_owned());
        }
        let detail = parts.join(": ").chars().take(500).collect::<String>();
        self.audit.record("mcp", id, "exited", &detail);
        // The host is shown the server's own stderr to explain the failure, but
        // that text is not put on the audit record: it is program output and may
        // echo data the server was trusted with.
        let shown = if stderr.is_empty() {
            detail
        } else {
            format!("{detail}: {stderr}").chars().take(800).collect()
        };
        Some(notification(
            "mcp.exit",
            json!({ "id": id, "detail": shown, "command": server.command }),
        ))
    }
}
