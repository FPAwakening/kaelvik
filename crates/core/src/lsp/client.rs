use std::collections::{BTreeSet, HashMap};
use std::io::{BufReader, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::edit;
use super::spec::Spec;
use super::wire::{folder_list, frame, ordinary, path_to_uri, read_message, trace, uri_to_path};
use super::{MAX_OPEN_DOCUMENTS, START_TIMEOUT};

/// What the server last said about one file's problems.
#[derive(Clone, Default)]
pub(crate) struct Published {
    /// Order of arrival across all files, so a caller can wait for a newer verdict.
    pub(crate) seq: u64,
    pub(crate) items: Vec<Value>,
    /// The document version the verdict is for, when the server says.
    pub(crate) version: Option<i64>,
}

pub(crate) struct Document {
    pub(crate) version: i64,
    pub(crate) text: String,
    pub(crate) used: Instant,
}

/// One running language server and what the core knows of its state.
pub(crate) struct Client {
    pub(crate) process: crate::shell::Piped,
    pub(crate) writer: Box<dyn Write + Send>,
    pub(crate) incoming: Receiver<Value>,
    pub(crate) next_id: i64,
    pub(crate) responses: HashMap<i64, Value>,
    pub(crate) documents: HashMap<String, Document>,
    pub(crate) diagnostics: HashMap<String, Published>,
    pub(crate) seq: u64,
    /// Work the server announced through `$/progress` and has not finished.
    pub(crate) progress: BTreeSet<String>,
    /// rust-analyzer's own readiness signal, when it sends one.
    pub(crate) quiescent: Option<bool>,
    pub(crate) ready: bool,
    /// Every workspace folder told to the server: the root and any linked directories.
    roots: Vec<PathBuf>,
    pub(crate) command: String,
    pub(crate) started: Instant,
    pub(crate) last_used: Instant,
    pub(crate) capabilities: Value,
    /// Set for the duration of one core-level call; cancelling it asks every
    /// protocol wait belonging to that call to stop promptly.
    pub(crate) cancel: Option<Arc<AtomicBool>>,
}

impl Client {
    pub(crate) fn start(
        spec: &Spec,
        command: &str,
        pinned: &str,
        root: &Path,
        roots: &[PathBuf],
        proxy: Option<SocketAddr>,
        cancel: Option<Arc<AtomicBool>>,
    ) -> Result<Self, String> {
        let mut process = crate::shell::Piped::start(root, pinned, proxy, &[])?;
        let writer = process.stdin.take().ok_or("no input pipe")?;
        let stdout = process.stdout.take().ok_or("no output pipe")?;
        let (send, incoming) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            while let Some(message) = read_message(&mut reader) {
                trace("<-", &message);
                if send.send(message).is_err() {
                    break;
                }
            }
        });
        let mut client = Self {
            process,
            writer,
            incoming,
            next_id: 1,
            responses: HashMap::new(),
            documents: HashMap::new(),
            diagnostics: HashMap::new(),
            seq: 0,
            progress: BTreeSet::new(),
            quiescent: None,
            ready: false,
            roots: roots.to_vec(),
            command: command.to_owned(),
            started: Instant::now(),
            last_used: Instant::now(),
            capabilities: Value::Null,
            cancel,
        };
        let root_uri = path_to_uri(root);
        let folders = folder_list(roots);
        let params = json!({
            // Null, not this process's id: inside the sandbox's own process namespace the id
            // names nothing, and servers that watch their parent (pyright) would exit at once.
            "processId": Value::Null,
            "clientInfo": { "name": "kaelvik" },
            "rootUri": root_uri,
            "rootPath": ordinary(root),
            "workspaceFolders": folders,
            "capabilities": {
                "general": { "positionEncodings": ["utf-16"] },
                "window": { "workDoneProgress": true },
                // No `workspaceFolders`: pyright then waits for folder events that never come.
                "workspace": {
                    "workspaceEdit": edit::capabilities().0,
                    "configuration": true,
                    "symbol": { "dynamicRegistration": false },
                    "didChangeWatchedFiles": { "dynamicRegistration": false }
                },
                "textDocument": {
                    "synchronization": { "didSave": true, "dynamicRegistration": false },
                    "definition": { "linkSupport": true },
                    "references": {},
                    "hover": { "contentFormat": ["markdown", "plaintext"] },
                    "publishDiagnostics": { "versionSupport": true, "relatedInformation": false },
                    "rename": edit::capabilities().1["rename"],
                    "codeAction": edit::capabilities().1["codeAction"]
                },
                // rust-analyzer's readiness signal; other servers (pyright) stall on unknown experiments.
                "experimental": if spec.language == "rust" { json!({ "serverStatusNotification": true }) } else { json!({}) }
            },
            "initializationOptions": initialization_options(&spec.language),
        });
        let answer = client.request("initialize", params, START_TIMEOUT)?;
        client.capabilities = answer.get("capabilities").cloned().unwrap_or(Value::Null);
        client.notify("initialized", json!({}))?;
        Ok(client)
    }

    pub(crate) fn alive(&mut self) -> bool {
        self.process.exit().is_none()
    }

    pub(crate) fn pid_note(&mut self) -> String {
        let error = self.process.last_error(600);
        match self.process.exit() {
            Some(how) if error.is_empty() => format!("the language server exited ({how})"),
            Some(how) => format!("the language server exited ({how}): {error}"),
            None if error.is_empty() => "the language server stopped answering".to_owned(),
            None => format!("the language server stopped answering: {error}"),
        }
    }

    pub(crate) fn send(&mut self, message: &Value) -> Result<(), String> {
        trace("->", message);
        let bytes = frame(message);
        if self
            .writer
            .write_all(&bytes)
            .and_then(|()| self.writer.flush())
            .is_err()
        {
            return Err(self.pid_note());
        }
        Ok(())
    }

    pub(crate) fn notify(&mut self, method: &str, params: Value) -> Result<(), String> {
        self.send(&json!({ "jsonrpc": "2.0", "method": method, "params": params }))
    }

    pub(crate) fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        let deadline = Instant::now() + timeout;
        self.pump(deadline, |client| client.responses.contains_key(&id))?;
        match self.responses.remove(&id) {
            Some(response) => {
                if let Some(error) = response.get("error") {
                    let message = error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("error");
                    Err(format!("the language server refused {method}: {message}"))
                } else {
                    Ok(response.get("result").cloned().unwrap_or(Value::Null))
                }
            }
            None => {
                let _ = self.notify("$/cancelRequest", json!({ "id": id }));
                Err(format!(
                    "the language server did not answer {method} within {} seconds",
                    timeout.as_secs()
                ))
            }
        }
    }

    pub(crate) fn cancelled(&self) -> bool {
        self.cancel
            .as_ref()
            .is_some_and(|cancel| cancel.load(Ordering::Relaxed))
    }

    /// Handles what the server sends until `done` holds or the deadline passes.
    /// Returns whether `done` held. Fails when the call is cancelled or the
    /// server has gone away. Waits are sliced so cancellation is noticed even
    /// when the server simply never answers.
    pub(crate) fn pump(
        &mut self,
        deadline: Instant,
        done: impl Fn(&Self) -> bool,
    ) -> Result<bool, String> {
        loop {
            if self.cancelled() {
                return Err("cancelled before the language server answered".to_owned());
            }
            if done(self) {
                return Ok(true);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(false);
            }
            match self
                .incoming
                .recv_timeout(left.min(Duration::from_millis(100)))
            {
                Ok(message) => self.handle(message),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    // Give the process a moment to be reaped so the reason is known.
                    std::thread::sleep(Duration::from_millis(50));
                    return Err(self.pid_note());
                }
            }
        }
    }

    /// Takes in whatever has already arrived, without waiting.
    pub(crate) fn drain(&mut self) -> Result<(), String> {
        loop {
            match self.incoming.try_recv() {
                Ok(message) => self.handle(message),
                Err(std::sync::mpsc::TryRecvError::Empty) => return Ok(()),
                Err(std::sync::mpsc::TryRecvError::Disconnected) => return Err(self.pid_note()),
            }
        }
    }

    pub(crate) fn handle(&mut self, message: Value) {
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let id = message.get("id").cloned();
        match (method.as_deref(), id) {
            (Some(method), Some(id)) => {
                // A request from the server. Answer what a plain editor would; refuse edits.
                let params = message.get("params").cloned().unwrap_or(Value::Null);
                let result = match method {
                    "workspace/configuration" => Ok(Value::Array(
                        params
                            .get("items")
                            .and_then(Value::as_array)
                            .map(|items| items.iter().map(|_| Value::Null).collect())
                            .unwrap_or_default(),
                    )),
                    "workspace/workspaceFolders" => Ok(folder_list(&self.roots)),
                    "client/registerCapability"
                    | "client/unregisterCapability"
                    | "window/workDoneProgress/create"
                    | "window/showMessageRequest"
                    | "workspace/diagnostic/refresh"
                    | "workspace/semanticTokens/refresh"
                    | "workspace/inlayHint/refresh"
                    | "workspace/codeLens/refresh" => Ok(Value::Null),
                    // The agent changes files through the core's own tools only.
                    "workspace/applyEdit" => Ok(
                        json!({ "applied": false, "failureReason": "edits are made through the agent's file tools" }),
                    ),
                    _ => Err(json!({ "code": -32601, "message": "not supported by this client" })),
                };
                let reply = match result {
                    Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                    Err(error) => json!({ "jsonrpc": "2.0", "id": id, "error": error }),
                };
                let _ = self.send(&reply);
            }
            (Some(method), None) => {
                let params = message.get("params").cloned().unwrap_or(Value::Null);
                match method {
                    "textDocument/publishDiagnostics" => {
                        if let Some(uri) = params.get("uri").and_then(Value::as_str) {
                            self.seq += 1;
                            let items = params
                                .get("diagnostics")
                                .and_then(Value::as_array)
                                .cloned()
                                .unwrap_or_default();
                            self.diagnostics.insert(
                                normal_uri(uri),
                                Published {
                                    seq: self.seq,
                                    items,
                                    version: params.get("version").and_then(Value::as_i64),
                                },
                            );
                        }
                    }
                    "$/progress" => {
                        let token = params
                            .get("token")
                            .map(Value::to_string)
                            .unwrap_or_default();
                        match params.pointer("/value/kind").and_then(Value::as_str) {
                            Some("begin") => {
                                self.progress.insert(token);
                            }
                            Some("end") => {
                                self.progress.remove(&token);
                            }
                            _ => {}
                        }
                    }
                    "experimental/serverStatus" => {
                        self.quiescent = params.get("quiescent").and_then(Value::as_bool);
                    }
                    _ => {}
                }
            }
            (None, Some(id)) => {
                if let Some(id) = id.as_i64() {
                    self.responses.insert(id, message);
                }
            }
            (None, None) => {}
        }
    }

    pub(crate) fn busy(&self) -> bool {
        !self.progress.is_empty() || self.quiescent == Some(false)
    }

    /// Waits, the first time, for the server to finish loading the project, so
    /// the first answer is not an empty one from a half-built index.
    pub(crate) fn settle(&mut self, limit: Duration) -> Result<(), String> {
        self.drain()?;
        if self.ready {
            // Later loading (a changed build file, a new package) gets a shorter wait.
            if self.busy() {
                let deadline = Instant::now() + limit.min(Duration::from_secs(10));
                self.pump(deadline, |client| !client.busy())?;
            }
            return Ok(());
        }
        let deadline = Instant::now() + limit;
        // Servers announce their loading shortly after start; give them a moment to.
        let announce = Instant::now() + Duration::from_millis(600).min(limit);
        self.pump(announce, |client| client.busy())?;
        let finished = self.pump(deadline, |client| !client.busy())?;
        if finished {
            self.ready = true;
        }
        Ok(())
    }
}

/// Settings each server is started with: only what makes it answer like an editor would.
pub(crate) fn initialization_options(language: &str) -> Value {
    match language {
        // Without a syntax-only helper server: it answers while the project is
        // still loading, with definitions that stop at the import.
        "typescript" => json!({
            "preferences": { "includeCompletionsForModuleExports": false },
            "tsserver": { "useSyntaxServer": "never" }
        }),
        _ => Value::Null,
    }
}

/// Servers spell the same file's URI differently (`c%3A`, `C:`); compare one form.
pub(crate) fn normal_uri(uri: &str) -> String {
    match uri_to_path(uri) {
        Some(path) => path_to_uri(&path.canonicalize().unwrap_or(path)),
        None => uri.to_owned(),
    }
}

pub(crate) fn language_id(path: &Path, spec: &Spec) -> String {
    let extension = path
        .extension()
        .map(|extension| extension.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "ts" | "mts" | "cts" => "typescript",
        "tsx" => "typescriptreact",
        "js" | "mjs" | "cjs" => "javascript",
        "jsx" => "javascriptreact",
        "py" | "pyi" => "python",
        "rs" => "rust",
        "go" => "go",
        "java" => "java",
        _ => spec.language.as_str(),
    }
    .to_owned()
}

impl Client {
    /// Makes the server see `path` as it is on disk now. Returns its URI and text.
    pub(crate) fn sync(
        &mut self,
        path: &Path,
        spec: &Spec,
    ) -> Result<(String, String, bool), String> {
        let (text, _) = crate::text::read(path)?;
        let uri = normal_uri(&path_to_uri(path));
        let changed = match self.documents.get_mut(&uri) {
            Some(document) if document.text == text => {
                document.used = Instant::now();
                false
            }
            Some(document) => {
                document.version += 1;
                document.text = text.clone();
                document.used = Instant::now();
                let version = document.version;
                self.notify(
                    "textDocument/didChange",
                    json!({
                        "textDocument": { "uri": uri, "version": version },
                        "contentChanges": [{ "text": text }]
                    }),
                )?;
                true
            }
            None => {
                self.evict()?;
                self.notify(
                    "textDocument/didOpen",
                    json!({
                        "textDocument": {
                            "uri": uri,
                            "languageId": language_id(path, spec),
                            "version": 1,
                            "text": text
                        }
                    }),
                )?;
                self.documents.insert(
                    uri.clone(),
                    Document {
                        version: 1,
                        text: text.clone(),
                        used: Instant::now(),
                    },
                );
                true
            }
        };
        Ok((uri, text, changed))
    }

    /// Keeps the number of open files bounded by closing the least recently used.
    pub(crate) fn evict(&mut self) -> Result<(), String> {
        while self.documents.len() >= MAX_OPEN_DOCUMENTS {
            let Some(oldest) = self
                .documents
                .iter()
                .min_by_key(|(_, document)| document.used)
                .map(|(uri, _)| uri.clone())
            else {
                break;
            };
            self.close(&oldest)?;
        }
        Ok(())
    }

    pub(crate) fn close(&mut self, uri: &str) -> Result<(), String> {
        if self.documents.remove(uri).is_some() {
            self.notify(
                "textDocument/didClose",
                json!({ "textDocument": { "uri": uri } }),
            )?;
        }
        Ok(())
    }

    /// Files the agent changed some other way (a command, a formatter) are re-sent; deleted ones closed.
    pub(crate) fn refresh_open(&mut self) -> Result<(), String> {
        let uris: Vec<String> = self.documents.keys().cloned().collect();
        for uri in uris {
            let Some(path) = uri_to_path(&uri) else {
                continue;
            };
            match crate::text::read(&path) {
                Ok((text, _)) => {
                    let Some(document) = self.documents.get_mut(&uri) else {
                        continue;
                    };
                    if document.text != text {
                        document.version += 1;
                        document.text = text.clone();
                        let version = document.version;
                        self.notify(
                            "textDocument/didChange",
                            json!({
                                "textDocument": { "uri": uri, "version": version },
                                "contentChanges": [{ "text": text }]
                            }),
                        )?;
                    }
                }
                Err(_) => {
                    self.close(&uri)?;
                    self.diagnostics.remove(&uri);
                }
            }
        }
        Ok(())
    }

    pub(crate) fn save(&mut self, uri: &str, text: &str) -> Result<(), String> {
        self.notify(
            "textDocument/didSave",
            json!({ "textDocument": { "uri": uri }, "text": text }),
        )
    }

    /// Waits for a verdict on `uri` newer than `after`, then for the server to
    /// stop revising it. Returns whether any verdict arrived in time.
    pub(crate) fn await_diagnostics(
        &mut self,
        uri: &str,
        after: u64,
        wait: Duration,
    ) -> Result<bool, String> {
        let deadline = Instant::now() + wait;
        let version = self.documents.get(uri).map(|document| document.version);
        let earlier = self
            .diagnostics
            .get(uri)
            .map(|published| published.items.clone());
        // A verdict counts when it arrived after `after` and, if the server
        // numbers its verdicts, is for the text we sent last (not a late
        // answer for an older version still in the pipe).
        let current = move |published: &Published| match (published.version, version) {
            (Some(theirs), Some(ours)) => theirs >= ours,
            _ => true,
        };
        let newer = |client: &Self| {
            client
                .diagnostics
                .get(uri)
                .is_some_and(|published| published.seq > after && current(published))
        };
        if !self.pump(deadline, newer)? {
            return Ok(false);
        }
        // Many servers publish fast syntax results first and the full analysis
        // after. A server that does not number its verdicts may also answer
        // for the text before the edit first; when the verdict has not moved
        // since before the edit, give it longer to revise.
        loop {
            let latest = self.diagnostics.get(uri);
            let seen = latest.map_or(0, |published| published.seq);
            let unnumbered_and_unchanged = latest.is_some_and(|published| {
                published.version.is_none() && Some(&published.items) == earlier.as_ref()
            });
            let quiet = if unnumbered_and_unchanged { 1500 } else { 350 };
            let quiet = (Instant::now() + Duration::from_millis(quiet)).min(deadline);
            let revised = self.pump(quiet, |client| {
                client
                    .diagnostics
                    .get(uri)
                    .is_some_and(|published| published.seq > seen)
            })?;
            if !revised || Instant::now() >= deadline {
                return Ok(true);
            }
        }
    }

    pub(crate) fn current(&self, uri: &str) -> Vec<Value> {
        self.diagnostics
            .get(uri)
            .map(|published| published.items.clone())
            .unwrap_or_default()
    }
}
