use serde_json::{json, Value};

use crate::bundle::Gate;
use crate::error::CoreError;
use crate::netproxy::Proxy;
use crate::shell;
use crate::submit::{Remote, Submission};

use super::{completed, new_ticket, Event, Server, DEFERRED};

/// An audit record a worker decided must exist. It is written by the event
/// loop, never directly by the worker, so actor/agent attribution stays in
/// the one place that owns the audit sink.
pub(super) struct AuditNote {
    tool: String,
    target: String,
    decision: String,
    detail: String,
}

impl AuditNote {
    fn new(tool: &str, target: &str, decision: &str, detail: &str) -> Self {
        Self {
            tool: tool.to_owned(),
            target: target.to_owned(),
            decision: decision.to_owned(),
            detail: detail.to_owned(),
        }
    }
}

/// What the pre-approval worker found. `Err` is already worded for the agent.
pub(crate) struct PrecheckOutcome {
    notes: Vec<AuditNote>,
    result: Result<PrecheckPass, String>,
    cancelled: bool,
}

pub(super) struct PrecheckPass {
    submission: Submission,
    checks: Vec<String>,
}

/// What the push worker did. The value is the complete tool result; the
/// one-time credential is never part of it.
pub(crate) struct PushOutcome {
    notes: Vec<AuditNote>,
    result: Value,
}

struct ProcessContext {
    root: std::path::PathBuf,
    proxy_addr: Option<std::net::SocketAddr>,
    proxy: Option<Proxy>,
    remote: Remote,
}

struct PrecheckWork {
    process: ProcessContext,
    gates: Vec<Gate>,
    base: String,
    title: String,
    body: String,
    /// `(session, model)` the host set with `submit.context`: stamped on the
    /// commit and the merge request (FR-CR-05). Empty session means no stamping.
    provenance: (String, String),
}

struct PushWork {
    process: ProcessContext,
    submission: Submission,
    token: String,
}

struct Ran {
    ok: bool,
    output: String,
    cancelled: bool,
}

fn note(notes: &mut Vec<AuditNote>, tool: &str, target: &str, decision: &str, detail: &str) {
    notes.push(AuditNote::new(tool, target, decision, detail));
}

fn replay(server: &mut Server, notes: &[AuditNote]) {
    for note in notes {
        server
            .audit
            .record(&note.tool, &note.target, &note.decision, &note.detail);
    }
}

fn record_attempts(proxy: &Option<Proxy>, command: &str, notes: &mut Vec<AuditNote>) {
    for attempt in proxy.as_ref().map(Proxy::drain).unwrap_or_default() {
        note(
            notes,
            "network",
            &attempt.target,
            if attempt.allowed { "allowed" } else { "denied" },
            command,
        );
    }
}

/// The hosts the proxy refused among the notes taken from `from` on, each once.
fn denied_since(notes: &[AuditNote], from: usize) -> Vec<String> {
    let mut hosts: Vec<String> = Vec::new();
    for note in notes.iter().skip(from) {
        if note.tool == "network" && note.decision == "denied" && !hosts.contains(&note.target) {
            hosts.push(note.target.clone());
        }
    }
    hosts
}

/// What the agent is told when a push fails. A connection the network policy
/// refused is named as the cause: the fix is the allowlist, not the branch.
fn push_failure(branch: &str, repo: &str, denied: &[String]) -> String {
    if denied.is_empty() {
        return format!(
            "The push of \"{branch}\" to {repo} was rejected. If the branch exists there with other commits, fetch and rebase first."
        );
    }
    format!(
        "The push of \"{branch}\" to {repo} never reached the code host: the network policy refused the connection to {}. Rebasing will not help. The code host has to be on the network allowlist; that is the organization's policy to change, or the personal allowlist in settings where no signed policy applies.",
        denied.join(", ")
    )
}

/// Runs one process to completion using the same confinement and cleanup as
/// a shell command. The caller owns sequencing; only the waiting is here.
fn wait_for(
    root: &std::path::Path,
    command: &str,
    timeout: std::time::Duration,
    proxy: Option<std::net::SocketAddr>,
    environment: &[(String, String)],
    limit: u64,
    cancel: &std::sync::atomic::AtomicBool,
) -> Result<String, String> {
    Ok(shell::Running::start(root, command, timeout, proxy, environment, limit)?.wait(cancel))
}

fn run_text(
    root: &std::path::Path,
    command: &str,
    timeout: std::time::Duration,
    proxy: Option<std::net::SocketAddr>,
    environment: &[(String, String)],
    cancel: &std::sync::atomic::AtomicBool,
) -> String {
    wait_for(
        root,
        command,
        timeout,
        proxy,
        environment,
        shell::MAX_OUTPUT_BYTES,
        cancel,
    )
    .unwrap_or_else(|error| error)
}

fn cancelled(output: &str, cancel: &std::sync::atomic::AtomicBool) -> bool {
    output.starts_with(shell::CANCELLED) || cancel.load(std::sync::atomic::Ordering::Relaxed)
}

/// Runs one git command the core needs for itself, confined like any other command.
fn run_git(
    process: &ProcessContext,
    arguments: &str,
    extra: &[(String, String)],
    cancel: &std::sync::atomic::AtomicBool,
    notes: &mut Vec<AuditNote>,
) -> Ran {
    let mut settings = crate::submit::hardening();
    settings.extend(extra.iter().cloned());
    let environment = crate::submit::as_environment(&settings);
    let ran = wait_for(
        &process.root,
        &crate::submit::command_line(&process.root, arguments),
        std::time::Duration::from_secs(120),
        process.proxy_addr,
        &environment,
        shell::MAX_OUTPUT_BYTES,
        cancel,
    );
    record_attempts(&process.proxy, "git", notes);
    match ran {
        Ok(output) => {
            let (ok, printed) = crate::submit::outcome(&output);
            Ran {
                ok,
                output: printed,
                cancelled: cancelled(&output, cancel),
            }
        }
        Err(message) => Ran {
            ok: false,
            output: message,
            cancelled: cancel.load(std::sync::atomic::Ordering::Relaxed),
        },
    }
}

fn rejected(notes: &mut Vec<AuditNote>, message: &str) -> PrecheckOutcome {
    note(notes, "git_submit", "", "rejected", message);
    PrecheckOutcome {
        notes: std::mem::take(notes),
        result: Err(message.to_owned()),
        cancelled: false,
    }
}

fn precheck_cancelled(notes: Vec<AuditNote>) -> PrecheckOutcome {
    PrecheckOutcome {
        notes,
        result: Err(shell::CANCELLED.to_owned()),
        cancelled: true,
    }
}

/// Runs what a submission must pass: the scan for credentials, then each
/// check the organization requires. The sequence is the security contract;
/// it stays serial inside the worker.
fn check_submission(
    work: &PrecheckWork,
    commit: &str,
    cancel: &std::sync::atomic::AtomicBool,
    notes: &mut Vec<AuditNote>,
) -> Result<Vec<String>, String> {
    // Every commit since the branch left the main line is looked at, if that point can be
    // found; otherwise every commit. Each commit matters, not just the net result: a
    // credential added in one commit and deleted in the next is still pushed in the history.
    let mut since = String::new();
    let candidates: Vec<String> = [work.base.as_str(), "HEAD", "main", "master"]
        .iter()
        .filter(|name| !name.is_empty())
        .map(|name| format!("origin/{name}"))
        .collect();
    for candidate in candidates {
        let found = run_git(
            &work.process,
            &format!("rev-parse --verify --quiet {candidate}"),
            &[],
            cancel,
            notes,
        );
        if found.cancelled {
            return Err(shell::CANCELLED.to_owned());
        }
        if found.ok {
            let fork = run_git(
                &work.process,
                &format!("merge-base {candidate} {commit}"),
                &[],
                cancel,
                notes,
            );
            if fork.cancelled {
                return Err(shell::CANCELLED.to_owned());
            }
            if fork.ok && !fork.output.is_empty() {
                since = fork.output;
            }
            break;
        }
    }
    // Read in full by the core itself; a change too large to read in full is not waved through.
    const SCAN_LIMIT: u64 = 16 * 1024 * 1024;
    let environment = crate::submit::as_environment(&crate::submit::hardening());
    let scanned = wait_for(
        &work.process.root,
        &crate::submit::command_line(
            &work.process.root,
            &format!(
                "log --patch --unified=0 --no-color --no-ext-diff --no-textconv --text --format=commit:%H {}",
                if since.is_empty() {
                    commit.to_owned()
                } else {
                    format!("{since}..{commit}")
                }
            ),
        ),
        std::time::Duration::from_secs(120),
        None,
        &environment,
        SCAN_LIMIT,
        cancel,
    )
    .unwrap_or_default();
    if cancelled(&scanned, cancel) {
        return Err(shell::CANCELLED.to_owned());
    }
    let read = scanned.starts_with("exit code 0\n");
    let diff = scanned.split("[stderr]\n").next().unwrap_or_default();
    if diff.contains(&format!("\n{} ", shell::TRUNCATED))
        && diff.ends_with("more bytes not shown\n")
    {
        return Err(
            "Not submitted: the change is too large to scan for credentials in one piece. Split it into smaller submissions.".to_owned(),
        );
    }
    if !read {
        return Err(
            "The changes could not be read to scan them for credentials, so nothing was submitted."
                .to_owned(),
        );
    }
    let findings = crate::secrets::scan_diff(diff);
    if !findings.is_empty() {
        let listed: Vec<String> = findings
            .iter()
            .take(20)
            .map(|finding| {
                format!(
                    "{}:{} looks like a {}",
                    finding.file, finding.line, finding.kind
                )
            })
            .collect();
        return Err(format!(
            "Not submitted: the changes appear to contain credentials.\n{}\nRemove them from the code (and from the commits: amend or rebase, a later commit that deletes them is not enough), then submit again. If a value is needed at run time, read it from the environment.",
            listed.join("\n")
        ));
    }
    let mut passed = vec!["credential scan".to_owned()];
    for gate in &work.gates {
        if cancel.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(shell::CANCELLED.to_owned());
        }
        let output = run_text(
            &work.process.root,
            &gate.command,
            std::time::Duration::from_secs(gate.timeout_secs),
            work.process.proxy_addr,
            &[],
            cancel,
        );
        record_attempts(&work.process.proxy, &gate.command, notes);
        let was_cancelled = cancelled(&output, cancel);
        let ok = output.starts_with("exit code 0\n");
        note(
            notes,
            "gate",
            &gate.title,
            if was_cancelled {
                "cancelled"
            } else if ok {
                "passed"
            } else {
                "failed"
            },
            &gate.command,
        );
        if was_cancelled {
            return Err(shell::CANCELLED.to_owned());
        }
        if !ok {
            // The end of the output is where a failing check says what failed.
            let tail: String = output
                .chars()
                .rev()
                .take(3000)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();
            return Err(format!(
                "Not submitted: the required check \"{}\" failed.\nCommand: {}\n{}\nFix what it reports, commit, and submit again. Do not change the check itself to make it pass.",
                gate.title, gate.command, tail
            ));
        }
        passed.push(gate.title.clone());
    }
    // A check may have rewritten files (a formatter, a lock file). What was checked must still be what is committed.
    let dirty = run_git(
        &work.process,
        "status --porcelain --untracked-files=no",
        &[],
        cancel,
        notes,
    );
    if dirty.cancelled {
        return Err(shell::CANCELLED.to_owned());
    }
    if !dirty.output.is_empty() {
        return Err(
            "Not submitted: the required checks changed tracked files. Review those changes, commit them, and submit again.".to_owned(),
        );
    }
    Ok(passed)
}

/// The whole pre-approval validation and checking pipeline. It has no access
/// to `Server`; anything it decides must be recorded comes back as notes.
fn run_precheck(
    work: PrecheckWork,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> PrecheckOutcome {
    let cancel = cancel.as_ref();
    let mut notes = Vec::new();
    if cancel.load(std::sync::atomic::Ordering::Relaxed) {
        return precheck_cancelled(notes);
    }
    let branch = run_git(
        &work.process,
        "rev-parse --abbrev-ref HEAD",
        &[],
        cancel,
        &mut notes,
    );
    if branch.cancelled {
        return precheck_cancelled(notes);
    }
    if !branch.ok {
        return rejected(
            &mut notes,
            "This workspace is not a git repository, or has no commits yet.",
        );
    }
    let branch = branch.output;
    if crate::submit::is_protected(&branch) || !crate::submit::is_branch_name(&branch) {
        return rejected(
            &mut notes,
            &format!("The current branch \"{branch}\" cannot be submitted directly: it is protected or oddly named. Create a branch with `git switch -c <name>`, commit there, and submit again."),
        );
    }
    let origin = run_git(
        &work.process,
        "remote get-url origin",
        &[],
        cancel,
        &mut notes,
    );
    if origin.cancelled {
        return precheck_cancelled(notes);
    }
    let Some(repo) = crate::submit::repository(&origin.output, &work.process.remote) else {
        return rejected(
            &mut notes,
            &format!(
                "The remote \"origin\" is not a repository on {}; only repositories there can be submitted.",
                work.process.remote.host
            ),
        );
    };
    // What is checked must be what is pushed: nothing uncommitted, and the commit is pinned.
    let dirty = run_git(
        &work.process,
        "status --porcelain --untracked-files=no",
        &[],
        cancel,
        &mut notes,
    );
    if dirty.cancelled {
        return precheck_cancelled(notes);
    }
    if !dirty.output.is_empty() {
        return rejected(
            &mut notes,
            "There are uncommitted changes to tracked files. Commit or discard them first, so that what is checked is exactly what is submitted.",
        );
    }
    // Stamp the commit before it is pinned: the pushed commit and the merge
    // request both carry who and what produced the work (FR-CR-05).
    stamp_provenance(&work, cancel, &mut notes);
    let commit = run_git(&work.process, "rev-parse HEAD", &[], cancel, &mut notes);
    if commit.cancelled {
        return precheck_cancelled(notes);
    }
    let commit = commit.output;
    if commit.len() < 40 || !commit.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return rejected(&mut notes, "Could not determine the commit to submit.");
    }
    let checks = match check_submission(&work, &commit, cancel, &mut notes) {
        Ok(checks) => checks,
        Err(message) if message == shell::CANCELLED => return precheck_cancelled(notes),
        Err(message) => {
            let message = CoreError::SubmissionBlocked(message).to_string();
            note(
                &mut notes,
                "git_submit",
                &format!("{repo} {branch}"),
                "blocked",
                message.lines().next().unwrap_or_default(),
            );
            return PrecheckOutcome {
                notes,
                result: Err(message),
                cancelled: false,
            };
        }
    };
    PrecheckOutcome {
        notes,
        result: Ok(PrecheckPass {
            submission: Submission {
                repo,
                branch,
                base: work.base,
                title: work.title,
                body: provenance_footer(&work.body, &work.provenance),
                commit,
                approved: false,
            },
            checks,
        }),
        cancelled: false,
    }
}

/// Stamps the tip commit with the submission's provenance: the conversation,
/// the model and that the work is AI-generated. Amending rewrites only the
/// message — the pinned commit is read afterwards, and the tree stays what
/// the checks ran on. A signed commit keeps its signature instead, and a
/// commit already stamped is left alone; either way the merge request still
/// carries the footer. A failure is audited but never blocks the submit.
fn stamp_provenance(
    work: &PrecheckWork,
    cancel: &std::sync::atomic::AtomicBool,
    notes: &mut Vec<AuditNote>,
) {
    let (session, model) = &work.provenance;
    if session.is_empty() {
        return;
    }
    let signed = run_git(&work.process, "log -1 --format=%G?", &[], cancel, notes);
    if signed.cancelled {
        return;
    }
    if signed.ok && signed.output.trim() != "N" {
        note(
            notes,
            "git_submit",
            "",
            "skipped",
            "the tip commit is signed; stamping it would drop the signature",
        );
        return;
    }
    let message = run_git(&work.process, "log -1 --format=%B", &[], cancel, notes);
    if message.cancelled || !message.ok || message.output.contains("Kaelvik-Session:") {
        return;
    }
    // Amending needs a committer identity, and the machine the agent runs on
    // is not the person's workstation: there is no global git identity to
    // fall back to. Re-stamping the commit under its own committer is the
    // honest answer — the rewrite changes only the message.
    let who = run_git(
        &work.process,
        "log -1 --format=%cn%n%ce",
        &[],
        cancel,
        notes,
    );
    if who.cancelled || !who.ok {
        return;
    }
    let Some((name, email)) = who.output.split_once('\n') else {
        return;
    };
    if name.trim().is_empty() || email.trim().is_empty() {
        return;
    }
    let identity = [
        ("user.name".to_owned(), name.trim().to_owned()),
        ("user.email".to_owned(), email.trim().to_owned()),
    ];
    let mut amend = format!(
        "commit --amend --no-edit --trailer \"Kaelvik-Session: {session}\" --trailer \"AI-Generated: kaelvik\""
    );
    if !model.is_empty() {
        amend.push_str(&format!(" --trailer \"Kaelvik-Model: {model}\""));
    }
    let stamped = run_git(&work.process, &amend, &identity, cancel, notes);
    if stamped.cancelled {
        return;
    }
    if !stamped.ok {
        note(
            notes,
            "git_submit",
            "",
            "failed",
            "could not stamp the commit with its provenance trailer",
        );
    }
}

/// The merge-request footer carrying the same provenance the commit trailer
/// does (FR-CR-05): it survives amend failures, signed commits and hosts
/// that squash on merge.
fn provenance_footer(body: &str, provenance: &(String, String)) -> String {
    let (session, model) = provenance;
    if session.is_empty() {
        return body.to_owned();
    }
    let model_part = if model.is_empty() {
        String::new()
    } else {
        format!(", model `{model}`")
    };
    format!(
        "{body}\n\n---\nGenerated by Kaelvik (AI-assisted work, session `{session}`{model_part})."
    )
}

fn run_push(work: PushWork, cancel: std::sync::Arc<std::sync::atomic::AtomicBool>) -> PushOutcome {
    let cancel = cancel.as_ref();
    let mut notes = Vec::new();
    let submission = work.submission.clone();
    let target = format!("{} {}", submission.repo, submission.branch);
    let finish = |notes: Vec<AuditNote>, result: Value| PushOutcome { notes, result };
    if cancel.load(std::sync::atomic::Ordering::Relaxed) {
        return finish(
            notes,
            completed(
                format!(
                    "{}
",
                    shell::CANCELLED
                ),
                true,
            ),
        );
    }
    let head = run_git(&work.process, "rev-parse HEAD", &[], cancel, &mut notes);
    if head.cancelled {
        return finish(notes, completed(format!("{}\n", shell::CANCELLED), true));
    }
    if head.output != submission.commit {
        note(
            &mut notes,
            "git_submit",
            &target,
            "failed",
            "the branch changed after it was checked",
        );
        return finish(
            notes,
            completed(
                "The branch changed after it was checked and approved, so nothing was pushed. Submit again.".to_owned(),
                true,
            ),
        );
    }
    // The credential is attached only to requests for this host, and travels in the
    // environment, so it is in no command line and in no file.
    let header = format!(
        "AUTHORIZATION: basic {}",
        crate::base64::encode(format!("x-access-token:{}", work.token).as_bytes())
    );
    let extra = [(
        format!("http.{}.extraheader", work.process.remote.base_url),
        header,
    )];
    // The refspec names the branch itself: this cannot update any other branch, and never forces.
    let before = notes.len();
    let pushed = run_git(
        &work.process,
        &format!(
            "push {}{}.git {}:refs/heads/{}",
            work.process.remote.base_url, submission.repo, submission.commit, submission.branch
        ),
        &extra,
        cancel,
        &mut notes,
    );
    if pushed.cancelled {
        return finish(notes, completed(format!("{}\n", shell::CANCELLED), true));
    }
    if !pushed.ok {
        // The proxy saw every connection the push tried: one it refused is the
        // reason, and no amount of rebasing gets past it.
        let denied = denied_since(&notes, before);
        note(
            &mut notes,
            "git_submit",
            &target,
            "failed",
            if denied.is_empty() {
                "push rejected"
            } else {
                "push blocked by the network policy"
            },
        );
        return finish(
            notes,
            completed(
                push_failure(&submission.branch, &submission.repo, &denied),
                true,
            ),
        );
    }
    note(
        &mut notes,
        "git_submit",
        &target,
        "pushed",
        &submission.title,
    );
    let mut result = completed(
        format!(
            "Pushed branch \"{}\" to {}.",
            submission.branch, submission.repo
        ),
        false,
    );
    result["submitted"] = json!({
        "repo": submission.repo,
        "branch": submission.branch,
        "base": submission.base,
        "title": submission.title,
        "body": submission.body,
        "commit": submission.commit,
    });
    finish(notes, result)
}

impl Server {
    /// Turns a finished precheck into either the approval request or the
    /// refusal. Tickets and audit stay here, on the event loop.
    fn precheck_response(&mut self, outcome: PrecheckOutcome) -> Value {
        replay(self, &outcome.notes);
        if outcome.cancelled {
            return completed(format!("{}\n", shell::CANCELLED), true);
        }
        let pass = match outcome.result {
            Ok(pass) => pass,
            Err(message) => return completed(message, true),
        };
        let PrecheckPass { submission, checks } = pass;
        let ticket = new_ticket();
        let target = format!(
            "{}: {} → {}",
            submission.repo,
            submission.branch,
            if submission.base.is_empty() {
                "default branch"
            } else {
                &submission.base
            }
        );
        let reason = "pushes this branch and opens a pull request for review";
        self.audit.record("git_submit", &target, "asked", reason);
        let response = json!({
            "status": "approval_required",
            "ticket": ticket,
            "tool": "git_submit",
            "target": target,
            "reason": reason,
            // What this submission passed before the person was asked.
            "checks": checks,
            "submission": {
                "repo": submission.repo,
                "branch": submission.branch,
                "base": submission.base,
                "commit": submission.commit,
            },
            // Each submission is confirmed on its own; there is no standing approval for it.
            "confined": false,
            "network": self.network_state(),
        });
        self.submissions.insert(ticket, submission);
        response
    }

    fn defer_precheck(&mut self, work: PrecheckWork) -> Option<Value> {
        let commands = self.commands.as_mut()?;
        if commands.submission_workers > 0 {
            return None;
        }
        let request = commands.request.clone()?;
        let key = commands.next;
        commands.next += 1;
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        commands.submission_requests.insert(
            key,
            super::SubmissionRequest {
                request,
                target: String::new(),
                cancel: cancel.clone(),
            },
        );
        commands.submission_workers += 1;
        let events = commands.events.clone();
        std::thread::spawn(move || {
            let outcome = run_precheck(work, cancel);
            let _ = events.send(Event::SubmissionPrecheckFinished { key, outcome });
        });
        Some(json!({ DEFERRED: key }))
    }

    pub(super) fn submission_precheck_finished(&mut self, key: u64, outcome: PrecheckOutcome) {
        let request = {
            let Some(commands) = &mut self.commands else {
                return;
            };
            commands.submission_workers = commands.submission_workers.saturating_sub(1);
            commands.submission_requests.remove(&key)
        };
        let Some(request) = request else {
            replay(self, &outcome.notes);
            return;
        };
        let response = self.precheck_response(outcome);
        self.send_later(&request.request, response);
    }

    /// Checks that the current branch can be submitted and asks the person.
    pub(super) fn submit(&mut self, arguments: &Value) -> Value {
        let refuse = |server: &mut Self, message: &str| {
            server.audit.record("git_submit", "", "rejected", message);
            completed(message.to_owned(), true)
        };
        if self
            .allowed
            .as_ref()
            .is_some_and(|allowed| !allowed.iter().any(|tool| tool == "git_submit"))
        {
            return refuse(
                self,
                "Denied: planning mode or the current step does not allow submitting.",
            );
        }
        let Some(remote) = self.remote.clone() else {
            return refuse(self, "Submitting needs someone signed in to an organization that issues credentials for it. Tell the user.");
        };
        let text = |key: &str| {
            arguments
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_owned()
        };
        let (title, body, base) = (text("title"), text("body"), text("base"));
        if title.is_empty() || title.len() > 200 || body.len() > 20_000 {
            return refuse(
                self,
                "git_submit needs a title of at most 200 characters and a body of at most 20000.",
            );
        }
        if !base.is_empty() && !crate::submit::is_branch_name(&base) {
            return refuse(self, "base is not a valid branch name.");
        }
        if self
            .commands
            .as_ref()
            .is_some_and(|commands| commands.submission_workers > 0)
        {
            return refuse(
                self,
                "Another submission check or push is already running in this conversation. Wait for it to finish, then submit again.",
            );
        }
        let proxy_addr = match self.proxy_for_commands() {
            Ok(proxy) => proxy,
            Err(error) => return refuse(self, &error.to_string()),
        };
        let work = PrecheckWork {
            process: ProcessContext {
                root: self.workspace.root().to_path_buf(),
                proxy_addr,
                proxy: self.net.clone(),
                remote,
            },
            gates: self.policy.gates.clone(),
            base,
            title,
            body,
            provenance: self.submit_context.clone(),
        };
        let can_defer = self
            .commands
            .as_ref()
            .is_some_and(|commands| commands.request.is_some() && commands.submission_workers == 0);
        if can_defer {
            return self.defer_precheck(work).unwrap_or_else(|| {
                completed(
                    "the submission worker could not be started".to_owned(),
                    true,
                )
            });
        }
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let outcome = run_precheck(work, cancel);
        self.precheck_response(outcome)
    }

    fn defer_push(&mut self, work: PushWork, target: &str) -> Option<Value> {
        let commands = self.commands.as_mut()?;
        if commands.submission_workers > 0 {
            return None;
        }
        let request = commands.request.clone()?;
        let key = commands.next;
        commands.next += 1;
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        commands.submission_requests.insert(
            key,
            super::SubmissionRequest {
                request,
                target: target.to_owned(),
                cancel: cancel.clone(),
            },
        );
        commands.submission_workers += 1;
        let events = commands.events.clone();
        std::thread::spawn(move || {
            let outcome = run_push(work, cancel);
            let _ = events.send(Event::SubmissionPushFinished { key, outcome });
        });
        Some(json!({ DEFERRED: key }))
    }

    fn push_response(&mut self, outcome: PushOutcome) -> Value {
        replay(self, &outcome.notes);
        outcome.result
    }

    pub(super) fn submission_push_finished(&mut self, key: u64, outcome: PushOutcome) {
        let request = {
            let Some(commands) = &mut self.commands else {
                return;
            };
            commands.submission_workers = commands.submission_workers.saturating_sub(1);
            commands.submission_requests.remove(&key)
        };
        let Some(request) = request else {
            replay(self, &outcome.notes);
            return;
        };
        let response = self.push_response(outcome);
        self.send_later(&request.request, response);
    }

    /// Pushes an approved submission with the credential the host obtained for it.
    pub(super) fn push(&mut self, params: &Value) -> Result<Value, CoreError> {
        let ticket = params
            .get("ticket")
            .and_then(Value::as_str)
            .ok_or_else(|| CoreError::InvalidArgs("missing ticket".into()))?;
        let token = params
            .get("token")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if self
            .commands
            .as_ref()
            .is_some_and(|commands| commands.submission_workers > 0)
        {
            return Ok(completed(
                "Another submission check or push is already running in this conversation, so this one was not started. Try it again once that stage finishes.".to_owned(),
                true,
            ));
        }
        let submission = self
            .submissions
            .remove(ticket)
            .filter(|submission| submission.approved)
            .ok_or_else(|| CoreError::NotFound("unknown or already used ticket".into()))?;
        let remote = self
            .remote
            .clone()
            .ok_or_else(|| CoreError::Unavailable("submitting is not available".into()))?;
        let target = format!("{} {}", submission.repo, submission.branch);
        if token.is_empty() || !token.bytes().all(|byte| byte.is_ascii_graphic()) {
            self.audit
                .record("git_submit", &target, "failed", "no credential");
            return Ok(completed(
                format!(
                    "Could not get a credential to push: {}",
                    params
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("none was issued")
                ),
                true,
            ));
        }
        let proxy_addr = self.proxy_for_commands()?;
        let work = PushWork {
            process: ProcessContext {
                root: self.workspace.root().to_path_buf(),
                proxy_addr,
                proxy: self.net.clone(),
                remote,
            },
            submission,
            token: token.to_owned(),
        };
        let can_defer = self
            .commands
            .as_ref()
            .is_some_and(|commands| commands.request.is_some() && commands.submission_workers == 0);
        if can_defer {
            return Ok(self.defer_push(work, &target).unwrap_or_else(|| {
                completed(
                    "the submission worker could not be started".to_owned(),
                    true,
                )
            }));
        }
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let outcome = run_push(work, cancel);
        Ok(self.push_response(outcome))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_push_the_network_policy_blocked_names_the_host_not_a_rebase() {
        let mut notes = vec![AuditNote::new(
            "network",
            "old.example.test:443",
            "denied",
            "git",
        )];
        let before = notes.len();
        note(
            &mut notes,
            "network",
            "proxy.example.test:443",
            "allowed",
            "git",
        );
        note(
            &mut notes,
            "network",
            "git.intranet.test:443",
            "denied",
            "git",
        );
        note(
            &mut notes,
            "network",
            "git.intranet.test:443",
            "denied",
            "git",
        );
        // Only what this push tried counts, and a host is named once.
        let denied = denied_since(&notes, before);
        assert_eq!(denied, ["git.intranet.test:443"]);
        let told = push_failure("fix/login", "acme/shop", &denied);
        assert!(told.contains("git.intranet.test:443"), "{told}");
        assert!(told.contains("network allowlist"), "{told}");
        assert!(!told.contains("fetch and rebase"), "{told}");
    }

    #[test]
    fn a_push_the_code_host_refused_still_suggests_a_rebase() {
        let notes = vec![AuditNote::new(
            "network",
            "code.example.test:443",
            "allowed",
            "git",
        )];
        let denied = denied_since(&notes, 0);
        assert!(denied.is_empty());
        let told = push_failure("fix/login", "acme/shop", &denied);
        assert!(told.contains("fetch and rebase"), "{told}");
        assert!(!told.contains("allowlist"), "{told}");
    }
}
