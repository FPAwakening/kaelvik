//! The policy bundle: what the organization has decided the agent may do,
//! delivered as signed text. The core trusts a bundle only after checking its
//! signature against the key it was started with, so neither the interface nor
//! the agent can substitute their own.

use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::{json, Value};

use crate::netproxy::Rules;

/// One stage of a procedure: what it is for and which tools it may use.
pub struct Step {
    pub title: String,
    pub tools: Vec<String>,
    pub prompt: String,
}

/// A fixed sequence of steps, each ending with the user's approval.
pub struct Procedure {
    pub id: String,
    pub title: String,
    pub steps: Vec<Step>,
}

/// Whether browser pages face the network rules along one dimension, as a signed bundle says.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum BrowserRule {
    /// They do, and the person cannot lift it.
    Enforced,
    /// They do not, and the person cannot impose it.
    Open,
    /// The person's own setting decides.
    Member,
}

/// The two dimensions browser pages are ruled along: agent-driven use and
/// the person's own hands on the page while they hold it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct BrowserNetwork {
    pub agent: BrowserRule,
    pub human: BrowserRule,
}

impl BrowserNetwork {
    /// What applies when nothing says otherwise: both dimensions confined, as pages always were.
    pub fn enforced() -> Self {
        Self {
            agent: BrowserRule::Enforced,
            human: BrowserRule::Enforced,
        }
    }
}

/// The person's own browser-network choice, per dimension: true means pages face no rules.
#[derive(Default, Clone, Copy)]
pub struct BrowserOpen {
    pub agent: bool,
    pub human: bool,
}

pub struct Bundle {
    /// Zero for the built-in bundle; signed bundles count up from one.
    pub version: u64,
    pub signed: bool,
    pub procedures: Vec<Procedure>,
    /// Where commands may connect.
    pub network: Rules,
    /// Whether browser pages face those rules, per dimension.
    pub browser_network: BrowserNetwork,
    /// Commands that must succeed before work can be submitted for review.
    pub gates: Vec<Gate>,
    /// The organization's coding standards, given to the agent as written.
    pub standards: String,
    /// The repository this bundle was issued for; `None` for a workspace that is not one.
    pub repository: Option<String>,
    /// Set when the repository is a registered project: what the person may have the agent do there.
    pub project: Option<Scope>,
    /// The external (MCP) servers the organization permits; absent means none while its policy is in force.
    pub mcp_servers: Vec<McpServer>,
    /// Commands the organization runs at moments in the agent's work; absent means none while its policy is in force.
    pub hooks: Vec<OrgHook>,
    /// What the organization decides about the extension market, as checked here; `None` leaves it to the person.
    pub extensions: Option<Value>,
    /// The organization's permission rules and protected paths; empty means only the built-in ones.
    pub permissions: crate::rules::RuleSet,
    /// Whether the organization records session replays of this project (ADR 0027). The core only
    /// reports it; the host acts on it, and the default is the privacy-preserving one.
    pub record_sessions: bool,
    /// When the bundle stops being current, in milliseconds since the epoch; `0` for the built-in
    /// policy, which never expires. A signed bundle past this instant still loads — read-only.
    pub expires_at: u64,
    /// Who can approve what a policy refusal blocks (FR-AC-11): the logins the
    /// organization named at issue time, empty under the built-in bundle.
    pub approvers: Vec<String>,
    /// The organization's outbound-masking rule; `None` leaves the person's own setting.
    pub dlp: Option<DlpRule>,
}

/// How a signed bundle says outbound content is masked before it reaches a model.
pub struct DlpRule {
    /// Which tiers apply: "off" masks nothing, "secrets" keeps only credential
    /// shapes, named secrets and the organization's domains; "full" also masks
    /// personal identifiers and private addresses.
    pub scope: String,
    /// Whether masked spans carry placeholders the host restores in file-tool arguments.
    pub restore: bool,
    /// The organization's rule switches; `None` leaves the person's own rules untouched.
    pub rules: Option<DlpRules>,
}

/// The rule switches a policy's `dlp` carries.
pub struct DlpRules {
    /// How much room the person's own rules keep: "only" replaces them, "merge"
    /// unions both sides' masking, "off" leaves only the person's rules in force.
    pub combine: String,
    /// Built-in rule ids the organization switches off.
    pub disabled: Vec<String>,
    /// Extra patterns the organization layers on.
    pub custom: Vec<DlpCustom>,
    /// Internal hostnames the org-domain rule masks; the policy's own list,
    /// kept apart from the network allowlist.
    pub domains: Vec<String>,
}

/// One pattern the organization adds to the masking pass.
pub struct DlpCustom {
    pub name: String,
    /// A JavaScript regex source; the client compiles it, this side only checks it is present.
    pub pattern: String,
    /// Which capture group to mask; 0 masks the whole match.
    pub group: u64,
    /// Match without regard to case.
    pub insensitive: bool,
}

/// The `rules` object inside a bundle's `dlp`: `None` when absent, an error when malformed.
fn dlp_rules(value: Option<&Value>) -> Result<Option<DlpRules>, String> {
    let Some(given) = value else {
        return Ok(None);
    };
    if matches!(given, Value::Null) {
        return Ok(None);
    }
    if !given.is_object() {
        return Err("the bundle's dlp rules is not an object".to_string());
    }
    let combine = match given.get("combine") {
        None | Some(Value::Null) => "only".to_string(),
        Some(Value::String(name)) if name == "only" || name == "merge" || name == "off" => {
            name.clone()
        }
        Some(_) => {
            return Err(
                "the bundle's dlp rules combine is not \"only\", \"merge\" or \"off\"".to_string(),
            );
        }
    };
    let mut disabled: Vec<String> = Vec::new();
    if let Some(list) = given.get("disabled") {
        let Some(list) = list.as_array() else {
            return Err("the bundle's dlp rules disabled is not a list".to_string());
        };
        for entry in list {
            match entry.as_str() {
                Some(id) if !id.is_empty() => disabled.push(id.to_string()),
                _ => return Err("the bundle's dlp rules disabled holds a non-string".to_string()),
            }
        }
    }
    let mut custom: Vec<DlpCustom> = Vec::new();
    if let Some(list) = given.get("custom") {
        let Some(list) = list.as_array() else {
            return Err("the bundle's dlp rules custom is not a list".to_string());
        };
        for entry in list {
            let name = entry.get("name").and_then(Value::as_str).unwrap_or("");
            let pattern = entry.get("pattern").and_then(Value::as_str).unwrap_or("");
            if name.trim().is_empty() || pattern.is_empty() {
                return Err(
                    "the bundle's dlp rules custom entry lacks a name or pattern".to_string(),
                );
            }
            let group = match entry.get("group") {
                None | Some(Value::Null) => 0,
                Some(Value::Number(n)) => n
                    .as_u64()
                    .ok_or("the bundle's dlp rules custom group is not a positive integer")?,
                _ => {
                    return Err(
                        "the bundle's dlp rules custom group is not a positive integer".to_string(),
                    );
                }
            };
            let insensitive = match entry.get("insensitive") {
                None | Some(Value::Null) => false,
                Some(Value::Bool(on)) => *on,
                _ => {
                    return Err(
                        "the bundle's dlp rules custom insensitive is not a boolean".to_string()
                    );
                }
            };
            custom.push(DlpCustom {
                name: name.to_string(),
                pattern: pattern.to_string(),
                group,
                insensitive,
            });
        }
    }
    let mut domains: Vec<String> = Vec::new();
    if let Some(list) = given.get("domains") {
        let Some(list) = list.as_array() else {
            return Err("the bundle's dlp rules domains is not a list".to_string());
        };
        for entry in list {
            match entry.as_str().map(str::trim) {
                Some(host) if !host.is_empty() && host.len() <= 200 && host_like(host) => {
                    let host = host.to_lowercase();
                    if !domains.contains(&host) {
                        domains.push(host);
                    }
                }
                _ => {
                    return Err("the bundle's dlp rules domains holds a non-host entry".to_string());
                }
            }
        }
    }
    Ok(Some(DlpRules {
        combine,
        disabled,
        custom,
        domains,
    }))
}

/// One internal-host entry as the bundle takes it: `name` or `*.name`, an
/// optional port; the client's own check is the same shape.
fn host_like(entry: &str) -> bool {
    let body = entry.strip_prefix("*.").unwrap_or(entry);
    let (host, port) = match body.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (body, None),
    };
    let host_ok = !host.is_empty()
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
        && host
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric());
    let port_ok = match port {
        None => true,
        Some(port) => {
            !port.is_empty() && port.len() <= 5 && port.chars().all(|c| c.is_ascii_digit())
        }
    };
    host_ok && port_ok
}

/// A bundle whose signature and contents checked out, classified against the clock.
pub enum Verified {
    /// Signed, well-formed and still within its validity.
    Current(Bundle),
    /// Signed and well-formed but past `expiresAt`: it still loads, degraded to read-only
    /// (FR-AC-13), rather than rejected into the unrestricted built-in policy.
    Expired(Bundle),
}

/// The kinds of extension a policy may allow.
pub const EXTENSION_TYPES: [&str; 8] = [
    "hero-card",
    "theme",
    "skill",
    "mcp",
    "sop",
    "integration",
    "hook",
    "subagent",
];

/// A command the organization runs at a moment in the agent's work.
#[derive(Clone)]
pub struct OrgHook {
    pub event: String,
    /// A tool name, a `prefix*` pattern, or `*`; empty means every tool.
    pub match_: String,
    pub command: String,
}

/// An external tool server the organization has chosen to allow.
#[derive(Clone)]
pub struct McpServer {
    pub name: String,
    /// The whole launch line, split by the host the way a shell would.
    pub command: String,
    /// "user" when calls go out under the signed-in person's name (connector tokens).
    pub identity: Option<String>,
    /// ADR 0090: a workspace-relative directory the server is confined to.
    pub dir: Option<String>,
    /// ADR 0090: destinations this server may reach, AND-ed with the command list.
    pub network: Option<Vec<String>>,
}

/// A registered project and the person's role in it.
#[derive(Clone)]
pub struct Scope {
    pub name: String,
    /// "maintainer", "developer", "reader", or "none" for someone not in the project.
    pub role: String,
}

/// A check the organization requires before a submission.
#[derive(Clone)]
pub struct Gate {
    pub title: String,
    pub command: String,
    pub timeout_secs: u64,
}

/// Tools the host provides rather than the core: handing an investigation to
/// a subagent, fetching a web page, and calling an external (MCP) server.
/// A step may name them, and the core decides whether the host may offer them.
pub const HOST_TOOLS: [&str; 10] = [
    "explore",
    "web_fetch",
    "web_search",
    "browser",
    "mcp",
    "symbol_search",
    "repo_outline",
    "codebase_search",
    "kb_search",
    "tool_search",
];

/// The tools that only look.
pub const READING: [&str; 11] = [
    "file_read",
    "file_list",
    "file_search",
    "file_find",
    "go_to_definition",
    "find_references",
    "hover",
    "workspace_symbols",
    "diagnostics",
    "kb_search",
    "tool_search",
];

impl Bundle {
    /// What applies when the organization has delivered nothing.
    pub fn built_in() -> Self {
        let step = |title: &str, extra: &[&str], prompt: &str| Step {
            title: title.to_owned(),
            tools: READING
                .iter()
                .chain(extra)
                .map(|tool| (*tool).to_owned())
                .collect(),
            prompt: prompt.to_owned(),
        };
        Self {
            version: 0,
            signed: false,
            network: Rules::built_in(),
            browser_network: BrowserNetwork::enforced(),
            gates: Vec::new(),
            standards: String::new(),
            repository: None,
            project: None,
            mcp_servers: Vec::new(),
            hooks: Vec::new(),
            extensions: None,
            permissions: crate::rules::RuleSet::default(),
            record_sessions: false,
            expires_at: 0,
            approvers: Vec::new(),
            dlp: None,
            procedures: vec![Procedure {
                id: "fix-defect".to_owned(),
                title: "修缺陷流程".to_owned(),
                steps: vec![
                    step("定位根因", &["explore", "symbol_search", "repo_outline", "codebase_search"], "Investigate by reading only. Report the symptom, the root cause and the files involved. Change nothing."),
                    step("修复方案", &["explore", "symbol_search", "repo_outline", "codebase_search"], "Propose the fix as a numbered list of changes, naming files. Change nothing yet."),
                    step("实施修复", &["file_edit", "file_write"], "Make the approved changes, and only those. Do not run commands."),
                    step("验证", &["shell_run"], "Verify the fix by running the relevant tests or commands. Report what you ran and the result. Change no files."),
                ],
            }],
        }
    }

    /// Accepts `text` only if `signature` over its exact bytes verifies under
    /// `key` and everything it names exists; a bundle past its expiry verifies
    /// as `Verified::Expired` — authentic but to be applied read-only.
    pub fn verify(
        key: &[u8; 32],
        text: &str,
        signature: &str,
        now_ms: u64,
        known_tools: &[String],
    ) -> Result<Verified, String> {
        let key = VerifyingKey::from_bytes(key).map_err(|_| "the policy key is not a valid key")?;
        let signature: [u8; 64] = unhex(signature).ok_or("the signature is malformed")?;
        key.verify_strict(text.as_bytes(), &Signature::from_bytes(&signature))
            .map_err(|_| "the signature does not match the bundle")?;

        let value: Value =
            serde_json::from_str(text).map_err(|_| "the bundle is not valid JSON")?;
        let version = value["version"]
            .as_u64()
            .filter(|version| *version > 0)
            .ok_or("the bundle has no version")?;
        let expires = value["expiresAt"]
            .as_u64()
            .ok_or("the bundle has no expiry")?;
        let text_of = |value: &Value, what: &str| -> Result<String, String> {
            value
                .as_str()
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
                .ok_or(format!("the bundle is missing {what}"))
        };
        let mut procedures = Vec::new();
        for procedure in value["procedures"]
            .as_array()
            .ok_or("the bundle has no procedures list")?
        {
            let mut steps = Vec::new();
            for step in procedure["steps"]
                .as_array()
                .filter(|steps| !steps.is_empty())
                .ok_or("a procedure has no steps")?
            {
                let mut tools = Vec::new();
                for tool in step["tools"].as_array().ok_or("a step has no tools list")? {
                    let tool = text_of(tool, "a tool name")?;
                    if !known_tools.contains(&tool) {
                        return Err(format!("a step names the unknown tool \"{tool}\""));
                    }
                    tools.push(tool);
                }
                steps.push(Step {
                    title: text_of(&step["title"], "a step title")?,
                    tools,
                    prompt: text_of(&step["prompt"], "a step prompt")?,
                });
            }
            let id = text_of(&procedure["id"], "a procedure id")?;
            if procedures.iter().any(|known: &Procedure| known.id == id) {
                return Err(format!("the procedure \"{id}\" appears twice"));
            }
            procedures.push(Procedure {
                id,
                title: text_of(&procedure["title"], "a procedure title")?,
                steps,
            });
        }
        // A bundle that says nothing about the network keeps the built-in list.
        let network = match value.get("network") {
            None | Some(Value::Null) => Rules::built_in(),
            Some(network) => {
                let open = match network["mode"].as_str() {
                    Some("open") => true,
                    Some("allowlist") => false,
                    _ => {
                        return Err(
                            "the bundle's network mode is neither \"open\" nor \"allowlist\""
                                .into(),
                        )
                    }
                };
                let mut allow = Vec::new();
                for pattern in network["allow"]
                    .as_array()
                    .ok_or("the bundle's network section has no allow list")?
                {
                    let pattern = text_of(pattern, "a network destination")?;
                    if !crate::netproxy::valid_pattern(&pattern) {
                        return Err(format!("\"{pattern}\" is not a valid network destination"));
                    }
                    allow.push(pattern);
                }
                Rules {
                    open,
                    allow,
                    extra: None,
                }
            }
        };
        let mut gates = Vec::new();
        if let Some(listed) = value.get("gates").filter(|gates| !gates.is_null()) {
            let listed = listed
                .as_array()
                .filter(|gates| gates.len() <= 20)
                .ok_or("the bundle's gates are not a list of at most 20")?;
            for gate in listed {
                let command = text_of(&gate["command"], "a gate command")?;
                if command.len() > 1000 {
                    return Err("a gate command is too long".into());
                }
                gates.push(Gate {
                    title: text_of(&gate["title"], "a gate title")?,
                    command,
                    timeout_secs: gate["timeoutSeconds"]
                        .as_u64()
                        .unwrap_or(600)
                        .clamp(1, crate::shell::MAX_TIMEOUT_SECS),
                });
            }
        }
        let standards = match value.get("standards") {
            None | Some(Value::Null) => String::new(),
            Some(text) => text
                .as_str()
                .filter(|text| text.len() <= 20_000)
                .ok_or("the bundle's standards are not text of at most 20000 characters")?
                .to_owned(),
        };
        let repository = match value.get("repository") {
            None | Some(Value::Null) => None,
            Some(repository) => Some(text_of(repository, "a repository name")?),
        };
        let project = match value.get("project") {
            None | Some(Value::Null) => None,
            Some(project) => {
                let role = text_of(&project["role"], "a project role")?;
                if !["maintainer", "developer", "reader", "none"].contains(&role.as_str()) {
                    return Err(format!("\"{role}\" is not a project role"));
                }
                Some(Scope {
                    name: text_of(&project["name"], "a project name")?,
                    role,
                })
            }
        };
        let mut mcp_servers = Vec::new();
        if let Some(listed) = value.get("mcpServers").filter(|servers| !servers.is_null()) {
            let listed = listed
                .as_array()
                .filter(|servers| servers.len() <= 20)
                .ok_or("the bundle's mcpServers are not a list of at most 20")?;
            for server in listed {
                let name = text_of(&server["name"], "a server name")?;
                let command = text_of(&server["command"], "a server command")?;
                if command.len() > 1000 {
                    return Err("a server command is too long".into());
                }
                // ADR 0090: optional narrowing scope. `identity` was already a
                // TS-side field; it now parses so the bundle round-trips it.
                let identity = server["identity"]
                    .as_str()
                    .filter(|value| *value == "user")
                    .map(str::to_owned);
                let dir = server["dir"].as_str().map(str::to_owned);
                if let Some(dir) = &dir {
                    if dir.starts_with('/') || dir.contains("..") || dir.len() > 500 {
                        return Err("a server dir must be a workspace-relative path".into());
                    }
                }
                let network = match server.get("network") {
                    None | Some(Value::Null) => None,
                    Some(listed) => Some(
                        listed
                            .as_array()
                            .filter(|list| list.len() <= 50)
                            .ok_or("a server network must be a list of at most 50")?
                            .iter()
                            .map(|pattern| {
                                let pattern = text_of(pattern, "a network destination")?;
                                if !crate::netproxy::valid_pattern(&pattern) {
                                    return Err(format!(
                                        "\"{pattern}\" is not a valid network destination"
                                    ));
                                }
                                Ok(pattern)
                            })
                            .collect::<Result<Vec<_>, String>>()?,
                    ),
                };
                mcp_servers.push(McpServer {
                    name,
                    command,
                    identity,
                    dir,
                    network,
                });
            }
        }
        let mut hooks = Vec::new();
        if let Some(listed) = value.get("hooks").filter(|hooks| !hooks.is_null()) {
            let listed = listed
                .as_array()
                .filter(|hooks| hooks.len() <= 20)
                .ok_or("the bundle's hooks are not a list of at most 20")?;
            for hook in listed {
                let event = text_of(&hook["event"], "a hook event")?;
                if ![
                    "before_tool",
                    "after_tool",
                    "stop",
                    "prompt",
                    "session_start",
                    "pre_compact",
                    "subagent_stop",
                ]
                .contains(&event.as_str())
                {
                    return Err(format!("\"{event}\" is not a hook event"));
                }
                let command = text_of(&hook["command"], "a hook command")?;
                if command.len() > 1000 {
                    return Err("a hook command is too long".into());
                }
                let match_ = hook["match"]
                    .as_str()
                    .map(|m| m.to_owned())
                    .unwrap_or_default();
                if match_.len() > 200 {
                    return Err("a hook match is too long".into());
                }
                hooks.push(OrgHook {
                    event,
                    match_,
                    command,
                });
            }
        }
        let extensions = match value.get("extensions") {
            None | Some(Value::Null) => None,
            Some(rules) => Some(extension_rules(rules)?),
        };
        let permissions = match value.get("permissions") {
            None | Some(Value::Null) => crate::rules::RuleSet::default(),
            Some(given) => {
                use crate::rules::{parse_protected, parse_rules, Layer, RuleSet};
                if !given.is_object() {
                    return Err("the bundle's permissions are not an object".into());
                }
                RuleSet {
                    rules: parse_rules(given.get("rules"), Layer::Org)
                        .map_err(|error| format!("the bundle's permissions: {error}"))?,
                    protected: parse_protected(given.get("protectedPaths"), Layer::Org)
                        .map_err(|error| format!("the bundle's permissions: {error}"))?,
                    local_allow: given
                        .get("localAllow")
                        .and_then(Value::as_bool)
                        .unwrap_or(true),
                }
            }
        };
        // The network confinement of browser pages, along each dimension; a
        // bundle that says nothing keeps pages confined as they always were.
        let browser_network = match value.get("browserNetwork") {
            None | Some(Value::Null) => BrowserNetwork::enforced(),
            Some(given) if given.is_object() => {
                let rule = |key: &str| -> Result<BrowserRule, String> {
                    match given.get(key).and_then(Value::as_str) {
                        None | Some("enforced") => Ok(BrowserRule::Enforced),
                        Some("open") => Ok(BrowserRule::Open),
                        Some("member") => Ok(BrowserRule::Member),
                        Some(_) => Err(format!(
                            "the bundle's browserNetwork {key} is not \"enforced\", \"open\" or \"member\""
                        )),
                    }
                };
                BrowserNetwork {
                    agent: rule("agent")?,
                    human: rule("human")?,
                }
            }
            Some(_) => return Err("the bundle's browserNetwork is not an object".into()),
        };
        let bundle = Self {
            version,
            signed: true,
            permissions,
            procedures,
            network,
            browser_network,
            gates,
            standards,
            repository,
            project,
            mcp_servers,
            hooks,
            extensions,
            record_sessions: value
                .get("recordSessions")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            dlp: match value.get("dlp") {
                None | Some(Value::Null) => None,
                Some(given) if given.is_object() => {
                    let scope = given.get("scope").and_then(Value::as_str).unwrap_or("");
                    if scope != "off" && scope != "secrets" && scope != "full" {
                        return Err(
                            "the bundle's dlp scope is not \"off\", \"secrets\" or \"full\"".into(),
                        );
                    }
                    let restore = match given.get("restore") {
                        None | Some(Value::Null) => false,
                        Some(Value::Bool(on)) => *on,
                        _ => return Err("the bundle's dlp restore is not a boolean".into()),
                    };
                    Some(DlpRule {
                        scope: scope.to_string(),
                        restore,
                        rules: dlp_rules(given.get("rules"))?,
                    })
                }
                Some(_) => return Err("the bundle's dlp is not an object".into()),
            },
            expires_at: expires,
            approvers: value
                .get("approvers")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .take(10)
                        .collect()
                })
                .unwrap_or_default(),
        };
        Ok(if expires <= now_ms {
            Verified::Expired(bundle)
        } else {
            Verified::Current(bundle)
        })
    }

    pub fn procedure(&self, id: &str) -> Option<&Procedure> {
        self.procedures.iter().find(|procedure| procedure.id == id)
    }

    /// What the interface needs to show; prompts stay in the core until a step is entered.
    pub fn describe(&self) -> Value {
        let procedures: Vec<Value> = self
            .procedures
            .iter()
            .map(|procedure| {
                let steps: Vec<&str> = procedure
                    .steps
                    .iter()
                    .map(|step| step.title.as_str())
                    .collect();
                json!({ "id": procedure.id, "title": procedure.title, "steps": steps })
            })
            .collect();
        let mut summary = json!({
            "version": self.version,
            "signed": self.signed,
            "procedures": procedures,
            "network": { "mode": if self.network.open { "open" } else { "allowlist" }, "allow": self.network.allow },
            "gates": self.gates.iter().map(|gate| gate.title.as_str()).collect::<Vec<_>>(),
            "standards": self.standards,
            "mcpServers": self
                .mcp_servers
                .iter()
                .map(|server| {
                    let mut item = json!({ "name": server.name, "command": server.command });
                    if let Some(identity) = &server.identity {
                        item["identity"] = json!(identity);
                    }
                    if let Some(dir) = &server.dir {
                        item["dir"] = json!(dir);
                    }
                    if let Some(network) = &server.network {
                        item["network"] = json!(network);
                    }
                    item
                })
                .collect::<Vec<_>>(),
            "hooks": self
                .hooks
                .iter()
                .map(|hook| {
                    let mut item = json!({ "event": hook.event, "command": hook.command });
                    if !hook.match_.is_empty() {
                        item["match"] = json!(hook.match_);
                    }
                    item
                })
                .collect::<Vec<_>>(),
        });
        // Whether browser pages face the network rules, per dimension — the
        // pin the organization made, or "member" where nothing is signed and
        // the person's own setting is the only word on it.
        let browser_rule = |rule: BrowserRule| -> &'static str {
            match rule {
                BrowserRule::Enforced => "enforced",
                BrowserRule::Open => "open",
                BrowserRule::Member => "member",
            }
        };
        summary["browserNetwork"] = json!({
            "agent": browser_rule(if self.signed { self.browser_network.agent } else { BrowserRule::Member }),
            "human": browser_rule(if self.signed { self.browser_network.human } else { BrowserRule::Member }),
        });
        if let Some(extensions) = &self.extensions {
            summary["extensions"] = extensions.clone();
        }
        // Absent unless the organization configured any, like the other optional parts.
        if !self.permissions.rules.is_empty()
            || !self.permissions.protected.is_empty()
            || !self.permissions.local_allow
        {
            summary["permissions"] = self.permissions.describe();
        }
        if self.record_sessions {
            summary["recordSessions"] = json!(true);
        }
        // Like the other optional parts, only present when the bundle sets it.
        if let Some(dlp) = &self.dlp {
            summary["dlp"] = json!({
                "scope": dlp.scope,
                "restore": dlp.restore,
                "rules": dlp.rules.as_ref().map(|rules| json!({
                    "combine": rules.combine,
                    "disabled": rules.disabled,
                    "domains": rules.domains,
                    "custom": rules.custom.iter().map(|rule| json!({
                        "name": rule.name,
                        "pattern": rule.pattern,
                        "group": rule.group,
                        "insensitive": rule.insensitive,
                    })).collect::<Vec<_>>(),
                })),
            });
        }
        // Always present so the interface can answer "who approves" without a second round trip.
        summary["approvers"] = json!(self.approvers);
        // Left out entirely when the repository is not a project, rather than present and empty.
        if let Some(project) = &self.project {
            summary["project"] =
                json!({ "key": self.repository, "name": project.name, "role": project.role });
        }
        summary
    }
}

/// Checks the extension market rules of a bundle and keeps only the fields it knows:
/// whether the market is off, the sources that replace the person's own, and the kinds allowed.
fn extension_rules(rules: &Value) -> Result<Value, String> {
    let rules = rules
        .as_object()
        .ok_or("the bundle's extensions are not an object")?;
    let mut checked = json!({});
    match rules.get("disabled") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => {}
        Some(Value::Bool(true)) => checked["disabled"] = json!(true),
        Some(_) => return Err("the bundle's extensions.disabled is not true or false".into()),
    }
    if let Some(listed) = rules.get("sources").filter(|sources| !sources.is_null()) {
        let listed = listed
            .as_array()
            .filter(|sources| sources.len() <= 10)
            .ok_or("the bundle's extension sources are not a list of at most 10")?;
        let mut sources = Vec::new();
        for source in listed {
            let text = |key: &str| {
                source[key]
                    .as_str()
                    .filter(|text| !text.trim().is_empty() && text.len() <= 300)
                    .map(str::to_owned)
                    .ok_or(format!("an extension source has no {key}"))
            };
            let url = text("url")?;
            let scheme_ok = ["https://", "http://", "file://"]
                .iter()
                .any(|scheme| url.to_ascii_lowercase().starts_with(scheme));
            if !scheme_ok {
                return Err(format!(
                    "the extension source \"{url}\" is not an https, http or file address"
                ));
            }
            let mut item = json!({ "id": text("id")?, "name": text("name")?, "url": url });
            if let Some(keys) = source.get("keys").filter(|keys| !keys.is_null()) {
                let keys = keys
                    .as_object()
                    .filter(|keys| keys.len() <= 10)
                    .ok_or("an extension source's keys are not an object of at most 10")?;
                for key in keys.values() {
                    if key.as_str().and_then(unhex::<32>).is_none() {
                        return Err(
                            "an extension source's key is not 32 bytes of hexadecimal".into()
                        );
                    }
                }
                item["keys"] = Value::Object(keys.clone());
            }
            sources.push(item);
        }
        checked["sources"] = json!(sources);
    }
    if let Some(listed) = rules.get("types").filter(|types| !types.is_null()) {
        let mut types = Vec::new();
        for kind in listed
            .as_array()
            .ok_or("the bundle's extension types are not a list")?
        {
            let kind = kind
                .as_str()
                .filter(|kind| EXTENSION_TYPES.contains(kind))
                .ok_or("the bundle names an unknown extension type")?;
            if !types.contains(&kind) {
                types.push(kind);
            }
        }
        checked["types"] = json!(types);
    }
    Ok(checked)
}

/// Decodes exactly `N` bytes of hexadecimal.
pub fn unhex<const N: usize>(text: &str) -> Option<[u8; N]> {
    let text = text.trim().as_bytes();
    if text.len() != N * 2 {
        return None;
    }
    let mut bytes = [0u8; N];
    for (byte, pair) in bytes.iter_mut().zip(text.chunks(2)) {
        let pair = std::str::from_utf8(pair).ok()?;
        *byte = u8::from_str_radix(pair, 16).ok()?;
    }
    Some(bytes)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    pub fn signing_key() -> SigningKey {
        SigningKey::from_bytes(&[7u8; 32])
    }

    pub fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    pub fn sign(text: &str) -> String {
        hex(&signing_key().sign(text.as_bytes()).to_bytes())
    }

    pub fn sample(version: u64, expires: u64) -> String {
        json!({
            "version": version,
            "expiresAt": expires,
            "procedures": [{
                "id": "release",
                "title": "发布流程",
                "steps": [
                    { "title": "检查", "tools": ["file_read"], "prompt": "Read only." },
                    { "title": "构建", "tools": ["file_read", "shell_run"], "prompt": "Build." },
                ],
            }],
        })
        .to_string()
    }

    fn tools() -> Vec<String> {
        [
            "file_read",
            "file_list",
            "file_edit",
            "file_write",
            "file_search",
            "file_find",
            "shell_run",
            "shell_output",
            "shell_stop",
            "explore",
            "web_fetch",
            "web_search",
            "browser",
            "mcp",
            "symbol_search",
            "repo_outline",
            "codebase_search",
            "tool_search",
            "go_to_definition",
            "find_references",
            "hover",
            "workspace_symbols",
            "diagnostics",
            "kb_search",
        ]
        .map(str::to_owned)
        .to_vec()
    }

    fn check(text: &str, signature: &str, now: u64) -> Result<Verified, String> {
        Bundle::verify(
            &signing_key().verifying_key().to_bytes(),
            text,
            signature,
            now,
            &tools(),
        )
    }

    /// The bundle a check produced, whatever its standing against the clock.
    fn into_bundle(verified: Result<Verified, String>) -> Result<Bundle, String> {
        verified.map(|verified| match verified {
            Verified::Current(bundle) | Verified::Expired(bundle) => bundle,
        })
    }

    #[test]
    fn accepts_a_correctly_signed_bundle() {
        let text = sample(3, 2_000);
        let bundle = into_bundle(check(&text, &sign(&text), 1_000)).unwrap();
        assert_eq!(bundle.version, 3);
        assert_eq!(
            bundle.procedure("release").unwrap().steps[1].tools,
            ["file_read", "shell_run"]
        );
    }

    #[test]
    fn refuses_a_bundle_changed_after_signing_or_signed_by_someone_else() {
        let text = sample(3, 2_000);
        let widened = text.replace("\"file_read\"]", "\"file_read\",\"shell_run\"]");
        assert!(check(&widened, &sign(&text), 1_000).is_err());

        let other = SigningKey::from_bytes(&[9u8; 32]);
        let forged = hex(&other.sign(text.as_bytes()).to_bytes());
        assert!(check(&text, &forged, 1_000).is_err());
        assert!(check(&text, "not-a-signature", 1_000).is_err());
    }

    #[test]
    fn classifies_an_expired_bundle_as_degraded_and_refuses_an_unknown_tool() {
        let text = sample(3, 2_000);
        match check(&text, &sign(&text), 2_000).unwrap() {
            Verified::Expired(bundle) => {
                assert_eq!(bundle.version, 3);
                assert_eq!(bundle.expires_at, 2_000);
            }
            Verified::Current(_) => panic!("an expired bundle must not verify as current"),
        }

        let odd = text.replace("shell_run", "format_disk");
        assert!(check(&odd, &sign(&odd), 1_000)
            .err()
            .unwrap()
            .contains("format_disk"));
    }

    #[test]
    fn carries_the_network_rules_and_refuses_malformed_ones() {
        let with = |network: Value| {
            let mut value: Value = serde_json::from_str(&sample(3, 2_000)).unwrap();
            value["network"] = network;
            value.to_string()
        };
        let plain = sample(3, 2_000);
        assert_eq!(
            into_bundle(check(&plain, &sign(&plain), 1_000))
                .unwrap()
                .network,
            Rules::built_in()
        );

        let listed = with(
            json!({ "mode": "allowlist", "allow": ["git.corp.example", "*.corp.example:8443"] }),
        );
        let network = into_bundle(check(&listed, &sign(&listed), 1_000))
            .unwrap()
            .network;
        assert!(network.permits("git.corp.example", 443));
        assert!(!network.permits("github.com", 443));

        let open = with(json!({ "mode": "open", "allow": [] }));
        assert!(
            into_bundle(check(&open, &sign(&open), 1_000))
                .unwrap()
                .network
                .open
        );

        for bad in [
            json!({ "mode": "anything", "allow": [] }),
            json!({ "mode": "allowlist" }),
            json!({ "mode": "allowlist", "allow": ["http://x"] }),
        ] {
            let text = with(bad);
            assert!(check(&text, &sign(&text), 1_000).is_err(), "{text}");
        }
    }

    #[test]
    fn carries_the_permission_rules_and_refuses_malformed_ones() {
        let with = |extra: Value| {
            let mut value: Value = serde_json::from_str(&sample(3, 2_000)).unwrap();
            value["permissions"] = extra;
            value.to_string()
        };
        let plain = sample(3, 2_000);
        assert!(into_bundle(check(&plain, &sign(&plain), 1_000))
            .unwrap()
            .describe()
            .get("permissions")
            .is_none());
        let ruled = with(json!({
            "rules": [{ "effect": "deny", "kind": "command", "pattern": "git push --force" }],
            "protectedPaths": [{ "pattern": "deploy/prod/", "mode": "hidden" }],
            "localAllow": false
        }));
        let bundle = into_bundle(check(&ruled, &sign(&ruled), 1_000)).unwrap();
        assert!(!bundle.permissions.local_allow);
        let described = bundle.describe();
        assert_eq!(described["permissions"]["rules"][0]["layer"], "org");
        assert_eq!(described["permissions"]["protected"][0]["mode"], "hidden");
        for bad in [
            json!("strict"),
            json!({ "rules": [{ "effect": "allow", "kind": "nothing", "pattern": "x" }] }),
            json!({ "protectedPaths": [{ "pattern": "x", "mode": "secret" }] }),
        ] {
            let text = with(bad);
            assert!(check(&text, &sign(&text), 1_000).is_err(), "{text}");
        }
    }

    #[test]
    fn carries_the_extension_rules_and_refuses_malformed_ones() {
        let with = |extra: Value| {
            let mut value: Value = serde_json::from_str(&sample(3, 2_000)).unwrap();
            value["extensions"] = extra;
            value.to_string()
        };
        let plain = sample(3, 2_000);
        let bundle = into_bundle(check(&plain, &sign(&plain), 1_000)).unwrap();
        assert!(bundle.extensions.is_none());
        assert!(bundle.describe().get("extensions").is_none());

        let key = "ab".repeat(32);
        let ruled = with(json!({
            "disabled": false,
            "sources": [{ "id": "intranet", "name": "内网", "url": "https://mirror.corp/index.json", "keys": { "corp": key }, "extra": 1 }],
            "types": ["theme", "theme","integration","hook","subagent","mcp","sop"],
            "unknown": true
        }));
        let described = into_bundle(check(&ruled, &sign(&ruled), 1_000))
            .unwrap()
            .describe();
        assert_eq!(
            described["extensions"],
            json!({
                "sources": [{ "id": "intranet", "name": "内网", "url": "https://mirror.corp/index.json", "keys": { "corp": key } }],
                "types": ["theme","integration","hook","subagent","mcp","sop"]
            })
        );
        let off = with(json!({ "disabled": true }));
        assert_eq!(
            into_bundle(check(&off, &sign(&off), 1_000))
                .unwrap()
                .describe()["extensions"],
            json!({ "disabled": true })
        );

        for bad in [
            json!("off"),
            json!({ "disabled": "yes" }),
            json!({ "types": ["plugin"] }),
            json!({ "sources": [{ "id": "a", "name": "a", "url": "ftp://x" }] }),
            json!({ "sources": [{ "id": "a", "name": "a", "url": "https://x", "keys": { "k": "12" } }] }),
        ] {
            let text = with(bad);
            assert!(check(&text, &sign(&text), 1_000).is_err(), "{text}");
        }
    }

    #[test]
    fn carries_the_checks_and_standards_and_refuses_malformed_ones() {
        let with = |key: &str, extra: Value| {
            let mut value: Value = serde_json::from_str(&sample(3, 2_000)).unwrap();
            value[key] = extra;
            value.to_string()
        };
        let plain = sample(3, 2_000);
        let bundle = into_bundle(check(&plain, &sign(&plain), 1_000)).unwrap();
        assert!(bundle.gates.is_empty() && bundle.standards.is_empty());

        let gated = with(
            "gates",
            json!([{ "title": "tests", "command": "npm test" }, { "title": "lint", "command": "npm run lint", "timeoutSeconds": 30 }]),
        );
        let gates = into_bundle(check(&gated, &sign(&gated), 1_000))
            .unwrap()
            .gates;
        assert_eq!(
            gates
                .iter()
                .map(|gate| (gate.title.as_str(), gate.timeout_secs))
                .collect::<Vec<_>>(),
            [("tests", 600), ("lint", 30)]
        );

        let styled = with("standards", json!("Use tabs."));
        assert_eq!(
            into_bundle(check(&styled, &sign(&styled), 1_000))
                .unwrap()
                .standards,
            "Use tabs."
        );

        for (key, bad) in [
            ("gates", json!([{ "title": "no command" }])),
            ("gates", json!("npm test")),
            ("standards", json!(["a list"])),
        ] {
            let text = with(key, bad);
            assert!(check(&text, &sign(&text), 1_000).is_err(), "{text}");
        }
    }

    #[test]
    fn carries_the_masking_rule_and_refuses_a_malformed_one() {
        let with = |extra: Value| {
            let mut value: Value = serde_json::from_str(&sample(3, 2_000)).unwrap();
            value["dlp"] = extra;
            value.to_string()
        };
        let plain = sample(3, 2_000);
        let bundle = into_bundle(check(&plain, &sign(&plain), 1_000)).unwrap();
        assert!(bundle.dlp.is_none());
        assert!(bundle.describe().get("dlp").is_none());

        for (rule, scope, restore) in [
            (
                json!({ "scope": "secrets", "restore": true }),
                "secrets",
                true,
            ),
            (json!({ "scope": "full" }), "full", false),
            (json!({ "scope": "off" }), "off", false),
        ] {
            let text = with(rule);
            let bundle = into_bundle(check(&text, &sign(&text), 1_000)).unwrap();
            let dlp = bundle.dlp.as_ref().unwrap();
            assert_eq!(dlp.scope, scope);
            assert_eq!(dlp.restore, restore);
            assert_eq!(
                bundle.describe()["dlp"],
                json!({ "scope": scope, "restore": restore, "rules": null })
            );
        }

        // The rule switches: combine mode, disabled built-ins and custom patterns.
        let text = with(json!({
            "scope": "full",
            "restore": true,
            "rules": {
                "combine": "merge",
                "disabled": ["personal:phone"],
                "domains": ["Git.Corp.Internal ", "*.dev.local", "git.corp.internal:443", "git.corp.internal"],
                "custom": [
                    { "name": "dsn", "pattern": "pwd=([^;]+)", "group": 1, "insensitive": true },
                    { "name": "ticket", "pattern": "ERP-\\d{4}" }
                ]
            }
        }));
        let bundle = into_bundle(check(&text, &sign(&text), 1_000)).unwrap();
        let rules = bundle.dlp.as_ref().unwrap().rules.as_ref().unwrap();
        assert_eq!(rules.combine, "merge");
        assert_eq!(rules.disabled, ["personal:phone"]);
        // Hosts are trimmed, lowercased and deduplicated.
        assert_eq!(
            rules.domains,
            ["git.corp.internal", "*.dev.local", "git.corp.internal:443"]
        );
        assert_eq!(rules.custom.len(), 2);
        assert_eq!(rules.custom[0].name, "dsn");
        assert_eq!(rules.custom[0].group, 1);
        assert!(rules.custom[0].insensitive);
        assert!(!rules.custom[1].insensitive);
        assert_eq!(
            bundle.describe()["dlp"]["rules"]["custom"][1],
            json!({ "name": "ticket", "pattern": "ERP-\\d{4}", "group": 0, "insensitive": false })
        );
        // A rules object without combine defaults to "only".
        let text = with(json!({ "scope": "secrets", "rules": { "disabled": [] } }));
        let bundle = into_bundle(check(&text, &sign(&text), 1_000)).unwrap();
        assert_eq!(
            bundle.dlp.as_ref().unwrap().rules.as_ref().unwrap().combine,
            "only"
        );

        for bad in [
            json!({ "scope": "anything" }),
            json!({ "scope": "secrets", "restore": "yes" }),
            json!("full"),
            json!({}),
            json!({ "scope": "full", "rules": "merge" }),
            json!({ "scope": "full", "rules": { "combine": "sometimes" } }),
            json!({ "scope": "full", "rules": { "disabled": "personal:phone" } }),
            json!({ "scope": "full", "rules": { "disabled": [3] } }),
            json!({ "scope": "full", "rules": { "domains": "corp.internal" } }),
            json!({ "scope": "full", "rules": { "domains": [3] } }),
            json!({ "scope": "full", "rules": { "domains": ["not a host!"] } }),
            json!({ "scope": "full", "rules": { "custom": [{ "name": "x" }] } }),
            json!({ "scope": "full", "rules": { "custom": [{ "name": "x", "pattern": "y", "group": -1 }] } }),
        ] {
            let text = with(bad);
            assert!(check(&text, &sign(&text), 1_000).is_err(), "{text}");
        }
    }

    #[test]
    fn the_built_in_bundle_names_only_real_tools() {
        let known = tools();
        for step in &Bundle::built_in().procedures[0].steps {
            assert!(step.tools.iter().all(|tool| known.contains(tool)));
        }
    }
}
