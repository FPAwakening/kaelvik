//! Renames and code actions: a language server works out a change to any
//! number of files; the core judges every one of those files as it would a
//! `file_edit` of it, shows the person the whole change, and writes it.

use std::path::PathBuf;

use serde_json::{json, Value};

use crate::lsp::edit::{Plan, PlannedEdit};
use crate::policy::{Action, Decision};
use crate::rules::Subject;
use crate::tools::Call;

use super::language_servers::LspGate;
use super::{completed, new_ticket, Server};

/// How much of the diff goes back to the model; the person sees it whole.
const MAX_RESULT_DIFF: usize = 12_000;

/// A worked-out change waiting for the person's decision.
pub(super) struct PendingEdit {
    name: String,
    target: String,
    edit: PlannedEdit,
}

impl Server {
    /// A rename_symbol, or a code_action with "apply", as it comes in.
    pub(super) fn start_lsp_edit(&mut self, name: &str, call: Call) -> Value {
        // The tool and the file it starts from are judged first, so a refused
        // change does not even start a language server.
        let subjects = Self::subjects(name, &call);
        if let (Decision::Deny(reason), configured, _) = self.judge(name, &call.action(), &subjects)
        {
            let reason = configured.unwrap_or_else(|| reason.to_owned());
            self.audit.record(name, call.target(), "denied", &reason);
            return self.denied(&reason);
        }
        let Call::Lsp(query) = &call else {
            return completed("not a language-server change".into(), true);
        };
        match self.lsp_gate(name, query) {
            LspGate::Go => self.plan_lsp_edit(name, query, "allowed"),
            LspGate::Refuse(message) => {
                self.audit.record(name, query.target(), "denied", &message);
                completed(message, true)
            }
            LspGate::Ask(response) => {
                let ticket = response["ticket"].as_str().unwrap_or_default().to_owned();
                let language = response["language"].as_str().unwrap_or_default().to_owned();
                self.lsp_starts.insert(ticket.clone(), language);
                self.pending.insert(ticket, (name.to_owned(), call));
                response
            }
        }
    }

    /// Asks the server for the change; then judges, proposes or applies it.
    /// Planning a rename can mean minutes of indexing, so in asynchronous
    /// mode it runs on a worker exactly like a language-server question: the
    /// request loop never waits for it, and the judging and proposing happen
    /// when the worker's answer comes back.
    pub(super) fn plan_lsp_edit(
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
        if let Some(deferred) = self.defer_lsp_plan(name, query, decision, &root, proxy) {
            return deferred;
        }
        let planned = self.lsp.plan(query, &root, proxy);
        self.record_lsp_events();
        self.finish_lsp_plan(name, query.target(), decision, planned)
    }

    /// What a finished plan becomes: an answer, or a proposed change.
    pub(super) fn finish_lsp_plan(
        &mut self,
        name: &str,
        target: &str,
        decision: &str,
        planned: Result<Plan, String>,
    ) -> Value {
        match planned {
            Err(message) => {
                self.audit.record(name, target, decision, &message);
                completed(message, true)
            }
            Ok(Plan::Listing(text)) => {
                self.audit.record(name, target, decision, "ok");
                completed(text, false)
            }
            Ok(Plan::Edit(edit)) => self.propose_edit(name, target.to_owned(), edit),
        }
    }

    /// Every file the change touches is judged as a write of that file. Any
    /// refusal refuses the whole change; any "ask" asks once for all of it.
    fn propose_edit(&mut self, name: &str, target: String, edit: PlannedEdit) -> Value {
        let root = self.workspace.root().to_path_buf();
        let mut asks: Vec<String> = Vec::new();
        let mut forced = false;
        for file in &edit.files {
            let relative = self.workspace.relative(&file.path);
            let refusal = match self.workspace.resolve(&relative) {
                Ok(real) if real == file.path => None,
                Ok(_) => Some(format!("it reaches {relative} through a link")),
                Err(error) => Some(format!("{relative}: {error}")),
            }
            .or_else(|| {
                crate::rules::hidden(&root, &self.workspace.inside(&file.path))
                    .then(|| format!("it touches {relative}, which is hidden from the agent"))
            });
            if let Some(why) = refusal {
                let message = format!("The change was not applied: {why}.");
                self.audit.record(name, &target, "denied", &message);
                return completed(message, true);
            }
            let subjects = [
                Subject::Tool(name),
                Subject::Path {
                    path: &relative,
                    write: true,
                },
            ];
            match self.judge(name, &Action::Write(&relative), &subjects) {
                (Decision::Deny(reason), configured, _) => {
                    let reason = configured.unwrap_or_else(|| reason.to_owned());
                    let message = self.denial_text(&format!(
                        "{reason} ({relative}). The change touches that file, so none of it was applied"
                    ));
                    self.audit.record(name, &target, "denied", &message);
                    return completed(message, true);
                }
                (Decision::Ask(reason), configured, _) => {
                    forced |= configured.is_some();
                    let reason = configured.unwrap_or_else(|| reason.to_owned());
                    if !asks.contains(&reason) {
                        asks.push(reason);
                    }
                }
                (Decision::Allow, _, _) => {}
            }
        }
        // While outside content is fresh the person answers every change
        // themselves (FR-SE-03): a rename or a code action writes files no
        // differently from file_edit, so rules and remembered approvals do not
        // stand in for that answer here either.
        if self.untrusted.is_some() {
            let reason =
                "outside content just entered the conversation; confirm this change yourself"
                    .to_owned();
            if !asks.contains(&reason) {
                asks.push(reason);
            }
        }
        if asks.is_empty() {
            return self.apply_lsp_edit(name, &target, &edit, "allowed");
        }
        let ticket = new_ticket();
        #[cfg(target_os = "linux")]
        let confined = crate::linux::filesystem_enforced();
        #[cfg(not(target_os = "linux"))]
        let confined = cfg!(any(target_os = "macos", windows));
        let mut combined = String::new();
        let (mut added, mut removed) = (0, 0);
        let files: Vec<Value> = edit
            .files
            .iter()
            .map(|file| {
                let relative = self.workspace.relative(&file.path);
                let diff = crate::review::diff(&file.before, &file.after);
                added += diff.added;
                removed += diff.removed;
                combined.push_str(&format!("--- a/{relative}\n+++ b/{relative}\n{}", diff.text));
                json!({ "path": relative, "diff": diff.text, "added": diff.added, "removed": diff.removed })
            })
            .collect();
        let mut response = json!({
            "status": "approval_required",
            "ticket": ticket,
            "tool": name,
            "target": format!("{} — {} file(s)", edit.summary, edit.files.len()),
            "reason": asks.join("; "),
            "confined": confined,
            "network": self.network_state(),
            "preview": { "diff": combined, "added": added, "removed": removed, "files": files },
        });
        if forced {
            response["forced"] = json!(true);
        }
        if let Some((_, source)) = &self.untrusted {
            response["untrusted"] = json!(source);
        }
        self.audit.record(name, &target, "asked", &asks.join("; "));
        self.pending_edits.insert(
            ticket,
            PendingEdit {
                name: name.to_owned(),
                target,
                edit,
            },
        );
        response
    }

    /// The person's answer to a proposed change, if the ticket is one.
    pub(super) fn settle_lsp_edit(
        &mut self,
        ticket: &str,
        approved: bool,
        reason: Option<String>,
    ) -> Option<Value> {
        let pending = self.pending_edits.remove(ticket)?;
        if !approved {
            let (record, said) = match reason {
                Some(reason) => (
                    format!("refused by the user: {reason}"),
                    format!("Refused by the user. Their reason, in their words: {reason}"),
                ),
                None => (
                    "refused by the user".to_owned(),
                    "Refused by the user.".to_owned(),
                ),
            };
            self.audit
                .record(&pending.name, &pending.target, "refused", &record);
            return Some(completed(said, true));
        }
        Some(self.apply_lsp_edit(&pending.name, &pending.target, &pending.edit, "approved"))
    }

    /// Writes every file of the change, or none: a file that changed since the
    /// change was worked out refuses it, and a write that fails puts back the
    /// files already written.
    fn apply_lsp_edit(
        &mut self,
        name: &str,
        target: &str,
        edit: &PlannedEdit,
        decision: &str,
    ) -> Value {
        let relatives: Vec<String> = edit
            .files
            .iter()
            .map(|file| self.workspace.relative(&file.path))
            .collect();
        // Serialize the check-and-write against the cores of parallel
        // conversations; locking in one sorted order keeps two cores from
        // waiting on each other.
        let mut ordered: Vec<&std::path::Path> =
            edit.files.iter().map(|file| file.path.as_path()).collect();
        ordered.sort();
        let locks: Vec<crate::filelock::Lock> = self
            .locks_dir
            .iter()
            .flat_map(|dir| {
                ordered
                    .iter()
                    .filter_map(|path| crate::filelock::Lock::for_file_in(path, dir))
            })
            .collect();
        let _guards: Vec<crate::filelock::Guard<'_>> = locks
            .iter()
            .filter_map(crate::filelock::Lock::acquire)
            .collect();
        for (file, relative) in edit.files.iter().zip(&relatives) {
            let now = crate::text::read(&file.path).map(|(text, _)| text);
            if now.as_deref() != Ok(file.before.as_str()) {
                let message = format!(
                    "{relative} changed after the change was worked out; nothing was written. Call {name} again."
                );
                self.audit.record(name, target, "conflict", &message);
                return completed(message, true);
            }
        }
        let mut written: Vec<usize> = Vec::new();
        for (index, file) in edit.files.iter().enumerate() {
            let encoding = crate::text::encoding_of(&file.path);
            if let Err(error) =
                crate::text::write_confined(&self.workspace, &file.path, &file.after, encoding)
            {
                for done in written.iter().rev() {
                    let back = &edit.files[*done];
                    let _ = crate::text::write_confined(
                        &self.workspace,
                        &back.path,
                        &back.before,
                        crate::text::encoding_of(&back.path),
                    );
                }
                let message = format!(
                    "Could not write {}: {error}. Nothing was changed (the files already written were put back).",
                    relatives[index]
                );
                self.audit.record(name, target, decision, &message);
                return completed(message, true);
            }
            written.push(index);
        }
        let mut reviews = Vec::new();
        let mut listed = Vec::new();
        let mut diffs = String::new();
        for (file, relative) in edit.files.iter().zip(&relatives) {
            self.failed_edits.remove(relative);
            if let Some(review) =
                self.snapshots
                    .record(&new_ticket(), relative, Some(&file.before), &file.after)
            {
                reviews.push(review);
            }
            let diff = crate::review::diff(&file.before, &file.after);
            listed.push(format!(
                "{} +{} -{}",
                crate::edit::header(relative, &file.after),
                diff.added,
                diff.removed
            ));
            if diffs.len() < MAX_RESULT_DIFF {
                diffs.push_str(&format!("--- {relative}\n{}", diff.text));
            }
        }
        if diffs.len() > MAX_RESULT_DIFF {
            let cut = (0..=MAX_RESULT_DIFF)
                .rev()
                .find(|at| diffs.is_char_boundary(*at))
                .unwrap_or(0);
            diffs.truncate(cut);
            diffs.push_str("\n… (diff cut short; read the files for the rest)\n");
        }
        let proxy = self.proxy_for_commands().ok().flatten();
        let root = self.workspace.root().to_path_buf();
        let changed: Vec<(PathBuf, String)> = edit
            .files
            .iter()
            .zip(&relatives)
            .map(|(file, relative)| (file.path.clone(), relative.clone()))
            .collect();
        let verdict = self.lsp.after_files(&changed, &root, proxy);
        self.record_lsp_events();
        self.audit.record(
            name,
            target,
            decision,
            &format!("ok: {} file(s): {}", relatives.len(), relatives.join(", ")),
        );
        let content = format!(
            "Applied {}: {} file(s) changed. New tags:\n{}{}{}\n\n{}",
            edit.summary,
            edit.files.len(),
            listed.join("\n"),
            edit.note
                .as_deref()
                .map(|note| format!("\n{note}"))
                .unwrap_or_default(),
            verdict.unwrap_or_default(),
            diffs
        );
        let mut result = completed(content, false);
        if !reviews.is_empty() {
            result["reviews"] = json!(reviews);
        }
        result
    }
}
