use serde_json::{json, Value};

use crate::error::CoreError;
use crate::netproxy::Proxy;
use crate::shell;
use crate::tools::Call;
use crate::watch;

use super::{
    completed, new_ticket, CommandEnd, Event, Job, JobWait, MutationOutcome, QueuedCommand,
    QueuedMutation, Server, DEFERRED,
};

const MAX_FAILED_EDITS: u32 = 3;

impl Server {
    /// `tools.cancel {id}`: the host no longer wants the answer to request
    /// `id` (the person pressed stop, or steered the agent elsewhere). A
    /// command it is running is stopped together with everything it started;
    /// its answer then says it was cancelled.
    pub(super) fn cancel(&mut self, params: &Value) -> Result<Value, CoreError> {
        let id = params
            .get("id")
            .cloned()
            .ok_or_else(|| CoreError::InvalidArgs("missing id".into()))?;
        let Some(commands) = &mut self.commands else {
            return Ok(json!({ "cancelled": "none" }));
        };
        if let Some(running) = &commands.running {
            if running.request == id {
                running
                    .cancel
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                return Ok(json!({ "cancelled": "running" }));
            }
        }
        if let Some(index) = commands
            .queue
            .iter()
            .position(|queued| queued.request == id)
        {
            if let Some(command) = commands.queue.remove(index) {
                self.never_ran(command);
            }
            return Ok(json!({ "cancelled": "queued" }));
        }
        if let Some(running) = &mut commands.mutation_running {
            if running.request == id {
                running
                    .cancel
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                running.answered = true;
                let request = running.request.clone();
                self.send_later(
                    &request,
                    completed(
                        "cancelled: the person stopped this file change; if its write had already begun, the change may have been applied".to_owned(),
                        true,
                    ),
                );
                return Ok(json!({ "cancelled": "mutation" }));
            }
        }
        if let Some(index) = commands
            .mutation_queue
            .iter()
            .position(|queued| queued.request == id)
        {
            if let Some(mutation) = commands.mutation_queue.remove(index) {
                self.never_ran_mutation(mutation);
            }
            return Ok(json!({ "cancelled": "mutation" }));
        }
        let waiting = commands
            .job_waits
            .iter()
            .find_map(|(key, wait)| (wait.request == id).then_some(*key));
        if let Some(key) = waiting {
            if let Some(wait) = commands.job_waits.remove(&key) {
                self.send_later(
                    &wait.request,
                    completed(
                        "cancelled: the person stopped waiting for this background command; the command itself was not stopped".to_owned(),
                        true,
                    ),
                );
            }
            return Ok(json!({ "cancelled": "waiting" }));
        }
        let submission = commands
            .submission_requests
            .iter()
            .find_map(|(key, request)| (request.request == id).then_some(*key));
        if let Some(key) = submission {
            if let Some(request) = commands.submission_requests.remove(&key) {
                request
                    .cancel
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                self.audit.record(
                    "git_submit",
                    &request.target,
                    "cancelled",
                    "the person stopped waiting for the submission",
                );
                self.send_later(
                    &request.request,
                    completed(
                        "cancelled: the person stopped waiting for this submission; any running check or push is being stopped".to_owned(),
                        true,
                    ),
                );
            }
            return Ok(json!({ "cancelled": "submission" }));
        }
        let read = commands
            .read_requests
            .iter()
            .find_map(|(key, request)| (request.request == id).then_some(*key));
        if let Some(key) = read {
            if let Some(request) = commands.read_requests.remove(&key) {
                request
                    .cancel
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                self.audit.record(
                    &request.name,
                    &request.target,
                    "cancelled",
                    "the person stopped this search",
                );
                self.send_later(
                    &request.request,
                    completed(
                        "cancelled: the person stopped this search; any files not yet walked were skipped".to_owned(),
                        true,
                    ),
                );
            }
            return Ok(json!({ "cancelled": "read" }));
        }
        let lsp = commands
            .lsp_requests
            .iter()
            .find_map(|(key, request)| (request.request == id).then_some(*key));
        if let Some(key) = lsp {
            if let Some(request) = commands.lsp_requests.remove(&key) {
                request
                    .cancel
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                self.audit.record(
                    &request.name,
                    &request.target,
                    "cancelled",
                    "the person stopped waiting for the language-server answer",
                );
                self.send_later(
                    &request.request,
                    completed(
                        "cancelled: the person stopped waiting for this language-server answer; the language server may finish its read-only work in the background".to_owned(),
                        true,
                    ),
                );
            }
            return Ok(json!({ "cancelled": "lsp" }));
        }
        Ok(json!({ "cancelled": "none" }))
    }

    /// Tree walks (file_search, file_find) run on their own thread so the
    /// request loop stays free to answer tools.cancel and other requests.
    /// `None` falls back to running inline when commands are answered in line.
    fn defer_read(&mut self, name: &str, call: Call, decision: &str) -> Value {
        const MAX_READ_WORKERS: usize = 4;
        if self
            .commands
            .as_ref()
            .is_some_and(|commands| commands.read_workers >= MAX_READ_WORKERS)
        {
            let message = format!(
                "{MAX_READ_WORKERS} searches are already running; wait for one to finish or cancel it first"
            );
            self.audit.record(name, call.target(), decision, &message);
            return completed(message, true);
        }
        let Some(commands) = self.commands.as_mut() else {
            return self.execute(name, &call, decision);
        };
        let Some(request) = commands.request.clone() else {
            return self.execute(name, &call, decision);
        };
        let key = commands.next;
        commands.next += 1;
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        commands.read_requests.insert(
            key,
            super::ReadRequest {
                request,
                name: name.to_owned(),
                target: call.target().to_owned(),
                decision: decision.to_owned(),
                cancel: cancel.clone(),
            },
        );
        commands.read_workers += 1;
        let events = commands.events.clone();
        let workspace = self.workspace.clone();
        let locks_dir = self.locks_dir.clone();
        std::thread::spawn(move || {
            let outcome = call.execute(
                &workspace,
                None,
                locks_dir.as_deref(),
                Some(cancel.as_ref()),
            );
            let _ = events.send(Event::ReadFinished { key, outcome });
        });
        json!({ DEFERRED: key })
    }

    /// A search or find worker finished. A cancelled request was already
    /// answered by cancel(); its late outcome is dropped.
    pub(super) fn read_finished(
        &mut self,
        key: u64,
        outcome: Result<crate::tools::ToolOutput, String>,
    ) {
        let Some(pending) = self.commands.as_mut().map(|commands| {
            commands.read_workers = commands.read_workers.saturating_sub(1);
            commands.read_requests.remove(&key)
        }) else {
            return;
        };
        let Some(pending) = pending else {
            return;
        };
        let result = match outcome {
            Ok(output) => {
                self.audit
                    .record(&pending.name, &pending.target, &pending.decision, "ok");
                let mut result = completed(output.content, false);
                if !output.images.is_empty() {
                    result["images"] = output
                        .images
                        .iter()
                        .map(|image| json!({ "mediaType": image.media_type, "data": image.data }))
                        .collect();
                }
                result
            }
            Err(message) => {
                self.audit
                    .record(&pending.name, &pending.target, &pending.decision, &message);
                completed(message, true)
            }
        };
        self.send_later(&pending.request, result);
    }

    pub(super) fn never_ran(&mut self, command: QueuedCommand) {
        self.audit.record(
            &command.name,
            &command.command,
            "cancelled",
            "stopped before it started",
        );
        let result = completed(
            "cancelled: the person stopped this before the command started; it did not run"
                .to_owned(),
            true,
        );
        self.send_later(&command.request, result);
    }

    pub(super) fn never_ran_mutation(&mut self, mutation: QueuedMutation) {
        self.audit.record(
            &mutation.name,
            &mutation.target,
            "cancelled",
            "stopped before the file change started",
        );
        self.send_later(
            &mutation.request,
            completed(
                "cancelled: the person stopped this before the file change started; the file did not change".to_owned(),
                true,
            ),
        );
    }

    pub(super) fn send_later(&mut self, request: &Value, result: Value) {
        if let Some(commands) = &mut self.commands {
            commands
                .outbox
                .push(json!({ "jsonrpc": "2.0", "id": request, "result": result }).to_string());
        }
    }

    /// Queues a waited-for command to run on its own thread; its answer is
    /// sent when it ends. `None` when commands are waited for in line.
    fn defer_command(
        &mut self,
        name: &str,
        command: &str,
        kind: shell::ShellKind,
        timeout: std::time::Duration,
        decision: &str,
        exec: bool,
    ) -> Option<Value> {
        let commands = self.commands.as_mut()?;
        let request = commands.request.clone()?;
        let key = commands.next;
        commands.next += 1;
        let edited = std::mem::take(&mut commands.edited);
        commands.queue.push_back(QueuedCommand {
            key,
            request,
            name: name.to_owned(),
            command: command.to_owned(),
            shell: kind,
            timeout,
            decision: decision.to_owned(),
            edited,
            exec,
            cancel: std::sync::Arc::default(),
        });
        self.start_next_command();
        Some(json!({ DEFERRED: key }))
    }

    fn start_next_command(&mut self) {
        loop {
            let Some(commands) = &mut self.commands else {
                return;
            };
            if commands.running.is_some() {
                return;
            }
            let Some(next) = commands.queue.pop_front() else {
                return;
            };
            let events = commands.events.clone();
            // Anything the proxy saw up to now belongs to pages and MCP
            // servers, not to the command about to start.
            self.drain_outside_traffic();
            let proxy = match self.proxy_for_commands() {
                Ok(proxy) => proxy,
                Err(error) => {
                    let message = error.to_string();
                    self.audit
                        .record(&next.name, &next.command, &next.decision, &message);
                    self.send_later(&next.request, completed(message, true));
                    continue;
                }
            };
            let root = self.workspace.root().to_path_buf();
            let extra = self.workspace.extra().to_vec();
            let (key, cancel) = (next.key, next.cancel.clone());
            let (text, kind, timeout, exec) =
                (next.command.clone(), next.shell, next.timeout, next.exec);
            let session = if exec {
                match self.ensure_session(kind, proxy) {
                    Ok(session) => Some(session),
                    Err(message) => {
                        self.audit
                            .record(&next.name, &next.command, &next.decision, &message);
                        self.send_later(&next.request, completed(message, true));
                        continue;
                    }
                }
            } else {
                None
            };
            if let Some(commands) = &mut self.commands {
                commands.running = Some(next);
            }
            std::thread::spawn(move || {
                let end = if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                    CommandEnd::CancelledBeforeStart
                } else {
                    let before = watch::scan_with(&root, &extra);
                    if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                        CommandEnd::CancelledBeforeStart
                    } else if let Some(session) = session {
                        let end = session.exec(&text, timeout, &cancel);
                        let after = watch::scan_with(&root, &extra);
                        match end {
                            shell::ExecEnd::Ran { code, output } => CommandEnd::Ran {
                                output: format!("exit code {code}\n{output}"),
                                before,
                                after,
                                session_dead: false,
                                interrupted: false,
                            },
                            shell::ExecEnd::Interrupted { output } => CommandEnd::Ran {
                                output: format!("{output}\n"),
                                before,
                                after,
                                session_dead: false,
                                interrupted: true,
                            },
                            shell::ExecEnd::Ended(note) => CommandEnd::Ran {
                                output: format!("{note}\n"),
                                before,
                                after,
                                session_dead: true,
                                interrupted: false,
                            },
                        }
                    } else {
                        match shell::Running::start_default_in(&root, &text, kind, timeout, proxy) {
                            Ok(running) => {
                                let output = running.wait(&cancel);
                                let after = watch::scan_with(&root, &extra);
                                CommandEnd::Ran {
                                    output,
                                    before,
                                    after,
                                    session_dead: false,
                                    interrupted: false,
                                }
                            }
                            Err(message) => CommandEnd::StartFailed(message),
                        }
                    }
                };
                let _ = events.send(Event::Finished { key, end });
            });
            return;
        }
    }

    pub(super) fn command_finished(&mut self, key: u64, end: CommandEnd) {
        let Some(commands) = &mut self.commands else {
            return;
        };
        let Some(command) = commands.running.take_if(|running| running.key == key) else {
            return;
        };
        let result = match end {
            CommandEnd::Ran {
                output,
                before,
                after,
                session_dead,
                interrupted,
            } => {
                let cancelled = output.starts_with(shell::CANCELLED);
                if session_dead {
                    self.session = None;
                }
                self.audit.record(
                    &command.name,
                    &command.command,
                    &command.decision,
                    if cancelled {
                        "cancelled by the person"
                    } else if session_dead {
                        "ended"
                    } else if interrupted {
                        "interrupted"
                    } else {
                        "ok"
                    },
                );
                let mut result = self.after_command(
                    &command.name,
                    &command.command,
                    completed(output, cancelled || session_dead || interrupted),
                    &before,
                    &after,
                );
                if command.edited {
                    if let Some(content) = result["content"].as_str() {
                        result["content"] = json!(format!(
                            "The person edited your command before running it. What ran: {}\n\n{content}",
                            command.command
                        ));
                    }
                }
                result
            }
            CommandEnd::StartFailed(message) => {
                self.audit
                    .record(&command.name, &command.command, &command.decision, &message);
                completed(message, true)
            }
            CommandEnd::CancelledBeforeStart => {
                self.audit.record(
                    &command.name,
                    &command.command,
                    &command.decision,
                    "cancelled by the person",
                );
                completed(format!("{}\n", shell::CANCELLED), true)
            }
        };
        self.send_later(&command.request, result);
        self.start_next_command();
    }

    /// Queues a file-changing call on the single mutation worker. `None` in
    /// the synchronous test/embedded mode, where it keeps its in-line path.
    fn defer_mutation(&mut self, name: &str, call: Call, decision: &str) -> Value {
        let Some(relative) = call.mutation().map(|(_, relative)| relative.to_owned()) else {
            return self.execute(name, &call, decision);
        };
        let target = call.target().to_owned();
        let editing = matches!(call, Call::Edit { .. });
        let Some(commands) = self.commands.as_mut() else {
            return self.execute(name, &call, decision);
        };
        let Some(request) = commands.request.clone() else {
            return self.execute(name, &call, decision);
        };
        let key = commands.next;
        commands.next += 1;
        commands.mutation_queue.push_back(QueuedMutation {
            key,
            request,
            name: name.to_owned(),
            target,
            decision: decision.to_owned(),
            call: Some(call),
            relative,
            editing,
            cancel: std::sync::Arc::default(),
            answered: false,
        });
        self.start_next_mutation();
        json!({ DEFERRED: key })
    }

    fn start_next_mutation(&mut self) {
        loop {
            let Some(commands) = &mut self.commands else {
                return;
            };
            if commands.mutation_running.is_some() {
                return;
            }
            let Some(mut next) = commands.mutation_queue.pop_front() else {
                return;
            };
            let Some(call) = next.call.take() else {
                continue;
            };
            let events = commands.events.clone();
            let key = next.key;
            let cancel = next.cancel.clone();
            let workspace = self.workspace.clone();
            let root = self.workspace.root().to_path_buf();
            // Diagnostics use the command proxy when a language server has to
            // be started. As before, a proxy failure merely leaves them without
            // one; it is not a reason to refuse a confined local file write.
            let proxy = self.proxy_for_commands().ok().flatten();
            let mut lsp = self.lsp.clone();
            let locks_dir = self.locks_dir.clone();
            if let Some(commands) = &mut self.commands {
                commands.mutation_running = Some(next);
            }
            std::thread::spawn(move || {
                let outcome =
                    run_mutation(workspace, call, root, proxy, locks_dir, &mut lsp, cancel);
                drop(lsp);
                let _ = events.send(Event::MutationFinished { key, outcome });
            });
            return;
        }
    }

    /// A mutation worker finished. Even when cancellation already answered the
    /// caller, the write's audit and review snapshot are completed here.
    pub(super) fn mutation_finished(&mut self, key: u64, outcome: MutationOutcome) {
        let Some(mutation) = self.commands.as_mut().and_then(|commands| {
            commands
                .mutation_running
                .take_if(|running| running.key == key)
        }) else {
            return;
        };
        let events = match &outcome {
            MutationOutcome::Completed { events, .. } | MutationOutcome::Failed { events, .. } => {
                events
            }
        };
        for event in events {
            self.audit
                .record("lsp", &event.target, event.what, &event.detail);
        }
        let result = match outcome {
            MutationOutcome::Completed {
                output,
                before,
                after,
                diagnostics,
                ..
            } => {
                self.failed_edits.remove(&mutation.target);
                let detail = if mutation.answered {
                    "ok; the person stopped waiting before completion"
                } else {
                    "ok"
                };
                self.audit
                    .record(&mutation.name, &mutation.target, &mutation.decision, detail);
                let mut result = completed(output.content, false);
                if !output.images.is_empty() {
                    result["images"] = output
                        .images
                        .iter()
                        .map(|image| json!({ "mediaType": image.media_type, "data": image.data }))
                        .collect();
                }
                if let Some((existed, old)) = before {
                    // An existing file that could not be read as text has nothing safe to restore.
                    if old.is_some() || !existed {
                        let after = after.unwrap_or_default();
                        if let Some(review) = self.snapshots.record(
                            &new_ticket(),
                            &mutation.relative,
                            old.as_deref(),
                            &after,
                        ) {
                            result["review"] = review;
                        }
                    }
                }
                if let Some((note, data)) = diagnostics {
                    let content = result["content"].as_str().unwrap_or_default().to_owned();
                    result["content"] = json!(content + &note);
                    result["diagnostics"] = data;
                }
                result
            }
            MutationOutcome::Failed {
                mut message,
                cancelled_before_mutation,
                ..
            } => {
                if cancelled_before_mutation {
                    self.audit.record(
                        &mutation.name,
                        &mutation.target,
                        "cancelled",
                        "stopped before the file changed",
                    );
                } else {
                    if mutation.editing {
                        let failures = self
                            .failed_edits
                            .entry(mutation.target.clone())
                            .or_insert(0);
                        *failures += 1;
                        if *failures >= MAX_FAILED_EDITS {
                            message.push_str(". This file has now refused several edits in a row: stop editing it blindly, read it again, and if edits keep failing replace it with file_write (pass the read's tag)");
                        }
                    }
                    self.audit.record(
                        &mutation.name,
                        &mutation.target,
                        &mutation.decision,
                        &message,
                    );
                }
                completed(message, true)
            }
        };
        if !mutation.answered {
            self.send_later(&mutation.request, result);
        }
        self.start_next_mutation();
    }

    /// Leaves an approved command running and says how to follow it.
    fn start_job(
        &mut self,
        name: &str,
        command: &str,
        kind: shell::ShellKind,
        decision: &str,
    ) -> Value {
        const MAX_JOBS: usize = 8;
        // Finished ones whose output has been read make room first.
        let finished: Vec<u64> = self
            .jobs
            .iter_mut()
            .filter_map(|(id, entry)| entry.job.exit().is_some().then_some(*id))
            .collect();
        if self.jobs.len() >= MAX_JOBS {
            for id in finished {
                if let Some(mut entry) = self.jobs.remove(&id) {
                    self.finish_job_changes(id, &mut entry);
                }
            }
        }
        if self.jobs.len() >= MAX_JOBS {
            let message = format!("{MAX_JOBS} background commands are already running; stop one with shell_stop first");
            self.audit.record(name, command, decision, &message);
            return completed(message, true);
        }
        let proxy = match self.proxy_for_commands() {
            Ok(proxy) => proxy,
            Err(error) => {
                let message = error.to_string();
                self.audit.record(name, command, decision, &message);
                return completed(message, true);
            }
        };
        let before = watch::scan_with(self.workspace.root(), self.workspace.extra());
        match shell::Background::start_in(self.workspace.root(), command, kind, proxy) {
            Ok(job) => {
                let id = self.next_job;
                self.next_job += 1;
                self.jobs.insert(
                    id,
                    Job {
                        job,
                        before,
                        reported: false,
                    },
                );
                self.audit.record(
                    name,
                    command,
                    decision,
                    &format!("started in the background as job {id}"),
                );
                completed(
                    format!("Started in the background as job {id}. Read its output with shell_output (job {id}); stop it with shell_stop. It is stopped when this conversation is closed. Files it changes are reported when it ends."),
                    false,
                )
            }
            Err(message) => {
                self.audit.record(name, command, decision, &message);
                completed(message, true)
            }
        }
    }

    /// Registers a `shell_output` wait whose answer is sent by a later timer event.
    fn defer_job_wait(&mut self, job: u64, seconds: u64) -> Option<Value> {
        let commands = self.commands.as_mut()?;
        let request = commands.request.clone()?;
        let key = commands.next;
        commands.next += 1;
        commands.job_waits.insert(
            key,
            JobWait {
                request,
                job,
                deadline: std::time::Instant::now() + std::time::Duration::from_secs(seconds),
            },
        );
        Self::schedule_job_wait(&commands.events, key);
        Some(json!({ DEFERRED: key }))
    }

    fn schedule_job_wait(events: &std::sync::mpsc::Sender<Event>, key: u64) {
        let events = events.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(100));
            let _ = events.send(Event::JobWait { key });
        });
    }

    /// A timer asked whether a deferred output wait can be answered now.
    pub(super) fn job_wait_finished(&mut self, key: u64) {
        let Some((job, deadline)) = self
            .commands
            .as_ref()
            .and_then(|commands| commands.job_waits.get(&key))
            .map(|wait| (wait.job, wait.deadline))
        else {
            return;
        };
        let running = self
            .jobs
            .get_mut(&job)
            .is_some_and(|entry| entry.job.exit().is_none());
        if running && std::time::Instant::now() < deadline {
            if let Some(commands) = &self.commands {
                Self::schedule_job_wait(&commands.events, key);
            }
            return;
        }
        let Some(wait) = self
            .commands
            .as_mut()
            .and_then(|commands| commands.job_waits.remove(&key))
        else {
            return;
        };
        let result = self.job_output_result(job);
        self.send_later(&wait.request, result);
    }

    /// The answer to `shell_output` once it is time to read the job.
    fn job_output_result(&mut self, id: u64) -> Value {
        let Some(entry) = self.jobs.get_mut(&id) else {
            return completed(format!("There is no background job {id}."), true);
        };
        let ended = entry.job.exit().is_some();
        let state = match entry.job.exit() {
            Some(how) => format!("job {id} has ended: {how}"),
            None => format!(
                "job {id} is running ({} seconds so far)",
                entry.job.since.elapsed().as_secs()
            ),
        };
        let output = entry.job.take_output();
        let command = entry.job.command.clone();
        // What it reached on the network since last time is recorded against it.
        for attempt in self.net.as_ref().map(Proxy::drain).unwrap_or_default() {
            self.audit.record(
                "network",
                &attempt.target,
                if attempt.allowed { "allowed" } else { "denied" },
                &command,
            );
        }
        // A job that ended gets the same changed-file report a foreground command does.
        let changes = if ended {
            match self.job_changes(id) {
                Some((changes, _)) if !changes.is_empty() => {
                    let listed: Vec<String> = changes
                        .iter()
                        .take(50)
                        .map(|change| format!("{} {}", change.kind, change.path))
                        .collect();
                    Some(format!(
                        "\n[files changed by this command: {}]\n{}",
                        changes.len(),
                        listed.join("\n")
                    ))
                }
                _ => None,
            }
        } else {
            None
        };
        completed(
            if output.is_empty() {
                format!("{state}\n(no new output){}", changes.unwrap_or_default())
            } else {
                format!("{state}\n{output}{}", changes.unwrap_or_default())
            },
            false,
        )
    }

    /// Diffs the workspace against the snapshot taken when job `id` started,
    /// once per job: the answer carries the change list and whether the
    /// workspace was small enough to watch completely. Returns `None` for a
    /// job still running or one already reported.
    fn job_changes(&mut self, id: u64) -> Option<(Vec<watch::Change>, bool)> {
        let entry = self.jobs.get_mut(&id)?;
        if entry.reported || entry.job.exit().is_none() {
            return None;
        }
        entry.reported = true;
        let after = watch::scan_with(self.workspace.root(), self.workspace.extra());
        let changes = watch::diff(&entry.before, &after);
        let complete = entry.before.complete && after.complete;
        if !changes.is_empty() {
            let listed: Vec<String> = changes
                .iter()
                .take(50)
                .map(|change| format!("{} {}", change.kind, change.path))
                .collect();
            self.audit.record(
                "shell_run",
                &entry.job.command.clone(),
                "allowed",
                &format!("job {id} changed files: {}", listed.join(", ")),
            );
        }
        Some((changes, complete))
    }

    /// Reports a removed job's changes when they were never read: the stop
    /// path and the job-table eviction both come here.
    pub(super) fn finish_job_changes(&mut self, id: u64, entry: &mut Job) {
        if entry.reported {
            return;
        }
        entry.reported = true;
        let after = watch::scan_with(self.workspace.root(), self.workspace.extra());
        let changes = watch::diff(&entry.before, &after);
        if !changes.is_empty() {
            let listed: Vec<String> = changes
                .iter()
                .take(50)
                .map(|change| format!("{} {}", change.kind, change.path))
                .collect();
            self.audit.record(
                "shell_run",
                &entry.job.command.clone(),
                "allowed",
                &format!("job {id} changed files: {}", listed.join(", ")),
            );
        }
    }

    /// Reads from, or stops, a command that was left running.
    pub(super) fn job_tool(&mut self, name: &str, arguments: &Value) -> Value {
        if let Some(reason) = self.commands_forbidden() {
            self.audit.record(name, "", "denied", reason);
            return self.denied(reason);
        }
        let id = arguments.get("job").and_then(Value::as_u64).unwrap_or(0);
        let running = {
            let Some(entry) = self.jobs.get_mut(&id) else {
                return completed(format!("There is no background job {id}."), true);
            };
            if name == "shell_stop" {
                entry.job.stop();
                let rest = entry.job.take_output();
                let command = entry.job.command.clone();
                let mut removed = self.jobs.remove(&id);
                if let Some(entry) = &mut removed {
                    self.finish_job_changes(id, entry);
                }
                self.audit
                    .record(name, &command, "allowed", &format!("job {id} stopped"));
                return completed(format!("Job {id} stopped.\n{rest}"), false);
            }
            entry.job.exit().is_none()
        };
        let wait = arguments
            .get("wait_seconds")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .min(60);
        if wait > 0 && running {
            if let Some(deferred) = self.defer_job_wait(id, wait) {
                return deferred;
            }
            // The synchronous request loop used by tests has no timer events;
            // there the wait keeps its original in-line behaviour.
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(wait);
            while std::time::Instant::now() < deadline {
                let ended = self
                    .jobs
                    .get_mut(&id)
                    .is_none_or(|entry| entry.job.exit().is_some());
                if ended {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        }
        self.job_output_result(id)
    }

    /// Carries out an allowed call. For a command, also works out which files it changed.
    pub(super) fn run(&mut self, name: &str, call: Call, decision: &str) -> Value {
        if let Call::Lsp(query) = &call {
            // Its server's start was just approved: now work out the change, which may ask again.
            if query.changes_files() {
                return self.plan_lsp_edit(name, query, decision);
            }
            return self.ask_language_server(name, query, decision);
        }
        if call.mutation().is_some()
            && self
                .commands
                .as_ref()
                .is_some_and(|commands| commands.request.is_some())
        {
            return self.defer_mutation(name, call, decision);
        }
        if matches!(call, Call::Search { .. } | Call::Find { .. }) {
            return self.defer_read(name, call, decision);
        }
        if !matches!(
            call,
            Call::Shell { .. } | Call::Exec { .. } | Call::Type { .. }
        ) {
            return self.execute(name, &call, decision);
        }
        if let Call::Type { text } = &call {
            return self.type_in_session(name, text, decision);
        }
        if let Call::Shell {
            command,
            shell: kind,
            background: true,
            ..
        } = &call
        {
            return self.start_job(name, command, *kind, decision);
        }
        let (command, kind, timeout, exec) = match &call {
            Call::Shell {
                command,
                shell: kind,
                timeout,
                ..
            } => (command.as_str(), *kind, *timeout, false),
            Call::Exec {
                command,
                shell: kind,
                timeout,
            } => (command.as_str(), *kind, *timeout, true),
            _ => unreachable!(),
        };
        if let Some(deferred) = self.defer_command(name, command, kind, timeout, decision, exec) {
            return deferred;
        }
        if exec {
            return self.exec_in_session(name, command, kind, timeout, decision);
        }
        let before = watch::scan_with(self.workspace.root(), self.workspace.extra());
        let result = self.execute(name, &call, decision);
        let after = watch::scan_with(self.workspace.root(), self.workspace.extra());
        self.after_command(name, call.target(), result, &before, &after)
    }

    /// The conversation's persistent shell session, started on first use.
    /// Reusing a dead one starts fresh; asking for another shell is an error.
    fn ensure_session(
        &mut self,
        kind: shell::ShellKind,
        proxy: Option<std::net::SocketAddr>,
    ) -> Result<std::sync::Arc<shell::Session>, String> {
        if let Some(session) = &self.session {
            if session.kind() != kind {
                return Err(format!(
                    "the shell session already runs as {}; send it \"exit\" with shell_type or let the current command time out, then call again",
                    session.kind().session_label()
                ));
            }
            if session.alive() {
                return Ok(session.clone());
            }
            self.session = None;
        }
        let session =
            std::sync::Arc::new(shell::Session::open(self.workspace.root(), kind, proxy)?);
        self.session = Some(session.clone());
        Ok(session)
    }

    /// `shell_exec` where commands are answered in line (tests, embedded
    /// mode): the same session, awaited here.
    fn exec_in_session(
        &mut self,
        name: &str,
        command: &str,
        kind: shell::ShellKind,
        timeout: std::time::Duration,
        decision: &str,
    ) -> Value {
        let proxy = match self.proxy_for_commands() {
            Ok(proxy) => proxy,
            Err(error) => {
                let message = error.to_string();
                self.audit.record(name, command, decision, &message);
                return completed(message, true);
            }
        };
        let session = match self.ensure_session(kind, proxy) {
            Ok(session) => session,
            Err(message) => {
                self.audit.record(name, command, decision, &message);
                return completed(message, true);
            }
        };
        self.drain_outside_traffic();
        let before = watch::scan_with(self.workspace.root(), self.workspace.extra());
        let end = session.exec(command, timeout, &std::sync::atomic::AtomicBool::new(false));
        let after = watch::scan_with(self.workspace.root(), self.workspace.extra());
        let (output, session_dead, interrupted) = match end {
            shell::ExecEnd::Ran { code, output } => {
                (format!("exit code {code}\n{output}"), false, false)
            }
            shell::ExecEnd::Interrupted { output } => (format!("{output}\n"), false, true),
            shell::ExecEnd::Ended(note) => (format!("{note}\n"), true, false),
        };
        if session_dead {
            self.session = None;
        }
        let cancelled = output.starts_with(shell::CANCELLED);
        self.audit.record(
            name,
            command,
            decision,
            if cancelled {
                "cancelled by the person"
            } else if session_dead {
                "ended"
            } else if interrupted {
                "interrupted"
            } else {
                "ok"
            },
        );
        let result = completed(output, cancelled || session_dead || interrupted);
        self.after_command(name, command, result, &before, &after)
    }

    /// `shell_type`: raw input to the running session, answered with the
    /// newest output after a short settle.
    fn type_in_session(&mut self, name: &str, text: &str, decision: &str) -> Value {
        let Some(session) = self.session.clone() else {
            let message =
                "there is no shell session yet; run a command with shell_exec first".to_owned();
            self.audit.record(name, text, decision, &message);
            return completed(message, true);
        };
        match session.type_text(text) {
            Err(message) => {
                self.audit.record(name, text, decision, &message);
                if !session.alive() {
                    self.session = None;
                }
                completed(message, true)
            }
            Ok(()) => {
                // Give the program a moment to answer before reading.
                std::thread::sleep(std::time::Duration::from_millis(300));
                let output = session.recent(8 * 1024).trim().to_owned();
                self.audit.record(name, text, decision, "ok");
                completed(
                    if output.is_empty() {
                        "Typed into the session; no new output yet.".to_owned()
                    } else {
                        format!("Typed into the session. Newest output:\n{output}")
                    },
                    false,
                )
            }
        }
    }

    /// What a waited-for command did besides its output: the files it
    /// changed, and where it tried to go on the network.
    fn after_command(
        &mut self,
        name: &str,
        target: &str,
        mut result: Value,
        before: &watch::Snapshot,
        after: &watch::Snapshot,
    ) -> Value {
        let attempts = self.net.as_ref().map(Proxy::drain).unwrap_or_default();
        // A step that offers neither editing tool is one in which files are meant to stay as they are.
        let no_edits = self.allowed.as_ref().is_some_and(|allowed| {
            !allowed
                .iter()
                .any(|tool| matches!(tool.as_str(), "file_edit" | "file_write" | "file_delete"))
        });
        let mut note = String::new();
        if !(before.complete && after.complete) {
            result["untracked"] = json!(true);
            if no_edits {
                note.push_str(
                    "\n[file changes could not be tracked: the workspace has too many files]",
                );
            }
        }
        let changes = watch::diff(before, after);
        if !changes.is_empty() {
            let listed: Vec<String> = changes
                .iter()
                .take(50)
                .map(|change| format!("{} {}", change.kind, change.path))
                .collect();
            note.push_str(&format!(
                "\n[files changed by this command: {}]\n{}",
                changes.len(),
                listed.join("\n")
            ));
            result["changed"] = changes
                .iter()
                .take(200)
                .map(|change| json!({ "path": change.path, "kind": change.kind }))
                .collect();
            if no_edits {
                self.audit.record(
                    name,
                    target,
                    "violation",
                    &format!(
                        "changed files in a step that allows no edits: {}",
                        listed.join(", ")
                    ),
                );
                result["violation"] = json!(true);
                result["isError"] = json!(true);
                note.push_str(
                    "\n[step violation] This step does not allow changing files, but the command above changed them. \
                     Tell the user exactly which files changed; do not present this step as clean.",
                );
            }
        }
        let mut blocked = Vec::new();
        for attempt in attempts {
            let decision = if attempt.allowed { "allowed" } else { "denied" };
            self.audit
                .record("network", &attempt.target, decision, target);
            if !attempt.allowed {
                blocked.push(attempt.target);
            }
        }
        if !blocked.is_empty() {
            note.push_str(&format!(
                "\n[network] These destinations are not allowed by policy and were blocked: {}. Do not try to reach them another way; tell the user.",
                blocked.join(", ")
            ));
            result["blocked"] = json!(blocked);
        }
        if !note.is_empty() {
            let content = result["content"].as_str().unwrap_or_default().to_owned();
            result["content"] = json!(content + &note);
        }
        result
    }

    fn execute(&mut self, name: &str, call: &Call, decision: &str) -> Value {
        let editing = matches!(call, Call::Edit { .. });
        // What the file held before the change; `None` both for a new file and for one that is not text.
        let before = call
            .mutation()
            .map(|(path, _)| (path.exists(), crate::text::read_text(path)));
        // The language server's view of the file before the change, to tell what the change broke.
        let baseline = match call {
            Call::Write { path, .. } | Call::Edit { path, .. } => self.lsp_baseline(path),
            _ => None,
        };
        let proxy = if matches!(call, Call::Shell { .. }) {
            match self.proxy_for_commands() {
                Ok(proxy) => proxy,
                Err(error) => {
                    let message = error.to_string();
                    self.audit.record(name, call.target(), decision, &message);
                    return completed(message, true);
                }
            }
        } else {
            None
        };
        match call.execute(&self.workspace, proxy, self.locks_dir.as_deref(), None) {
            Ok(output) => {
                // Any successful access to the file means the model has a current view of it again.
                self.failed_edits.remove(call.target());
                self.audit.record(name, call.target(), decision, "ok");
                let mut result = completed(output.content, false);
                if !output.images.is_empty() {
                    result["images"] = output
                        .images
                        .iter()
                        .map(|image| json!({ "mediaType": image.media_type, "data": image.data }))
                        .collect();
                }
                if let (Some((path, relative)), Some((existed, old))) = (call.mutation(), before) {
                    // An existing file that could not be read as text has nothing safe to restore.
                    if old.is_some() || !existed {
                        let after = crate::text::read_text(path).unwrap_or_default();
                        if let Some(review) =
                            self.snapshots
                                .record(&new_ticket(), relative, old.as_deref(), &after)
                        {
                            result["review"] = review;
                        }
                    }
                }
                if let Call::Delete { path, .. } = call {
                    self.lsp.forget(path);
                }
                if let (Some(baseline), Some((path, relative))) = (baseline, call.mutation()) {
                    let proxy = self.proxy_for_commands().ok().flatten();
                    let root = self.workspace.root().to_path_buf();
                    if let Some((note, data)) = self
                        .lsp
                        .after_edit(path, relative, &root, proxy, baseline, None)
                    {
                        let content = result["content"].as_str().unwrap_or_default().to_owned();
                        result["content"] = json!(content + &note);
                        result["diagnostics"] = data;
                    }
                    self.record_lsp_events();
                }
                result
            }
            Err(mut message) => {
                if editing {
                    let failures = self
                        .failed_edits
                        .entry(call.target().to_owned())
                        .or_insert(0);
                    *failures += 1;
                    if *failures >= MAX_FAILED_EDITS {
                        message.push_str(". This file has now refused several edits in a row: stop editing it blindly, read it again, and if edits keep failing replace it with file_write (pass the read's tag)");
                    }
                }
                self.audit.record(name, call.target(), decision, &message);
                completed(message, true)
            }
        }
    }
}

fn run_mutation(
    workspace: crate::paths::Workspace,
    call: Call,
    root: std::path::PathBuf,
    proxy: Option<std::net::SocketAddr>,
    locks_dir: Option<std::path::PathBuf>,
    lsp: &mut crate::lsp::Manager,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> MutationOutcome {
    use std::sync::atomic::Ordering;

    let cancelled = || cancel.load(Ordering::Relaxed);
    let cancelled_before = |lsp: &mut crate::lsp::Manager| MutationOutcome::Failed {
        message: "cancelled before the file changed".to_owned(),
        cancelled_before_mutation: true,
        events: lsp.take_events(),
    };
    if cancelled() {
        return cancelled_before(lsp);
    }
    if call.mutation().is_none() {
        return MutationOutcome::Failed {
            message: "internal error: a read-only call reached the mutation worker".to_owned(),
            cancelled_before_mutation: true,
            events: lsp.take_events(),
        };
    }
    // What the file held before the change; `None` both for a new file and for one that is not text.
    let before = call
        .mutation()
        .map(|(path, _)| (path.exists(), crate::text::read_text(path)));
    let baseline = match &call {
        Call::Write { path, .. } | Call::Edit { path, .. } => {
            lsp.before_edit(path, &root, proxy, Some(cancel.clone()))
        }
        _ => None,
    };
    if cancelled() {
        return cancelled_before(lsp);
    }
    match call.execute(
        &workspace,
        None,
        locks_dir.as_deref(),
        Some(cancel.as_ref()),
    ) {
        Err(message) => MutationOutcome::Failed {
            message,
            cancelled_before_mutation: false,
            events: lsp.take_events(),
        },
        Ok(output) => {
            let after = call
                .mutation()
                .and_then(|(path, _)| crate::text::read_text(path));
            if let Call::Delete { path, .. } = &call {
                lsp.forget(path);
            }
            let diagnostics = match (baseline, call.mutation()) {
                (Some(baseline), Some((path, relative))) => {
                    lsp.after_edit(path, relative, &root, proxy, baseline, Some(cancel.clone()))
                }
                _ => None,
            };
            MutationOutcome::Completed {
                output,
                before,
                after,
                diagnostics,
                events: lsp.take_events(),
            }
        }
    }
}
