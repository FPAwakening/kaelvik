use serde_json::{json, Value};

use crate::policy::{Action, Decision};
use crate::rules::Subject;

use super::{completed, new_ticket, Event, Server, DEFERRED};

/// What a language-server call needs before it can be answered.
pub(super) enum LspGate {
    Go,
    Refuse(String),
    /// An approval request for starting the server, ready to hand to the host.
    Ask(Value),
}

impl Server {
    /// Whether a language-server call may go ahead. Starting a server runs a
    /// program, so it is judged as the command it is: the person's role, the
    /// configured rules for that command line (and for the tool name `lsp`),
    /// then the person's approval, given once per language per conversation.
    pub(super) fn lsp_gate(&mut self, name: &str, query: &crate::lsp::Query) -> LspGate {
        let root = self.workspace.root().to_path_buf();
        if !self.lsp.enabled() {
            return LspGate::Refuse("Language servers are switched off in Settings → Language servers. Use file_search and symbol_search instead.".into());
        }
        if query.tool == crate::lsp::Tool::Diagnostics && query.path.is_none() {
            return LspGate::Go;
        }
        let language = match self.lsp.language_for(query, &root) {
            Ok(language) => language,
            Err(message) => return LspGate::Refuse(message),
        };
        let command = match self.lsp.gate(&language, &root) {
            crate::lsp::Gate::Ready => return LspGate::Go,
            crate::lsp::Gate::Unavailable(message) => return LspGate::Refuse(message),
            crate::lsp::Gate::Ask(command) => command,
        };
        if let Some(reason) = self.role_forbids(false) {
            return LspGate::Refuse(self.denial_text(&format!(
                "{reason} (a language server is a program the core would start)"
            )));
        }
        let subjects = [
            Subject::Tool(name),
            Subject::Tool("lsp"),
            Subject::Command(&command),
        ];
        let (decision, configured, allowed_by) = self.judge(name, &Action::Shell, &subjects);
        let label = self.lsp.label(&language);
        match decision {
            Decision::Allow => {
                self.lsp.approve(&language);
                LspGate::Go
            }
            Decision::Deny(reason) => LspGate::Refuse(self.denial_text(&format!(
                "starting the {label} language server ({command}): {}",
                configured.as_deref().unwrap_or(reason)
            ))),
            Decision::Ask(reason) => {
                let reason = configured.unwrap_or_else(|| {
                    format!(
                        "{reason}: {name} needs the {label} language server, which runs as a confined program and stays for this conversation"
                    )
                });
                #[cfg(target_os = "linux")]
                let confined = crate::linux::filesystem_enforced();
                #[cfg(not(target_os = "linux"))]
                let confined = cfg!(any(target_os = "macos", windows));
                let ticket = new_ticket();
                let mut response = json!({
                    "status": "approval_required",
                    "ticket": ticket,
                    "tool": name,
                    "target": command,
                    "reason": reason,
                    "confined": confined,
                    "network": self.network_state(),
                    "language": language,
                });
                if let Some(rule) = allowed_by {
                    response["preapproved"] = rule;
                }
                self.audit.record("lsp", &command, "asked", &reason);
                LspGate::Ask(response)
            }
        }
    }

    pub(super) fn ask_language_server(
        &mut self,
        name: &str,
        query: &crate::lsp::Query,
        decision: &str,
    ) -> Value {
        let proxy = match self.proxy_for_commands() {
            Ok(proxy) => proxy,
            Err(error) => {
                let message = error.to_string();
                self.audit.record(name, query.target(), decision, &message);
                return completed(message, true);
            }
        };
        let root = self.workspace.root().to_path_buf();
        if let Some(deferred) = self.defer_lsp(name, query, decision, &root, proxy) {
            return deferred;
        }
        let outcome = self.lsp.run(query, &root, proxy);
        self.record_lsp_events();
        match outcome {
            Ok(content) => {
                self.audit.record(name, query.target(), decision, "ok");
                completed(content, false)
            }
            Err(message) => {
                self.audit.record(name, query.target(), decision, &message);
                completed(message, true)
            }
        }
    }

    /// Defers an approved language-server call to a worker in asynchronous mode.
    /// The language servers themselves remain serialized by `lsp::Manager`.
    fn defer_lsp(
        &mut self,
        name: &str,
        query: &crate::lsp::Query,
        decision: &str,
        root: &std::path::Path,
        proxy: Option<std::net::SocketAddr>,
    ) -> Option<Value> {
        const MAX_LSP_WORKERS: usize = 8;
        if self
            .commands
            .as_ref()
            .is_some_and(|commands| commands.lsp_workers >= MAX_LSP_WORKERS)
        {
            let message = format!(
                "{MAX_LSP_WORKERS} language-server questions are already waiting; ask one of them to finish or cancel it first"
            );
            self.audit.record(name, query.target(), decision, &message);
            return Some(completed(message, true));
        }
        let commands = self.commands.as_mut()?;
        let request = commands.request.clone()?;
        let key = commands.next;
        commands.next += 1;
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        commands.lsp_requests.insert(
            key,
            super::LspRequest {
                request,
                name: name.to_owned(),
                target: query.target().to_owned(),
                decision: decision.to_owned(),
                cancel: cancel.clone(),
            },
        );
        commands.lsp_workers += 1;
        let events = commands.events.clone();
        let mut lsp = self.lsp.clone();
        let query = query.clone();
        let root = root.to_path_buf();
        std::thread::spawn(move || {
            let outcome = lsp.run_with_cancel(&query, &root, proxy, Some(cancel));
            drop(lsp);
            let _ = events.send(Event::LspFinished { key, outcome });
        });
        Some(json!({ DEFERRED: key }))
    }

    /// A worker finished a language-server call. Cancellation may already have
    /// removed its pending request; then its answer is simply dropped.
    pub(super) fn lsp_finished(&mut self, key: u64, outcome: Result<String, String>) {
        let (pending, last_worker) = self
            .commands
            .as_mut()
            .map(|commands| {
                commands.lsp_workers = commands.lsp_workers.saturating_sub(1);
                (
                    commands.lsp_requests.remove(&key),
                    commands.lsp_workers == 0,
                )
            })
            .unwrap_or((None, false));
        // While another worker holds the manager, lifecycle notes must not
        // queue this loop behind it. Once the last worker has finished, taking
        // them cannot wait for another LSP request and must not lose them.
        let events = if last_worker {
            self.lsp.take_events()
        } else {
            self.lsp.try_take_events()
        };
        for event in events {
            self.audit
                .record("lsp", &event.target, event.what, &event.detail);
        }
        let Some(pending) = pending else {
            return;
        };
        let result = match outcome {
            Ok(content) => {
                self.audit
                    .record(&pending.name, &pending.target, &pending.decision, "ok");
                completed(content, false)
            }
            Err(message) => {
                self.audit
                    .record(&pending.name, &pending.target, &pending.decision, &message);
                completed(message, true)
            }
        };
        self.send_later(&pending.request, result);
    }

    /// Defers the planning of a rename or code action to a worker in
    /// asynchronous mode, exactly where a language-server question would go.
    pub(super) fn defer_lsp_plan(
        &mut self,
        name: &str,
        query: &crate::lsp::Query,
        decision: &str,
        root: &std::path::Path,
        proxy: Option<std::net::SocketAddr>,
    ) -> Option<Value> {
        const MAX_LSP_WORKERS: usize = 8;
        if self
            .commands
            .as_ref()
            .is_some_and(|commands| commands.lsp_workers >= MAX_LSP_WORKERS)
        {
            let message = format!(
                "{MAX_LSP_WORKERS} language-server questions are already waiting; ask one of them to finish or cancel it first"
            );
            self.audit.record(name, query.target(), decision, &message);
            return Some(completed(message, true));
        }
        let commands = self.commands.as_mut()?;
        let request = commands.request.clone()?;
        let key = commands.next;
        commands.next += 1;
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        commands.lsp_requests.insert(
            key,
            super::LspRequest {
                request,
                name: name.to_owned(),
                target: query.target().to_owned(),
                decision: decision.to_owned(),
                cancel: cancel.clone(),
            },
        );
        commands.lsp_workers += 1;
        let events = commands.events.clone();
        let mut lsp = self.lsp.clone();
        let query = query.clone();
        let root = root.to_path_buf();
        std::thread::spawn(move || {
            let outcome = lsp.plan_with_cancel(&query, &root, proxy, Some(cancel));
            drop(lsp);
            let _ = events.send(super::Event::LspPlanFinished { key, outcome });
        });
        Some(json!({ DEFERRED: key }))
    }

    /// A worker finished planning a rename or code action. The judging and
    /// the proposal to the person happen here, on the request loop, exactly
    /// as they would have had the plan been worked out synchronously.
    pub(super) fn lsp_plan_finished(
        &mut self,
        key: u64,
        outcome: Result<crate::lsp::edit::Plan, String>,
    ) {
        let (pending, last_worker) = self
            .commands
            .as_mut()
            .map(|commands| {
                commands.lsp_workers = commands.lsp_workers.saturating_sub(1);
                (
                    commands.lsp_requests.remove(&key),
                    commands.lsp_workers == 0,
                )
            })
            .unwrap_or((None, false));
        let events = if last_worker {
            self.lsp.take_events()
        } else {
            self.lsp.try_take_events()
        };
        for event in events {
            self.audit
                .record("lsp", &event.target, event.what, &event.detail);
        }
        let Some(pending) = pending else {
            return;
        };
        let result =
            self.finish_lsp_plan(&pending.name, &pending.target, &pending.decision, outcome);
        self.send_later(&pending.request, result);
    }

    /// Before a file changes: what its language server says now, if one is allowed and wanted.
    pub(super) fn lsp_baseline(&mut self, path: &std::path::Path) -> Option<crate::lsp::Baseline> {
        let proxy = self.proxy_for_commands().ok().flatten();
        let root = self.workspace.root().to_path_buf();
        let baseline = self.lsp.before_edit(path, &root, proxy, None);
        self.record_lsp_events();
        baseline
    }

    /// Language servers started, restarted, crashed or stopped go on the record.
    pub(super) fn record_lsp_events(&mut self) {
        for event in self.lsp.try_take_events() {
            self.audit
                .record("lsp", &event.target, event.what, &event.detail);
        }
    }
}
