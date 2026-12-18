use serde_json::{json, Value};

use crate::error::CoreError;
use crate::policy::{Action, Decision};
use crate::tools::Call;

use super::language_servers::LspGate;
use super::{completed, new_ticket, Server};

impl Server {
    pub(super) fn invoke(&mut self, params: &Value) -> Result<Value, CoreError> {
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| CoreError::InvalidArgs("missing tool name".into()))?;
        let arguments = params.get("arguments").cloned().unwrap_or(Value::Null);
        if name == "shell_output" || name == "shell_stop" {
            return Ok(self.job_tool(name, &arguments));
        }
        if name == "git_submit" {
            if self.deferred_submission {
                let reason = "submission is deferred until after the runner agent exits";
                self.audit.record(name, "", "denied", reason);
                return Ok(self.denied(reason));
            }
            if let Some(reason) = self.role_forbids(false) {
                self.audit.record(name, "", "denied", reason);
                return Ok(self.denied(reason));
            }
            return Ok(self.submit(&arguments));
        }
        let call = match Call::parse(&self.workspace, name, &arguments) {
            Ok(call) => call,
            Err(message) => {
                self.audit.record(name, "", "rejected", &message);
                return Ok(completed(message, true));
            }
        };
        if self
            .allowed
            .as_ref()
            .is_some_and(|allowed| !allowed.iter().any(|tool| tool == name))
        {
            let reason = "planning mode or the current step does not allow this tool; it becomes available once the step is approved";
            self.audit.record(name, call.target(), "denied", reason);
            return Ok(completed(format!("Denied: {reason}."), true));
        }
        if let Some(reason) = self.role_forbids(matches!(
            call.action(),
            Action::Read(_) | Action::List(_) | Action::Ask
        )) {
            self.audit.record(name, call.target(), "denied", reason);
            return Ok(self.denied(reason));
        }
        if let Call::Shell { command, .. } | Call::Exec { command, .. } = &call {
            if crate::submit::looks_like_push(command)
                && (self.remote.is_some() || self.deferred_submission)
            {
                let reason = if self.deferred_submission {
                    "pushing is unavailable because submission is deferred until after the runner agent exits"
                } else {
                    "pushing is done with git_submit, which sends the current branch for review; commit your work and call it"
                };
                self.audit.record(name, call.target(), "denied", reason);
                return Ok(self.denied(reason));
            }
        }
        // A rename or an applied code action: the files it touches are only
        // known once the language server has worked it out.
        if matches!(&call, Call::Lsp(query) if query.changes_files()) {
            return Ok(self.start_lsp_edit(name, call));
        }
        let subjects = Self::subjects(name, &call);
        let (mut decision, configured, mut allowed_by) =
            self.judge(name, &call.action(), &subjects);
        // While outside content is fresh the person answers every high-risk
        // call themselves (FR-SE-03): rules and remembered approvals do not
        // stand in for that answer, so no rule is reported as covering it.
        let tainted = self.untrusted.is_some() && high_risk(&call);
        if tainted {
            allowed_by = None;
            if matches!(decision, Decision::Allow) {
                decision = Decision::Ask(
                    "outside content just entered the conversation; confirm this change yourself",
                );
            }
        }
        // A change that reaches its file through a symbolic link is shown to
        // the person with the real target, even where file changes are not
        // otherwise confirmed: a link checked into a repository can point a
        // harmless-looking name at a file nobody meant to edit.
        if matches!(decision, Decision::Allow)
            && matches!(call.action(), Action::Write(_))
            && arguments
                .get("path")
                .and_then(Value::as_str)
                .is_some_and(|raw| self.workspace.through_link(raw))
        {
            decision = Decision::Ask(
                "the path is a symbolic link; the change goes to the file it points to",
            );
        }
        let forced = configured.is_some();
        match decision {
            Decision::Allow => {
                if let Call::Lsp(query) = &call {
                    match self.lsp_gate(name, query) {
                        LspGate::Go => {}
                        LspGate::Refuse(message) => {
                            self.audit.record(name, call.target(), "denied", &message);
                            return Ok(completed(message, true));
                        }
                        LspGate::Ask(response) => {
                            let ticket = response["ticket"].as_str().unwrap_or_default().to_owned();
                            let language =
                                response["language"].as_str().unwrap_or_default().to_owned();
                            self.lsp_starts.insert(ticket.clone(), language);
                            self.pending.insert(ticket, (name.to_owned(), call));
                            return Ok(response);
                        }
                    }
                }
                Ok(self.run(name, call, "allowed"))
            }
            Decision::Deny(reason) => {
                let reason = configured.as_deref().unwrap_or(reason);
                self.audit.record(name, call.target(), "denied", reason);
                Ok(self.denied(reason))
            }
            Decision::Ask(reason) => {
                let reason = configured.as_deref().unwrap_or(reason);
                let ticket = new_ticket();
                #[cfg(target_os = "linux")]
                let confined = crate::linux::filesystem_enforced();
                #[cfg(not(target_os = "linux"))]
                let confined = cfg!(any(target_os = "macos", windows));
                let mut response = json!({
                    "status": "approval_required",
                    "ticket": ticket,
                    "tool": name,
                    "target": call.target(),
                    "reason": reason,
                    // Whether an approved command is kept from writing outside the workspace on this platform.
                    "confined": confined,
                    "network": self.network_state(),
                });
                match &call {
                    Call::Shell { shell, .. } => response["shell"] = json!(shell.label()),
                    Call::Exec { shell, .. } => response["shell"] = json!(shell.session_label()),
                    _ => {}
                }
                if let Call::Ask { questions } = &call {
                    response["options"] = json!(questions[0].options);
                    response["questions"] = json!(questions
                        .iter()
                        .map(|question| {
                            json!({
                                "question": question.question,
                                "options": question.options,
                                "default": question.default,
                            })
                        })
                        .collect::<Vec<_>>());
                }
                // An ask rule wants the person asked every time, even if they approved the tool for the session.
                if forced {
                    response["forced"] = json!(true);
                }
                // The call is asked because outside content is fresh: name the
                // source so the person can weigh it (FR-SE-03).
                if tainted {
                    if let Some((_, source)) = &self.untrusted {
                        response["untrusted"] = json!(source);
                    }
                }
                // An allow rule covers this: the host may skip asking where it already could.
                if let Some(rule) = allowed_by {
                    response["preapproved"] = rule;
                }
                // The narrow rule "always allow" would remember, shown to the person before they choose it.
                let command = match &call {
                    Call::Shell { command, .. } | Call::Exec { command, .. } => {
                        Some(command.as_str())
                    }
                    _ => None,
                };
                if let Some(rule) = crate::rules::suggest(name, command) {
                    response["suggestedRule"] = rule;
                }
                // For a file change the person approving sees what it would look like.
                if let Some(preview) = call.preview() {
                    response["preview"] = match preview {
                        Ok(diff) => json!({
                            "diff": diff.text,
                            "added": diff.added,
                            "removed": diff.removed,
                        }),
                        Err(error) => json!({ "error": error }),
                    };
                }
                self.audit.record(name, call.target(), "asked", reason);
                self.pending.insert(ticket, (name.to_owned(), call));
                Ok(response)
            }
        }
    }

    /// Resolves a pending call. A ticket works once, so a decision cannot be replayed.
    pub(super) fn settle(&mut self, params: &Value, approved: bool) -> Result<Value, CoreError> {
        let ticket = params
            .get("ticket")
            .and_then(Value::as_str)
            .ok_or_else(|| CoreError::InvalidArgs("missing ticket".into()))?;
        if let Some(mut submission) = self.submissions.remove(ticket) {
            let target = format!("{} {}", submission.repo, submission.branch);
            if !approved {
                self.audit
                    .record("git_submit", &target, "refused", "refused by the user");
                return Ok(completed("Refused by the user.".to_owned(), true));
            }
            self.audit
                .record("git_submit", &target, "approved", &submission.title);
            // Approved; the push itself waits for a credential, under a fresh ticket.
            submission.approved = true;
            let next = new_ticket();
            let response = json!({ "status": "credential_required", "ticket": next, "repo": submission.repo, "branch": submission.branch });
            self.submissions.insert(next, submission);
            return Ok(response);
        }
        if self.pending_edits.contains_key(ticket) {
            let reason = params
                .get("reason")
                .and_then(Value::as_str)
                .map(|text| {
                    text.chars()
                        .filter(|c| *c == '\n' || !c.is_control())
                        .take(500)
                        .collect::<String>()
                })
                .filter(|text| !text.trim().is_empty());
            if let Some(outcome) = self.settle_lsp_edit(ticket, approved, reason) {
                return Ok(outcome);
            }
        }
        let (name, call) = self
            .pending
            .remove(ticket)
            .ok_or_else(|| CoreError::NotFound("unknown or already used ticket".into()))?;
        // Approving a language server's start allows it for the rest of this conversation.
        let starting = self.lsp_starts.remove(ticket);
        if let (true, Some(language)) = (approved, &starting) {
            self.lsp.approve(language);
            self.audit.record(
                "lsp",
                language,
                "approved",
                "the person allowed this conversation's language server",
            );
        }
        let clean = |key: &str, limit: usize| {
            params
                .get(key)
                .and_then(Value::as_str)
                .map(|text| {
                    text.chars()
                        .filter(|c| *c == '\n' || !c.is_control())
                        .take(limit)
                        .collect::<String>()
                })
                .filter(|text| !text.trim().is_empty())
        };
        if !approved {
            // The person may say why; the agent is told, and it is on the record.
            return Ok(match clean("reason", 500) {
                Some(reason) => {
                    self.audit.record(
                        &name,
                        call.target(),
                        "refused",
                        &format!("refused by the user: {reason}"),
                    );
                    completed(
                        format!("Refused by the user. Their reason, in their words: {reason}"),
                        true,
                    )
                }
                None => {
                    self.audit
                        .record(&name, call.target(), "refused", "refused by the user");
                    completed("Refused by the user.".to_owned(), true)
                }
            });
        }
        // A question is answered by the approving person: their words, the
        // option they picked, or the default when nobody had to choose.
        if let Call::Ask { questions } = &call {
            let mut given: Vec<String> = params
                .get("answers")
                .and_then(Value::as_array)
                .map(|answers| {
                    answers
                        .iter()
                        .map(|answer| {
                            answer
                                .as_str()
                                .map(|text| {
                                    text.chars()
                                        .filter(|c| *c == '\n' || !c.is_control())
                                        .take(2000)
                                        .collect::<String>()
                                })
                                .unwrap_or_default()
                                .trim()
                                .to_owned()
                        })
                        .collect()
                })
                .unwrap_or_default();
            let reply = crate::tools::answered(questions, |question| {
                if !given.is_empty() {
                    let words = given.remove(0);
                    if !words.is_empty() {
                        return words;
                    }
                }
                clean("answer", 2000)
                    .or_else(|| question.default.clone())
                    .or_else(|| question.options.first().cloned())
                    .unwrap_or_else(|| "approved".to_owned())
            });
            self.audit.record(&name, call.target(), "answered", &reply);
            return Ok(completed(format!("The person answered: {reply}"), false));
        }
        // A command the person edited before allowing it runs as edited, after the same rules.
        if let (
            Some(edited),
            Call::Shell {
                command,
                shell,
                timeout,
                background,
            },
        ) = (clean("command", 8000), &call)
        {
            if edited.trim() != command.trim() {
                let edited_call = Call::Shell {
                    command: edited.trim().to_owned(),
                    shell: *shell,
                    timeout: *timeout,
                    background: *background,
                };
                let subjects = Self::subjects(&name, &edited_call);
                let pushing =
                    self.remote.is_some() && crate::submit::looks_like_push(edited_call.target());
                let refusal = if pushing {
                    Some("pushing is done with git_submit".to_owned())
                } else {
                    match self.judge(&name, &Action::Shell, &subjects) {
                        (Decision::Deny(reason), configured, _) => {
                            Some(configured.unwrap_or_else(|| reason.to_owned()))
                        }
                        _ => None,
                    }
                };
                if let Some(reason) = refusal {
                    self.audit
                        .record(&name, edited_call.target(), "denied", &reason);
                    return Ok(completed(
                        format!("The edited command was denied by policy: {reason}."),
                        true,
                    ));
                }
                self.audit.record(
                    &name,
                    edited_call.target(),
                    "edited",
                    &format!("the person changed the command before allowing it; was: {command}"),
                );
                if let Some(commands) = &mut self.commands {
                    commands.edited = true;
                }
                let edited_target = edited_call.target().to_owned();
                let mut outcome = self.run(&name, edited_call, "approved");
                if let Some(content) = outcome["content"].as_str() {
                    outcome["content"] = json!(format!(
                        "The person edited your command before running it. What ran: {}\n\n{content}",
                        edited_target
                    ));
                }
                return Ok(outcome);
            }
        }
        if let Call::Lsp(query) = &call {
            if starting.is_none() {
                // Approved for another reason (an ask rule on the path); starting the server is a separate question.
                if let LspGate::Ask(_) | LspGate::Refuse(_) = self.lsp_gate(&name, query) {
                    let message =
                        "Starting the language server needs its own approval; call the tool again.";
                    self.audit.record(&name, call.target(), "denied", message);
                    return Ok(completed(message.to_owned(), true));
                }
            }
        }
        Ok(self.run(&name, call, "approved"))
    }
}

/// Calls that change something or hand the agent a shell: the ones outside
/// content may never trigger without the person's own answer (FR-SE-03).
fn high_risk(call: &Call) -> bool {
    matches!(
        call,
        Call::Write { .. }
            | Call::Delete { .. }
            | Call::Edit { .. }
            | Call::Shell { .. }
            | Call::Exec { .. }
            | Call::Type { .. }
    )
}
