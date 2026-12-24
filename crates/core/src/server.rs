use std::collections::HashMap;
use std::hash::{BuildHasher, Hasher, RandomState};

use serde_json::{json, Value};

use crate::audit::Audit;
use crate::bundle::Bundle;
use crate::error::CoreError;
use crate::netproxy::Proxy;
use crate::paths::Workspace;
use crate::protocol::{CoreRpcError, CoreRpcErrorData, CoreRpcErrorResponse, JsonRpcVersion};
use crate::review::Snapshots;
use crate::rules::{Layer, Protected, Rule, RuleSet};
use crate::shell;
use crate::store::Store;
use crate::submit::{Remote, Submission};
use crate::tools::Call;
use crate::watch;

mod approvals;
mod execution;
mod language_servers;
mod lsp_edits;
mod mcp;
mod network;
mod permissions;
mod policy;
mod review;
mod sessions;
mod submission;

/// Runtime extension telemetry is reported by the desktop host, never accepted
/// as an authorization decision. Only manifest identities and fixed event
/// categories may enter this audit path, not extension arguments or outputs.
fn runtime_extension_event(target: &str, decision: &str, detail: &str) -> bool {
    if decision == "runtimeCleared" {
        return target == "mcp-selection" && detail.is_empty();
    }
    static IDENTITY: std::sync::LazyLock<Option<regex::Regex>> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"\A[a-z0-9][a-z0-9-]{0,39}(?:\.[a-z0-9][a-z0-9-]{0,39}){1,3}@(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(?:-[0-9A-Za-z.-]{1,32})?\z",
        )
        .ok()
    });
    target.len() <= 217
        && matches!(
            (decision, detail),
            ("runtimeUsed", "subagent")
                | ("runtimeSelected", "mcp" | "sop")
                | ("runtimeDenied", "before_tool")
        )
        && IDENTITY
            .as_ref()
            .is_some_and(|pattern| pattern.is_match(target))
}

/// Handles JSON-RPC requests from the host process. Every tool call passes
/// through `invoke`, which is the single place that authorizes, executes and
/// records it.
pub struct Server {
    workspace: Workspace,
    audit: Audit,
    snapshots: Snapshots,
    /// Calls waiting for the user's decision, keyed by a one-time ticket.
    pending: HashMap<String, (String, Call)>,
    /// Consecutive failed edits per file, so a model guessing at line numbers is stopped.
    failed_edits: HashMap<String, u32>,
    /// When set, only these tools are offered and allowed: the reading tools while planning, or one step's tools in a procedure.
    allowed: Option<Vec<String>>,
    /// The organization's rules in force: built in until a signed bundle is accepted.
    policy: Bundle,
    /// The only key a bundle may be signed with. Without it no bundle is accepted.
    policy_key: Option<[u8; 32]>,
    /// The proxy commands are pointed at; started when the first command runs.
    net: Option<Proxy>,
    /// Destinations the person using this machine has added. Honoured only
    /// while the built-in policy is in force: an organization's list is final.
    extra_hosts: Vec<String>,
    /// Destinations the person added at runtime through the settings page.
    /// Kept apart from `extra_hosts` so replacing this layer never drops the
    /// launch-time entries, which are the host's own configuration.
    live_hosts: Vec<String>,
    /// The person's own choice of whether browser pages face the network
    /// rules, per dimension. Applied only where the policy in force leaves
    /// the dimension to the person — always so under the built-in policy.
    browser_open: crate::bundle::BrowserOpen,
    /// Where submissions go. Set by the host once someone is signed in to an
    /// organization that issues credentials; without it nothing can be submitted.
    remote: Option<Remote>,
    /// A runner whose work is submitted only after the agent exits. One-way:
    /// once set, neither the submission tool nor push-shaped commands are available.
    deferred_submission: bool,
    /// Commands left running, by job number. Dropping one stops it, so none outlives this core.
    /// The snapshot taken when a job started lets its file changes be reported when it ends.
    jobs: std::collections::BTreeMap<u64, Job>,
    next_job: u64,
    /// The repository this workspace is, read once at start, before the agent has run anything.
    repository: Option<String>,
    /// What a submission stamps on the commit it sends for review: the
    /// conversation id and the model's name (FR-CR-05), set by the host.
    submit_context: (String, String),
    /// Turns counted on user messages appended so far. Turns bound the window
    /// untrusted content degrades approvals in (FR-SE-03).
    turn: u64,
    /// External content entered the conversation: the user-message turns the
    /// window still covers (the tainted one plus two more) and the source that
    /// brought it in. While set, high-risk calls drop to an ask the host may
    /// not answer for the person.
    untrusted: Option<(u64, String)>,
    /// Where conversations are kept, and the store itself once the host has handed over the key.
    sessions_dir: Option<std::path::PathBuf>,
    store: Option<Store>,
    /// Where lock files for workspace writes are kept (beside the audit log,
    /// outside the workspace). `None` leaves writes unserialized between cores.
    locks_dir: Option<std::path::PathBuf>,
    /// Submissions waiting for the person's approval, then for a credential, by ticket.
    submissions: HashMap<String, Submission>,
    /// The host asks to be told before a file changes. Off by default: writes are confined and reviewable.
    ask_writes: bool,
    /// The project's and the person's own rules and protected paths, as the host last handed them over.
    local_rules: Vec<Rule>,
    local_protected: Vec<Protected>,
    /// Every layer together: the organization's from the bundle, then the local ones.
    rules: RuleSet,
    /// This conversation's language servers, started on first use under the command sandbox.
    lsp: crate::lsp::Manager,
    /// External MCP stdio servers this core owns, confined like commands.
    mcp: HashMap<String, mcp::McpProcess>,
    /// Distinguishes a restarted server's stdout thread from the one it replaced.
    next_mcp: u64,
    /// Tickets that ask to start a language server rather than to run the call itself.
    lsp_starts: HashMap<String, String>,
    /// Multi-file changes a language server worked out, waiting for the person, keyed by ticket.
    pending_edits: HashMap<String, lsp_edits::PendingEdit>,
    /// Waited-for commands, when the core answers other requests while they
    /// run (see `serve`). `None` in the plain one-request-at-a-time mode.
    commands: Option<Commands>,
    /// The conversation's persistent shell session (ADR 0083), started on the
    /// first `shell_exec` and ended with this core — or by a cancel/timeout.
    session: Option<std::sync::Arc<shell::Session>>,
}

/// What the request loop hands the server: a request line from the host, the
/// end of a command that ran on its own thread, or the end of the input.
pub enum Event {
    Line(String),
    Finished {
        key: u64,
        end: CommandEnd,
    },
    McpOutput {
        id: String,
        generation: u64,
        line: String,
    },
    McpEnded {
        id: String,
        generation: u64,
        error: Option<String>,
    },
    /// Time to look again at a deferred `shell_output` wait.
    JobWait {
        key: u64,
    },
    /// A language-server worker has an answer for a deferred tool call.
    LspFinished {
        key: u64,
        outcome: Result<String, String>,
    },
    /// A language-server worker finished planning a rename or code action.
    LspPlanFinished {
        key: u64,
        outcome: Result<crate::lsp::edit::Plan, String>,
    },
    /// A file-mutation worker finished its baseline, write and diagnostics.
    MutationFinished {
        key: u64,
        outcome: MutationOutcome,
    },
    /// A search or find worker finished walking the tree.
    ReadFinished {
        key: u64,
        outcome: Result<crate::tools::ToolOutput, String>,
    },
    /// A worker finished the pre-approval submission validation and checks.
    SubmissionPrecheckFinished {
        key: u64,
        outcome: submission::PrecheckOutcome,
    },
    /// A worker finished the approved submission's HEAD check and push.
    SubmissionPushFinished {
        key: u64,
        outcome: submission::PushOutcome,
    },
    Closed,
}

/// A background command and the workspace snapshot taken when it started, so
/// the files it changed can be reported when it ends like any other command.
pub(super) struct Job {
    pub job: shell::Background,
    pub before: watch::Snapshot,
    /// True once its changes have been reported in a `shell_output` or `shell_stop` answer.
    pub reported: bool,
}

/// How a foreground command left the worker thread. The workspace snapshots
/// travel with it so the event loop does not scan the tree itself.
pub enum CommandEnd {
    Ran {
        output: String,
        before: watch::Snapshot,
        after: watch::Snapshot,
        /// The shell session that ran it ended (cancel, timeout or the
        /// interpreter dying): the core forgets it and starts fresh next time.
        session_dead: bool,
        /// The wait gave up but the session's terminal interrupted the
        /// foreground command: the command did not finish, yet the session
        /// is still alive.
        interrupted: bool,
    },
    StartFailed(String),
    CancelledBeforeStart,
}

/// What a file-mutation worker did. Snapshots and audit are still written by
/// the event loop; the worker only reports the exact texts and diagnostics it
/// saw around its own write.
pub enum MutationOutcome {
    Completed {
        output: crate::tools::ToolOutput,
        before: Option<(bool, Option<String>)>,
        after: Option<String>,
        diagnostics: Option<(String, Value)>,
        events: Vec<crate::lsp::Event>,
    },
    Failed {
        message: String,
        cancelled_before_mutation: bool,
        events: Vec<crate::lsp::Event>,
    },
}

/// Marks a result whose answer is sent later, when its command ends.
const DEFERRED: &str = "$deferred";

/// How long outside content keeps high-risk calls on the ask track (FR-SE-03):
/// the turn it entered plus the next two user-message boundaries.
const UNTRUSTED_TURNS: u64 = 3;

/// Waited-for commands run one at a time, in the order asked, each on its own
/// thread; meanwhile reading, searching, sessions and approvals are answered.
struct Commands {
    events: std::sync::mpsc::Sender<Event>,
    /// The request being handled, whose answer a command would send later.
    request: Option<Value>,
    /// The person changed the command before allowing it; said so in its result.
    edited: bool,
    next: u64,
    queue: std::collections::VecDeque<QueuedCommand>,
    running: Option<QueuedCommand>,
    /// `shell_output` calls waiting for background jobs without blocking the loop.
    job_waits: HashMap<u64, JobWait>,
    /// File-changing tool calls serialized on their own worker.
    mutation_queue: std::collections::VecDeque<QueuedMutation>,
    mutation_running: Option<QueuedMutation>,
    /// Language-server tool calls waiting for a worker thread.
    lsp_requests: HashMap<u64, LspRequest>,
    /// Worker threads still finishing an LSP call, including cancelled ones.
    lsp_workers: usize,
    /// Searches and finds running on worker threads so they can be cancelled
    /// while walking a large tree.
    read_requests: HashMap<u64, ReadRequest>,
    read_workers: usize,
    /// Submission checking or pushing waiting for a worker thread.
    submission_requests: HashMap<u64, SubmissionRequest>,
    /// Worker threads still finishing a submission stage, including cancelled ones.
    submission_workers: usize,
    /// Answers to send that do not belong to the request being handled.
    outbox: Vec<String>,
}

struct LspRequest {
    request: Value,
    name: String,
    target: String,
    decision: String,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

struct ReadRequest {
    request: Value,
    name: String,
    target: String,
    decision: String,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

struct SubmissionRequest {
    request: Value,
    target: String,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

struct JobWait {
    request: Value,
    job: u64,
    deadline: std::time::Instant,
}

struct QueuedCommand {
    key: u64,
    request: Value,
    name: String,
    command: String,
    shell: crate::shell::ShellKind,
    timeout: std::time::Duration,
    decision: String,
    edited: bool,
    /// Runs inside the persistent shell session rather than a fresh process.
    exec: bool,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

struct QueuedMutation {
    key: u64,
    request: Value,
    name: String,
    target: String,
    decision: String,
    call: Option<Call>,
    relative: String,
    editing: bool,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// Cancellation already sent this request's answer; completion still audits.
    answered: bool,
}

impl Server {
    pub fn new(
        workspace: Workspace,
        audit: Audit,
        snapshots: Snapshots,
        policy_key: Option<[u8; 32]>,
    ) -> Self {
        let repository = crate::submit::workspace_repository(workspace.root());
        let roots = workspace.roots().cloned().collect();
        let locks_dir = audit.dir().map(|dir| dir.join("filelocks"));
        Self {
            repository,
            workspace,
            audit,
            snapshots,
            pending: HashMap::new(),
            failed_edits: HashMap::new(),
            allowed: None,
            policy: Bundle::built_in(),
            policy_key,
            net: None,
            extra_hosts: Vec::new(),
            live_hosts: Vec::new(),
            browser_open: crate::bundle::BrowserOpen::default(),
            remote: None,
            deferred_submission: false,
            submit_context: (String::new(), String::new()),
            turn: 0,
            untrusted: None,
            sessions_dir: None,
            store: None,
            locks_dir,
            jobs: std::collections::BTreeMap::new(),
            next_job: 1,
            submissions: HashMap::new(),
            ask_writes: false,
            local_rules: Vec::new(),
            local_protected: Vec::new(),
            rules: RuleSet::default(),
            lsp: {
                let mut lsp = crate::lsp::Manager::default();
                lsp.set_roots(roots);
                lsp
            },
            mcp: HashMap::new(),
            next_mcp: 1,
            lsp_starts: HashMap::new(),
            pending_edits: HashMap::new(),
            commands: None,
            session: None,
        }
    }

    /// Waited-for commands run on their own threads from now on; each one's
    /// end comes back through `events` as `Event::Finished`, for `handle_event`.
    pub fn answer_while_commands_run(&mut self, events: std::sync::mpsc::Sender<Event>) {
        self.commands = Some(Commands {
            events,
            request: None,
            edited: false,
            next: 1,
            queue: std::collections::VecDeque::new(),
            running: None,
            mutation_queue: std::collections::VecDeque::new(),
            mutation_running: None,
            job_waits: HashMap::new(),
            lsp_requests: HashMap::new(),
            lsp_workers: 0,
            read_requests: HashMap::new(),
            read_workers: 0,
            submission_requests: HashMap::new(),
            submission_workers: 0,
            outbox: Vec::new(),
        });
    }

    /// Handles one event and returns the lines to send, in order.
    pub fn handle_event(&mut self, event: Event) -> Vec<String> {
        let mut lines = Vec::new();
        match event {
            Event::Line(line) => {
                if !line.trim().is_empty() {
                    lines.extend(self.respond(&line));
                }
            }
            Event::Finished { key, end } => self.command_finished(key, end),
            Event::McpOutput {
                id,
                generation,
                line,
            } => {
                if let Some(line) = self.mcp_output(&id, generation, &line) {
                    lines.push(line);
                }
            }
            Event::McpEnded {
                id,
                generation,
                error,
            } => {
                if let Some(line) = self.mcp_exit(&id, generation, error.as_deref()) {
                    lines.push(line);
                }
            }
            Event::JobWait { key } => self.job_wait_finished(key),
            Event::LspFinished { key, outcome } => self.lsp_finished(key, outcome),
            Event::LspPlanFinished { key, outcome } => self.lsp_plan_finished(key, outcome),
            Event::ReadFinished { key, outcome } => self.read_finished(key, outcome),
            Event::MutationFinished { key, outcome } => self.mutation_finished(key, outcome),
            Event::SubmissionPrecheckFinished { key, outcome } => {
                self.submission_precheck_finished(key, outcome);
            }
            Event::SubmissionPushFinished { key, outcome } => {
                self.submission_push_finished(key, outcome);
            }
            Event::Closed => self.cancel_all(),
        }
        if let Some(commands) = &mut self.commands {
            lines.append(&mut commands.outbox);
        }
        lines
    }

    /// Whether no command is running or waiting to.
    pub fn idle(&self) -> bool {
        self.commands.as_ref().is_none_or(|commands| {
            commands.running.is_none()
                && commands.queue.is_empty()
                && commands.mutation_running.is_none()
                && commands.mutation_queue.is_empty()
                && commands.lsp_requests.is_empty()
                && commands.lsp_workers == 0
                && commands.read_requests.is_empty()
                && commands.read_workers == 0
                && commands.submission_requests.is_empty()
                && commands.submission_workers == 0
        })
    }

    /// Stops every command, running or waiting: the host has gone.
    pub fn cancel_all(&mut self) {
        let Some(commands) = &mut self.commands else {
            return;
        };
        if let Some(running) = &commands.running {
            running
                .cancel
                .store(true, std::sync::atomic::Ordering::Relaxed);
        }
        // Output waits have no side effect of their own; closing must not sit
        // out their deadlines before stopping the commands themselves.
        commands.job_waits.clear();
        // Tell read-only language-server workers to stop waiting. Their
        // completions are ignored, but `lsp_workers` keeps shutdown waiting
        // briefly until they have dropped the manager and its child processes.
        for request in commands.lsp_requests.values() {
            request
                .cancel
                .store(true, std::sync::atomic::Ordering::Relaxed);
        }
        commands.lsp_requests.clear();
        for request in commands.read_requests.values() {
            request
                .cancel
                .store(true, std::sync::atomic::Ordering::Relaxed);
        }
        commands.read_requests.clear();
        // Submission stages are likewise told to stop waiting; their final
        // events are ignored, but the workers are waited for during shutdown.
        for request in commands.submission_requests.values() {
            request
                .cancel
                .store(true, std::sync::atomic::Ordering::Relaxed);
        }
        commands.submission_requests.clear();
        if let Some(running) = &commands.mutation_running {
            running
                .cancel
                .store(true, std::sync::atomic::Ordering::Relaxed);
        }
        let mutations: Vec<QueuedMutation> = commands.mutation_queue.drain(..).collect();
        let queued: Vec<QueuedCommand> = commands.queue.drain(..).collect();
        for mutation in mutations {
            self.never_ran_mutation(mutation);
        }
        for command in queued {
            self.never_ran(command);
        }
    }

    /// Says where conversations are kept. Nothing is read or written until the key arrives.
    pub fn with_sessions(mut self, dir: Option<std::path::PathBuf>) -> Self {
        self.sessions_dir = dir;
        self
    }

    /// Adds destinations for use while no organization policy is in force.
    pub fn with_extra_hosts(mut self, hosts: Vec<String>) -> Self {
        self.extra_hosts = hosts
            .into_iter()
            .filter(|host| crate::netproxy::valid_pattern(host))
            .collect();
        self
    }

    /// One file for the host's indexes, read through the same boundary as searching.
    /// A caller that already knows the file's size and modification time gets a
    /// small `unchanged` answer instead of the text again.
    fn index_read(&self, params: &Value) -> Result<Value, CoreError> {
        let raw = params
            .get("path")
            .and_then(Value::as_str)
            .filter(|path| !path.trim().is_empty())
            .ok_or_else(|| CoreError::InvalidArgs("index.read needs a path".into()))?;
        let max_bytes = params
            .get("maxBytes")
            .and_then(Value::as_u64)
            .unwrap_or(1024 * 1024)
            .min(2 * 1024 * 1024);
        let path = self
            .workspace
            .resolve(raw)
            .map_err(|error| CoreError::InvalidArgs(error.to_string()))?;
        let relative = self.workspace.relative(&path);
        if crate::rules::hidden(self.workspace.root(), &relative) {
            return Err(CoreError::NotFound("the file is not indexable".into()));
        }
        let metadata = std::fs::metadata(&path)
            .map_err(|error| CoreError::NotFound(format!("cannot read the file: {error}")))?;
        if !metadata.is_file() {
            return Err(CoreError::NotFound("the path is not a file".into()));
        }
        let size = metadata.len();
        let mtime_ms = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0.0, |elapsed| elapsed.as_secs_f64() * 1000.0);
        if size > max_bytes {
            return Err(CoreError::Io(
                "the file is over the index size limit".into(),
            ));
        }
        // Modification times cross JSON, JavaScript numbers and filesystems
        // with different tick sizes. They are a cache token rather than a
        // correctness proof, so the comparison allows ordinary millisecond
        // granularity instead of demanding bit-identical arithmetic.
        let unchanged = params
            .get("size")
            .and_then(Value::as_u64)
            .is_some_and(|known| known == size)
            && params
                .get("mtimeMs")
                .and_then(Value::as_f64)
                .is_some_and(|known| (known - mtime_ms).abs() < 1.0);
        if unchanged {
            return Ok(json!({ "unchanged": true, "size": size, "mtimeMs": mtime_ms }));
        }
        let bytes = std::fs::read(&path)
            .map_err(|error| CoreError::NotFound(format!("cannot read the file: {error}")))?;
        let Some((text, _)) = crate::text::decode(&bytes) else {
            return Err(CoreError::Io(
                "the file is not text in a recognized encoding".into(),
            ));
        };
        if text.contains('\0') {
            return Err(CoreError::Io(
                "the file is binary, not indexable text".into(),
            ));
        }
        Ok(json!({ "size": size, "mtimeMs": mtime_ms, "text": text }))
    }

    /// Takes one request line and returns one response line, waiting for any
    /// command it runs. The request loop uses `handle_event` instead.
    #[cfg(test)]
    pub fn handle_line(&mut self, line: &str) -> String {
        self.respond(line).unwrap_or_default()
    }

    /// Takes one request line and returns its response line, or `None` when
    /// the answer is sent later because a command is still running.
    fn respond(&mut self, line: &str) -> Option<String> {
        let request: Value = match serde_json::from_str(line) {
            Ok(request) => request,
            Err(error) => {
                return Some(protocol_failure(
                    &Value::Null,
                    -32700,
                    &format!("parse error: {error}"),
                ));
            }
        };
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        if let Some(commands) = &mut self.commands {
            commands.request = Some(id.clone());
            commands.edited = false;
        }
        let response = self.dispatch(&request, &id);
        if let Some(commands) = &mut self.commands {
            commands.request = None;
        }
        response
    }

    fn memory_veto(&mut self, params: &Value) -> Result<Value, CoreError> {
        let fields = params
            .as_object()
            .ok_or_else(|| CoreError::InvalidArgs("expected a memory veto".into()))?;
        let rule = match fields.get("rule") {
            None if fields.is_empty() => "",
            Some(Value::String(rule)) if fields.len() == 1 && !rule.is_empty() => rule,
            _ => return Err(CoreError::InvalidArgs("invalid memory veto".into())),
        };
        if !rule.is_empty()
            && (rule.len() > 48
                || !rule.as_bytes()[0].is_ascii_lowercase()
                || !rule.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_')
                }))
        {
            return Err(CoreError::InvalidArgs("invalid memory rule id".into()));
        }
        self.audit.record(
            "memory_guard",
            rule,
            "denied",
            if rule.is_empty() {
                "rules unavailable"
            } else {
                "matching rule"
            },
        );
        Ok(json!({}))
    }

    fn dispatch(&mut self, request: &Value, id: &Value) -> Option<String> {
        let params = request.get("params").cloned().unwrap_or(Value::Null);
        let result: Result<Value, CoreError> = match request.get("method").and_then(Value::as_str) {
            Some("tools.list") => Ok(json!({ "tools": self.offered() })),
            Some("jobs.list") => {
                let jobs: Vec<Value> = self
                    .jobs
                    .iter_mut()
                    .map(|(id, entry)| json!({ "id": id, "command": entry.job.command, "running": entry.job.exit().is_none(), "seconds": entry.job.since.elapsed().as_secs() }))
                    .collect();
                Ok(json!({ "jobs": jobs }))
            }
            Some("jobs.output") => {
                let id = params.get("id").and_then(Value::as_u64).unwrap_or(0);
                Ok(match self.jobs.get_mut(&id) {
                    Some(entry) => {
                        let exit = entry.job.exit().map(str::to_owned);
                        let mut shown = json!({
                            "command": entry.job.command,
                            "running": exit.is_none(),
                            "output": entry.job.peek_output(64 * 1024),
                        });
                        if let Some(how) = exit {
                            shown["exit"] = json!(how);
                        }
                        shown
                    }
                    None => json!({ "missing": true }),
                })
            }
            Some("jobs.stop") => {
                let id = params.get("id").and_then(Value::as_u64).unwrap_or(0);
                if let Some(mut entry) = self.jobs.remove(&id) {
                    entry.job.stop();
                    self.finish_job_changes(id, &mut entry);
                    self.audit.record(
                        "shell_stop",
                        &entry.job.command,
                        "allowed",
                        &format!("job {id} stopped by the user"),
                    );
                }
                Ok(json!({}))
            }
            Some("tools.host") => {
                // The host asks which of its own tools it may offer right now. With `record`,
                // it is about to refuse a call, and the refusal goes on the record.
                let record = params
                    .get("record")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let mut allowed = Vec::new();
                for name in params
                    .get("names")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    match self.host_forbids(name) {
                        None => allowed.push(name),
                        Some(reason) if record => self.audit.record(name, "", "denied", reason),
                        Some(_) => {}
                    }
                }
                Ok(json!({ "allowed": allowed }))
            }
            Some("mode.set") => self.set_mode(&params),
            Some("rules.set") => self.set_rules(&params),
            Some("rules.get") => Ok(self.rules.describe()),
            Some("rules.explain") => self.explain(&params),
            Some("protected.preview") => {
                // Which files a protected path would cover, before it is saved.
                Protected::parse(
                    &json!({
                        "pattern": params.get("pattern").cloned().unwrap_or(Value::Null),
                        "mode": "hidden",
                    }),
                    Layer::User,
                )
                .map(|entry| {
                    let (files, total) = crate::search::matching(
                        self.workspace.root(),
                        |path| entry.covers(path),
                        200,
                    );
                    json!({ "files": files, "total": total })
                })
                .map_err(CoreError::InvalidRules)
            }
            Some("index.files") => {
                // The files the host's code index may read: exactly what searching could reach.
                let limit = params
                    .get("limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(50_000)
                    .min(200_000) as usize;
                crate::search::readable(&self.workspace, limit)
                    .map(|(files, truncated)| json!({ "files": files, "truncated": truncated }))
                    .map_err(CoreError::Io)
            }
            Some("index.read") => self.index_read(&params),
            Some("paths.reads") => {
                // Whether `file_read` would allow each named workspace path, for host
                // tools that hand a file's bytes to something outside the project
                // (`browser_upload`): only an unqualified allow reads as uploadable.
                let mut answers = serde_json::Map::new();
                let empty = Vec::new();
                let paths = params
                    .get("paths")
                    .and_then(Value::as_array)
                    .unwrap_or(&empty);
                for path in paths.iter().take(16) {
                    let Some(path) = path.as_str() else { continue };
                    let verdict =
                        match Call::parse(&self.workspace, "file_read", &json!({ "path": path })) {
                            Err(message) => (false, message),
                            Ok(call) => {
                                let subjects = Self::subjects("file_read", &call);
                                match self.judge("file_read", &call.action(), &subjects) {
                                    (crate::policy::Decision::Allow, _, _) => (true, String::new()),
                                    (crate::policy::Decision::Deny(reason), configured, _) => {
                                        (false, configured.unwrap_or_else(|| reason.to_owned()))
                                    }
                                    (crate::policy::Decision::Ask(reason), configured, _) => {
                                        (false, configured.unwrap_or_else(|| reason.to_owned()))
                                    }
                                }
                            }
                        };
                    answers.insert(
                        path.to_owned(),
                        if verdict.0 {
                            json!({ "ok": true })
                        } else {
                            json!({ "ok": false, "reason": verdict.1 })
                        },
                    );
                }
                Ok(json!({ "paths": answers }))
            }
            Some("mode.ask_writes") => {
                self.ask_writes = params
                    .get("ask")
                    .and_then(Value::as_bool)
                    .unwrap_or_default();
                Ok(json!({}))
            }
            Some("policy.get") => {
                let mut summary = self.policy.describe();
                // What actually applies here, including this machine's own additions and how firmly it holds.
                summary["network"]["allow"] = json!(self.network_rules().allow);
                summary["network"]["state"] = json!(self.network_state());
                summary["repository"] = json!(self.repository.clone().unwrap_or_default());
                if self.policy_expired() || self.managed_without_bundle() {
                    summary["degraded"] = json!(true);
                }
                Ok(summary)
            }
            Some(method) if method.starts_with("sessions.") => self.sessions(method, &params),
            Some("submission.defer") => {
                // Runner hardening is one-way: the post-agent control plane may
                // submit this workspace later, but this agent never may.
                self.deferred_submission = true;
                self.remote = None;
                self.audit.record(
                    "runner-submit",
                    self.repository.as_deref().unwrap_or(""),
                    "deferred",
                    "submission is deferred until after the agent exits",
                );
                Ok(json!({ "deferred": true }))
            }
            Some("submit.context") => {
                // The host says what a submission may say about itself: the
                // conversation and the model behind the work. Values travel in
                // the commit trailer and the merge-request footer.
                let clean = |key: &str| {
                    params
                        .get(key)
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .chars()
                        .filter(|ch| {
                            ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | ':')
                        })
                        .take(80)
                        .collect::<String>()
                };
                self.submit_context = (clean("session"), clean("model"));
                Ok(json!({}))
            }
            Some("content.untrusted") => {
                // The host marks that outside content just entered the
                // conversation (FR-SE-03): for the tainted turn and the next
                // two, high-risk calls drop to an ask the person answers.
                let source: String = params
                    .get("source")
                    .and_then(Value::as_str)
                    .unwrap_or("external")
                    .chars()
                    .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
                    .take(40)
                    .collect();
                let source = if source.is_empty() {
                    "external".to_owned()
                } else {
                    source
                };
                self.untrusted = Some((UNTRUSTED_TURNS, source.clone()));
                self.audit.record(
                    "content",
                    &source,
                    "noted",
                    "external content entered the conversation",
                );
                Ok(json!({}))
            }
            Some("git.configure") => {
                // The host says whether credentials can be had, and for which host.
                // Deferred runner cores never hand that route back to the agent.
                self.remote = match (
                    params.get("enabled").and_then(Value::as_bool),
                    params.get("host").and_then(Value::as_str),
                ) {
                    (Some(true), Some(host)) if !host.is_empty() && !self.deferred_submission => {
                        Some(Remote {
                            host: host.to_owned(),
                            base_url: params
                                .get("baseUrl")
                                .and_then(Value::as_str)
                                .map_or_else(|| format!("https://{host}/"), str::to_owned),
                        })
                    }
                    _ => None,
                };
                Ok(json!({ "enabled": self.remote.is_some() }))
            }
            Some("tools.resume") => self.push(&params),
            Some("network.check") => {
                // For requests the host makes on the agent's behalf: the same list commands are held to.
                let host = params
                    .get("host")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let target = params.get("url").and_then(Value::as_str).unwrap_or(host);
                // The port the request really targets decides, not an assumed
                // 443: a rule pinned to one port must not match another, and a
                // portless rule covers only the web ports, whatever the URL says.
                // Browser pages ask with the class of hands on the page: what
                // the policy in force says about that class decides whether the
                // rules apply to this request at all.
                let open = match params.get("browser").and_then(Value::as_str) {
                    Some("human") => self.browser_network_open(true),
                    Some("agent") => self.browser_network_open(false),
                    _ => false,
                };
                let allowed = open
                    || self
                        .network_rules()
                        .permits(host, url_port(target).unwrap_or(443));
                if !allowed {
                    self.audit
                        .record("web_fetch", target, "denied", "not an allowed destination");
                }
                Ok(json!({ "allowed": allowed }))
            }
            Some("network.browser") => {
                // The person's own choice of whether browser pages face the
                // network rules, pushed by the host when it starts and whenever
                // the settings change. Where a signed bundle pins a dimension
                // either way the choice is stored but never consulted, so a
                // local setting can never widen what the organization decided.
                self.browser_open = crate::bundle::BrowserOpen {
                    agent: params
                        .get("agentOpen")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    human: params
                        .get("humanOpen")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                };
                Ok(json!({ "stored": true }))
            }
            Some("network.allow") => {
                // The person widens their own allowlist at runtime (unsigned
                // policy only — network_rules() already ignores extra_hosts
                // once a signed bundle is in force). Host-driven only: there
                // is no path from a tool call to here.
                // Everything validates before anything applies: a bad line
                // must not leave a prefix of its batch in force.
                let mut patterns: Vec<String> = params
                    .get("hosts")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|entry| entry.trim().to_ascii_lowercase())
                    .filter(|entry| !entry.is_empty())
                    .collect();
                match patterns
                    .iter()
                    .find(|entry| !crate::netproxy::valid_pattern(entry))
                {
                    Some(bad) => Err(CoreError::InvalidArgs(format!(
                        "not a network destination pattern: {bad}"
                    ))),
                    None => {
                        // Order-preserving dedup: `dedup` alone only merges neighbours.
                        let mut seen: Vec<String> = Vec::new();
                        patterns.retain(|host| {
                            let fresh = !seen.contains(host);
                            seen.push(host.clone());
                            fresh
                        });
                        // The list replaces the personal layer wholesale: a line the
                        // person removed stops matching here, while the launch-time
                        // entries live on in `extra_hosts` untouched.
                        for host in self.live_hosts.clone() {
                            if !patterns.contains(&host) {
                                self.audit.record(
                                    "network_rule",
                                    &host,
                                    "denied",
                                    "removed from the personal allowlist",
                                );
                            }
                        }
                        for host in &patterns {
                            if !self.live_hosts.contains(host) {
                                self.audit.record(
                                    "network_rule",
                                    host,
                                    "allowed",
                                    "added to the personal allowlist",
                                );
                            }
                        }
                        self.live_hosts = patterns;
                        self.refresh_network_proxies();
                        Ok(json!({ "hosts": self.live_hosts }))
                    }
                }
            }
            Some("memory.veto") => self.memory_veto(&params),
            Some("network.record") => {
                let text = |key: &str| params.get(key).and_then(Value::as_str).unwrap_or_default();
                self.audit
                    .record("web_fetch", text("url"), "allowed", text("detail"));
                Ok(json!({}))
            }
            Some("network.proxy") => {
                // The host points a browser at this machine's allowlist proxy so
                // a page's subresources face the same rules as commands. `null`
                // when destinations are open and no proxy is needed. Attempts
                // since the last drain are the browser's traffic (commands
                // drain their own): record them before they accrete, labelled
                // for what they are. Where the policy in force opens
                // agent-driven pages, a browser asking for them gets no proxy.
                if params.get("browser").and_then(Value::as_str) == Some("agent")
                    && self.browser_network_open(false)
                {
                    Ok(json!({ "proxy": null }))
                } else {
                    match self.proxy_for_commands() {
                        Ok(proxy) => {
                            for attempt in self.net.as_ref().map(Proxy::drain).unwrap_or_default() {
                                self.audit.record(
                                    "network_rule",
                                    &attempt.target,
                                    if attempt.allowed { "allowed" } else { "denied" },
                                    "browser traffic through the allowlist proxy",
                                );
                            }
                            Ok(json!({ "proxy": proxy.map(|addr| addr.to_string()) }))
                        }
                        Err(error) => Err(error),
                    }
                }
            }
            Some("mcp.start") => self.mcp_start(&params),
            Some("mcp.write") => self.mcp_write(&params),
            Some("mcp.stop") => self.mcp_stop(&params),
            Some("mcp.record") => {
                // Calls to external tools happen outside the core; the host reports them so they are on the record.
                let text = |key: &str| params.get(key).and_then(Value::as_str).unwrap_or_default();
                if text("tool").starts_with("mcp__") {
                    self.audit.record(
                        text("tool"),
                        text("target"),
                        text("decision"),
                        text("detail"),
                    );
                    Ok(json!({}))
                } else {
                    Err(CoreError::InvalidArgs(
                        "only external tool calls are recorded this way".into(),
                    ))
                }
            }
            Some("extension.record") => {
                // Installing, enabling, disabling, updating and removing extensions happen in the host;
                // it reports them so they are on the same record as everything else.
                let text = |key: &str| params.get(key).and_then(Value::as_str).unwrap_or_default();
                let decision = text("decision");
                let context_event = text("target").starts_with("kaelvik.horon-context@")
                    && matches!(
                        (decision, text("detail")),
                        (
                            "diagnosed",
                            "horon-context:PreToolUse" | "horon-context:Stop"
                        ) | (
                            "referenced" | "discarded",
                            "horon-context:SessionStart"
                                | "horon-context:UserPromptSubmit"
                                | "horon-context:PostToolUse"
                                | "horon-context:PostToolUseFailure"
                                | "horon-context:PreToolUse"
                                | "horon-context:ConceptRead",
                        ) | (
                            "syncAuthorized"
                                | "syncUpdated"
                                | "syncStopped"
                                | "syncDenied"
                                | "syncRefused",
                            "horon-context:Context" | "horon-context:Rules",
                        )
                    );
                let runtime_event = matches!(
                    (params["target"].as_str(), params["decision"].as_str(), params["detail"].as_str()),
                    (Some(target), Some(action), Some(detail)) if runtime_extension_event(target, action, detail)
                );
                if [
                    "installed",
                    "updated",
                    "enabled",
                    "disabled",
                    "uninstalled",
                    "rejected",
                ]
                .contains(&decision)
                    || context_event
                    || runtime_event
                {
                    if runtime_event {
                        // The exact package id/version was already bounded and validated above.
                        self.audit
                            .record("extension", text("target"), decision, text("detail"));
                    } else {
                        let target: String = text("target").chars().take(200).collect();
                        let detail: String = text("detail").chars().take(400).collect();
                        self.audit.record("extension", &target, decision, &detail);
                    }
                    Ok(json!({}))
                } else {
                    Err(CoreError::InvalidArgs("not an extension action".into()))
                }
            }
            Some("agent.set") => {
                // The subagent this core works for: every later record names it.
                self.audit
                    .set_agent(params.get("agent").and_then(Value::as_str).unwrap_or(""));
                Ok(json!({}))
            }
            Some("subagent.record") => {
                // Starting, merging and discarding writable subagents happen in the host;
                // it reports them so they are on the same record as the subagents' own calls.
                let text = |key: &str| params.get(key).and_then(Value::as_str).unwrap_or_default();
                let decision = text("decision");
                if [
                    "started",
                    "finished",
                    "merged",
                    "conflict",
                    "refused",
                    "partial",
                    "discarded",
                ]
                .contains(&decision)
                {
                    let target: String = text("target").chars().take(64).collect();
                    let detail: String = text("detail").chars().take(400).collect();
                    self.audit.record("subagent", &target, decision, &detail);
                    Ok(json!({}))
                } else {
                    Err(CoreError::InvalidArgs("not a subagent action".into()))
                }
            }
            Some("verify.record") => {
                // The automatic verification runs its checks through `tools.invoke` like any
                // command; the host adds one record per check saying how it ended.
                let text = |key: &str| params.get(key).and_then(Value::as_str).unwrap_or_default();
                let decision = text("decision");
                if ["passed", "failed", "timeout", "blocked"].contains(&decision) {
                    let target: String = text("target").chars().take(400).collect();
                    let detail: String = text("detail").chars().take(400).collect();
                    self.audit.record("verify", &target, decision, &detail);
                    Ok(json!({}))
                } else {
                    Err(CoreError::InvalidArgs("not a verification outcome".into()))
                }
            }
            Some("session.record") => {
                // Exporting a conversation happens in the host (it picks the file and
                // writes it); it reports the export so the record shows content left.
                let text = |key: &str| params.get(key).and_then(Value::as_str).unwrap_or_default();
                let decision = text("decision");
                if decision == "exported" {
                    let target: String = text("target").chars().take(200).collect();
                    let detail: String = text("detail").chars().take(400).collect();
                    self.audit.record("session", &target, decision, &detail);
                    Ok(json!({}))
                } else {
                    Err(CoreError::InvalidArgs("not a session action".into()))
                }
            }
            Some("actor.set") => {
                // Who is signed in on the desktop. The core cannot verify it; it is recorded as reported.
                self.audit
                    .set_actor(params.get("actor").and_then(Value::as_str).unwrap_or(""));
                Ok(json!({}))
            }
            Some("policy.load") => self.load_policy(&params),
            Some("approval.record") => {
                let title = params
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("approval");
                let text = params.get("text").and_then(Value::as_str).unwrap_or("");
                let id = new_ticket();
                let by = params
                    .get("by")
                    .and_then(Value::as_str)
                    .unwrap_or("local user");
                let stored = self.snapshots.store_approval(
                    &id,
                    &format!("{title} (approved by {by})"),
                    text,
                );
                // `by` is who approved, as the desktop reports it; the core cannot check this itself.
                let detail = format!(
                    "by {by}, record {id}, {} bytes, stored: {stored}",
                    text.len()
                );
                self.audit.record("approval", title, "approved", &detail);
                Ok(json!({ "id": id, "stored": stored }))
            }
            Some("tools.invoke") => self.invoke(&params),
            Some("lsp.configure") => {
                let result = self.lsp.configure(&params).map_err(CoreError::InvalidArgs);
                self.record_lsp_events();
                result
            }
            Some("lsp.status") => {
                self.record_lsp_events();
                Ok(self.lsp.status(self.workspace.root()))
            }
            Some("tools.cancel") => self.cancel(&params),
            Some("tools.approve") => self.settle(&params, true),
            Some("tools.reject") => self.settle(&params, false),
            Some("review.rollback") => self.rollback(&params),
            Some(other) => {
                return Some(protocol_failure(
                    id,
                    -32601,
                    &format!("unknown method \"{other}\""),
                ));
            }
            None => return Some(protocol_failure(id, -32600, "request has no method")),
        };
        Some(match result {
            Ok(result) if result.get(DEFERRED).is_some() => return None,
            Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string(),
            Err(error) => failure(id, error),
        })
    }

    /// What the agent reads when a rule refuses (FR-AC-11): the reason, and —
    /// while a signed bundle names them — who may approve the exception.
    pub(super) fn denial_text(&self, reason: &str) -> String {
        match self.policy.approvers.as_slice() {
            [] => format!("Denied by policy: {reason}."),
            names => format!(
                "Denied by policy: {reason}. You can ask {} to approve it.",
                names.join(" or ")
            ),
        }
    }

    /// The same refusal as a completed, error-flagged tool answer.
    pub(super) fn denied(&self, reason: &str) -> Value {
        completed(self.denial_text(reason), true)
    }
}

fn completed(content: String, is_error: bool) -> Value {
    json!({ "status": "completed", "content": content, "isError": is_error })
}

/// The port a URL really targets: the explicit one, else the scheme's
/// default. `None` when the string is not a URL with a known scheme.
fn url_port(url: &str) -> Option<u16> {
    let (scheme, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let authority = authority.rsplit('@').next()?;
    let explicit = if authority.starts_with('[') {
        authority
            .split_once("]:")
            .and_then(|(_, port)| port.parse().ok())
    } else {
        authority
            .rsplit_once(':')
            .and_then(|(_, port)| port.parse().ok())
    };
    explicit.or(match scheme {
        "http" | "ws" => Some(80),
        "https" | "wss" => Some(443),
        _ => None,
    })
}

fn wire_error(
    id: &Value,
    code: i64,
    message: String,
    core_error: Option<crate::protocol::CoreErrorCode>,
) -> String {
    let response = CoreRpcErrorResponse {
        jsonrpc: JsonRpcVersion::V2_0,
        id: id.clone(),
        error: CoreRpcError {
            code,
            message,
            data: core_error.map(|core_error| CoreRpcErrorData { core_error }),
        },
    };
    serde_json::to_string(&response).unwrap_or_else(|_| {
        json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": "error response serialization failed" } }).to_string()
    })
}

fn failure(id: &Value, error: CoreError) -> String {
    wire_error(id, -32602, error.to_string(), Some(error.code()))
}

fn protocol_failure(id: &Value, code: i32, message: &str) -> String {
    wire_error(id, i64::from(code), message.to_owned(), None)
}

/// Unguessable without a dependency: `RandomState` is seeded from the OS.
fn new_ticket() -> String {
    let word = || RandomState::new().build_hasher().finish();
    format!("{:016x}{:016x}", word(), word())
}

#[cfg(test)]
mod tests;
