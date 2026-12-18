use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::client::{normal_uri, Client};
use super::edit;
use super::fmt::{describe_diagnostic, introduced, severity, visible};
use super::query::{answer, Query, Tool};
use super::spec::{install_hint, locate, program_of, Config, Spec};
use super::wire::{path_to_uri, uri_to_path};
use super::{CRASH_WINDOW, MAX_CRASHES, MAX_LISTED};

/// Something the manager did that belongs on the audit record.
pub struct Event {
    pub what: &'static str,
    pub target: String,
    pub detail: String,
}

#[derive(Default)]
pub(crate) struct Slot {
    /// The server process and its protocol state, when it is not checked out.
    /// A worker takes the client out of here for the duration of one call so
    /// the manager lock is never held across a protocol wait.
    pub(crate) client: Option<Client>,
    /// A worker holds the client right now; it comes back through `release`.
    pub(crate) checked_out: bool,
    /// A worker is starting the server outside the lock.
    pub(crate) starting: bool,
    /// Settings changed or the server was stopped: whoever holds or finishes
    /// the client drops it instead of returning it.
    pub(crate) retire: bool,
    /// The command line of the client that is present, checked out or being
    /// started; `configure` compares it without touching the client.
    pub(crate) command: Option<String>,
    /// Files deleted while the client was checked out; closed on it before
    /// its next use so deletions never wait on the server.
    pub(crate) pending_close: Vec<String>,
    /// The person allowed this conversation to run this language's server.
    pub(crate) approved: bool,
    pub(crate) crashes: Vec<Instant>,
    pub(crate) restarts: u32,
    pub(crate) last_error: Option<String>,
    /// Stopped for being idle, as opposed to never started.
    pub(crate) idled: bool,
}

pub(crate) struct Inner {
    pub(crate) config: Config,
    pub(crate) slots: BTreeMap<String, Slot>,
    pub(crate) events: Vec<Event>,
    pub(crate) reaper: bool,
    /// Every workspace root a server is told about: the project root and the
    /// directories linked to it (ADR 0091). Empty means the project root only.
    pub(crate) roots: Vec<PathBuf>,
}

/// What it takes to answer a call for one language.
pub enum Gate {
    /// The server is running, or may be started without asking.
    Ready,
    /// Starting it needs the rules' and the person's say: this is the command line.
    Ask(String),
    /// It cannot be used; the message says why and what to do.
    Unavailable(String),
}

/// The language servers of one core.
///
/// The inner lock only ever covers brief bookkeeping: checking a client out,
/// putting one back, reading the configuration. Every protocol wait happens
/// with the client checked out, so the core event loop — which only ever
/// needs the brief operations — is never queued behind a language server's
/// answer however long that takes. Workers that do need the same language's
/// client wait on the condition variable, which releases the lock while
/// waiting.
#[derive(Clone)]
pub struct Manager {
    pub(crate) inner: Arc<Mutex<Inner>>,
    pub(crate) cond: Arc<Condvar>,
}

impl Default for Manager {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                config: Config::default(),
                slots: BTreeMap::new(),
                events: Vec::new(),
                reaper: false,
                roots: Vec::new(),
            })),
            cond: Arc::new(Condvar::new()),
        }
    }
}

/// What a file's problems were before an edit, to tell which ones the edit introduced.
pub struct Baseline {
    pub(crate) language: String,
    pub(crate) items: Vec<Value>,
    pub(crate) others: HashMap<String, Vec<Value>>,
}

pub(crate) fn pick_command(spec: &Spec, root: &Path) -> Result<String, String> {
    let mut problems = Vec::new();
    for command in &spec.commands {
        match locate(command, root) {
            Ok(_) => return Ok(command.clone()),
            Err(problem) => problems.push(problem),
        }
    }
    Err(format!(
        "No {} language server is available: {}. To use one, {}.",
        spec.label,
        problems.join("; "),
        install_hint(&spec.language)
    ))
}

/// Whether `path` is one of the files `spec`'s server reads.
pub(crate) fn spec_matches(spec: &Spec, path: &Path) -> bool {
    path.extension()
        .map(|extension| extension.to_string_lossy().to_ascii_lowercase())
        .is_some_and(|extension| spec.extensions.contains(&extension))
}

pub(crate) fn lock(inner: &Mutex<Inner>) -> std::sync::MutexGuard<'_, Inner> {
    inner
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Manager {
    /// The client of a running server, when it is free this instant. Never
    /// starts one and never waits: `everything` reports rather than queues.
    fn try_checkout(&mut self, language: &str) -> Option<Client> {
        let (checkout, closes) = {
            let mut inner = lock(&self.inner);
            let slot = inner.slots.entry(language.to_owned()).or_default();
            if slot.client.is_none() || slot.checked_out || slot.starting || slot.retire {
                return None;
            }
            let mut client = slot.client.take()?;
            if !client.alive() {
                slot.client = Some(client);
                return None;
            }
            slot.checked_out = true;
            (Some(client), std::mem::take(&mut slot.pending_close))
        };
        let mut client = checkout?;
        for uri in &closes {
            let _ = client.close(uri);
            client.diagnostics.remove(uri);
            let _ = client.notify(
                "workspace/didChangeWatchedFiles",
                json!({ "changes": [{ "uri": uri, "type": 3 }] }),
            );
        }
        Some(client)
    }

    /// Takes the language's client out of its slot for exclusive use, starting
    /// the server first when needed. The start handshake and every wait happen
    /// outside the inner lock; the lock only ever covers the brief state
    /// transitions.
    fn acquire(
        &mut self,
        spec: &Spec,
        root: &Path,
        proxy: Option<SocketAddr>,
        cancel: Option<Arc<AtomicBool>>,
    ) -> Result<Client, String> {
        let cancelled = || {
            cancel
                .as_ref()
                .is_some_and(|cancel| cancel.load(Ordering::Relaxed))
        };
        loop {
            if cancelled() {
                return Err("cancelled before the language server answered".to_owned());
            }
            // What one turn round the loop does next. Carries the data the
            // work outside the lock needs.
            enum Step {
                Busy,
                Checkout(Box<Client>, Vec<String>),
                Start {
                    command: String,
                    pinned: String,
                    roots: Vec<PathBuf>,
                },
            }
            let step = {
                let mut guard = lock(&self.inner);
                let inner = &mut *guard;
                let slots = &mut inner.slots;
                let events = &mut inner.events;
                let roots = &inner.roots;
                let slot = slots.entry(spec.language.clone()).or_default();
                if slot.checked_out || slot.starting {
                    Step::Busy
                } else if let Some(mut client) = slot.client.take() {
                    if !slot.retire && client.alive() {
                        slot.checked_out = true;
                        let closes = std::mem::take(&mut slot.pending_close);
                        Step::Checkout(Box::new(client), closes)
                    } else {
                        // Retired or dead: a death is recorded once, here or in
                        // `release`, by whoever first sees it.
                        if !slot.retire {
                            let note = client.pid_note();
                            slot.crashes.push(Instant::now());
                            slot.last_error = Some(note.clone());
                            events.push(Event {
                                what: "crashed",
                                target: spec.language.clone(),
                                detail: note,
                            });
                        }
                        slot.retire = false;
                        slot.command = None;
                        drop(guard);
                        drop(client);
                        continue;
                    }
                } else {
                    slot.crashes.retain(|at| at.elapsed() < CRASH_WINDOW);
                    if slot.crashes.len() >= MAX_CRASHES {
                        return Err(format!(
                            "The {} language server failed {} times in the last ten minutes and is left stopped: {}. Use file_search meanwhile.",
                            spec.label,
                            slot.crashes.len(),
                            slot.last_error.as_deref().unwrap_or("no reason given")
                        ));
                    }
                    if !slot.approved {
                        return Err(format!(
                            "starting the {} language server has not been approved",
                            spec.label
                        ));
                    }
                    let command = pick_command(spec, root)?;
                    // The program is pinned to the exact absolute path `locate`
                    // verified: starting the bare command string would run the
                    // shell's resolution again, in the workspace, and the
                    // verification would stand for a program other than the one
                    // that runs.
                    let pinned = super::spec::pinned(&command, root)?;
                    let roots = if roots.is_empty() {
                        vec![root.to_path_buf()]
                    } else {
                        roots.clone()
                    };
                    slot.starting = true;
                    slot.command = Some(command.clone());
                    Step::Start {
                        command,
                        pinned,
                        roots,
                    }
                }
            };
            match step {
                Step::Busy => {
                    let inner = lock(&self.inner);
                    let (inner, _) = self
                        .cond
                        .wait_timeout(inner, Duration::from_millis(100))
                        .unwrap_or_else(|error| error.into_inner());
                    drop(inner);
                }
                Step::Checkout(mut client, closes) => {
                    // Files deleted while the client was away are closed on it
                    // before its next use, so the deletion itself never waits.
                    for uri in &closes {
                        let _ = client.close(uri);
                        client.diagnostics.remove(uri);
                        let _ = client.notify(
                            "workspace/didChangeWatchedFiles",
                            json!({ "changes": [{ "uri": uri, "type": 3 }] }),
                        );
                    }
                    return Ok(*client);
                }
                Step::Start {
                    command,
                    pinned,
                    roots,
                } => {
                    let started =
                        Client::start(spec, &command, &pinned, root, &roots, proxy, cancel.clone());
                    let mut inner = lock(&self.inner);
                    let slot = inner.slots.entry(spec.language.clone()).or_default();
                    slot.starting = false;
                    self.cond.notify_all();
                    match started {
                        Ok(client) => {
                            if slot.retire || cancelled() {
                                // Settings changed under the start, or the
                                // caller was cancelled: the fresh server never
                                // serves a call.
                                slot.retire = false;
                                slot.command = None;
                                drop(inner);
                                drop(client);
                                if cancelled() {
                                    return Err(
                                        "cancelled before the language server answered".to_owned()
                                    );
                                }
                                continue;
                            }
                            let again = slot.restarts > 0 || !slot.crashes.is_empty() || slot.idled;
                            if again {
                                slot.restarts += 1;
                            }
                            slot.client = Some(client);
                            slot.pending_close.clear();
                            slot.idled = false;
                            inner.events.push(Event {
                                what: if again { "restarted" } else { "started" },
                                target: spec.language.clone(),
                                detail: command,
                            });
                        }
                        Err(error) if cancelled() => {
                            drop(inner);
                            return Err(error);
                        }
                        Err(error) => {
                            let error = format!(
                                "the {} language server ({command}) could not start: {error}",
                                spec.label
                            );
                            slot.crashes.push(Instant::now());
                            slot.last_error = Some(error.clone());
                            slot.command = None;
                            inner.events.push(Event {
                                what: "failed",
                                target: spec.language.clone(),
                                detail: error.clone(),
                            });
                            drop(inner);
                            return Err(error);
                        }
                    }
                }
            }
        }
    }

    /// Returns a client to its slot. A client that died is recorded as a crash
    /// and dropped; a retired one is dropped quietly. The process teardown
    /// happens outside the lock.
    fn release(&mut self, language: &str, mut client: Client) {
        {
            let mut guard = lock(&self.inner);
            let inner = &mut *guard;
            let slots = &mut inner.slots;
            let events = &mut inner.events;
            let slot = slots.entry(language.to_owned()).or_default();
            slot.checked_out = false;
            let dead = !client.alive();
            if dead && !slot.retire {
                let note = client.pid_note();
                slot.crashes.push(Instant::now());
                slot.last_error = Some(note.clone());
                events.push(Event {
                    what: "crashed",
                    target: language.to_owned(),
                    detail: note,
                });
            }
            if dead || slot.retire {
                slot.retire = false;
                slot.command = None;
            } else {
                slot.client = Some(client);
                self.cond.notify_all();
                return;
            }
        }
        self.cond.notify_all();
        drop(client);
    }

    /// Runs `work` against the language's server; if the server died during it, restarts it once and tries again.
    pub(crate) fn with_client<T>(
        &mut self,
        spec: &Spec,
        root: &Path,
        proxy: Option<SocketAddr>,
        cancel: Option<Arc<AtomicBool>>,
        work: &mut dyn FnMut(&mut Client) -> Result<T, String>,
    ) -> Result<T, String> {
        if cancel
            .as_ref()
            .is_some_and(|cancel| cancel.load(Ordering::Relaxed))
        {
            return Err("cancelled before the language server answered".to_owned());
        }
        for attempt in 0..2 {
            let mut client = self.acquire(spec, root, proxy, cancel.clone())?;
            client.cancel = cancel.clone();
            client.last_used = Instant::now();
            // A panic in the work must still bring the client home: checked
            // out and forgotten, its language would be wedged for the rest of
            // the conversation.
            let outcome =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| work(&mut client)));
            let outcome = match outcome {
                Ok(outcome) => outcome,
                Err(payload) => {
                    self.release(&spec.language, client);
                    std::panic::resume_unwind(payload);
                }
            };
            client.last_used = Instant::now();
            let cancelled = cancel
                .as_ref()
                .is_some_and(|cancel| cancel.load(Ordering::Relaxed));
            let alive = client.alive();
            match outcome {
                Err(error) if cancelled => {
                    self.release(&spec.language, client);
                    return Err(error);
                }
                Err(error) if attempt == 0 && !alive => {
                    // Recorded as a crash by `release`; the next turn round the
                    // loop starts a fresh server.
                    let _ = error;
                    self.release(&spec.language, client);
                }
                other => {
                    self.release(&spec.language, client);
                    return other;
                }
            }
        }
        Err(format!("the {} language server keeps stopping", spec.label))
    }
}

impl Manager {
    /// Every root a language server is told about, project root first.
    /// Servers started later see the directories linked to the project as
    /// workspace folders of their own (ADR 0091).
    pub fn set_roots(&mut self, roots: Vec<PathBuf>) {
        lock(&self.inner).roots = roots;
    }

    pub fn configure(&mut self, value: &Value) -> Result<Value, String> {
        let config = Config::parse(value)?;
        let mut kill = Vec::new();
        {
            let mut inner = lock(&self.inner);
            let mut stopped = Vec::new();
            for (language, slot) in &mut inner.slots {
                let running = slot.client.is_some() || slot.checked_out || slot.starting;
                let same = match (config.spec(language), slot.command.as_ref()) {
                    (Some(spec), Some(command)) => {
                        config.enabled && spec.enabled && spec.commands.contains(command)
                    }
                    (Some(spec), None) => config.enabled && spec.enabled,
                    (None, _) => false,
                };
                if !same {
                    // A client that is checked out or being started cannot be
                    // dropped here; it is retired, and whoever holds it drops
                    // it on its way back. Either way this never waits.
                    if let Some(client) = slot.client.take() {
                        kill.push(client);
                    }
                    if slot.checked_out || slot.starting {
                        slot.retire = true;
                    } else {
                        slot.command = None;
                    }
                    slot.approved = false;
                    if running {
                        stopped.push(language.clone());
                    }
                }
                // New settings are a fresh chance for a server that kept failing.
                slot.crashes.clear();
            }
            inner.config = config;
            for language in stopped {
                inner.events.push(Event {
                    what: "stopped",
                    target: language,
                    detail: "its settings changed".into(),
                });
            }
            self.cond.notify_all();
        }
        drop(kill);
        Ok(json!({}))
    }

    /// Which language a call is for.
    pub fn language_for(&self, query: &Query, root: &Path) -> Result<String, String> {
        let inner = lock(&self.inner);
        let config = &inner.config;
        if let Some(path) = &query.path {
            return config.spec_for_path(path).map(|spec| spec.language.clone()).ok_or_else(|| {
                format!(
                    "No language server is configured for {} files; supported: {}. Use file_search instead.",
                    path.extension().map_or_else(|| "these".to_owned(), |extension| format!(".{}", extension.to_string_lossy())),
                    config.specs.iter().map(|spec| spec.label.as_str()).collect::<Vec<_>>().join(", ")
                )
            });
        }
        if let Some(language) = &query.language {
            return config
                .spec(language)
                .map(|spec| spec.language.clone())
                .ok_or_else(|| format!("No language server is configured for \"{language}\"."));
        }
        if let Some((language, _)) = inner
            .slots
            .iter()
            .find(|(_, slot)| slot.client.is_some() || slot.checked_out || slot.starting)
        {
            return Ok(language.clone());
        }
        if let Some((language, _)) = inner.slots.iter().find(|(_, slot)| slot.approved) {
            return Ok(language.clone());
        }
        config
            .specs
            .iter()
            .find(|spec| spec.markers.iter().any(|marker| root.join(marker).exists()))
            .map(|spec| spec.language.clone())
            .ok_or_else(|| "Could not tell the project's language; pass \"language\" (typescript, python, rust, go, java) or a path.".into())
    }

    /// Whether a call for `language` can go ahead, must ask first, or cannot be served.
    pub fn gate(&self, language: &str, root: &Path) -> Gate {
        let inner = lock(&self.inner);
        if !inner.config.enabled {
            return Gate::Unavailable("Language servers are switched off in Settings → Language servers. Use file_search and symbol_search instead.".into());
        }
        let Some(spec) = inner.config.spec(language) else {
            return Gate::Unavailable(format!("No language server is configured for {language}."));
        };
        if !spec.enabled {
            return Gate::Unavailable(format!(
                "The {} language server is switched off in Settings → Language servers.",
                spec.label
            ));
        }
        let slot = inner.slots.get(language);
        if slot.is_some_and(|slot| slot.client.is_some() || slot.checked_out || slot.starting) {
            return Gate::Ready;
        }
        match pick_command(spec, root) {
            Err(problem) => Gate::Unavailable(format!(
                "{problem} Meanwhile use file_search and symbol_search."
            )),
            Ok(_) if slot.is_some_and(|slot| slot.approved) => Gate::Ready,
            Ok(command) => Gate::Ask(command),
        }
    }

    pub fn enabled(&self) -> bool {
        lock(&self.inner).config.enabled
    }

    pub fn approve(&mut self, language: &str) {
        lock(&self.inner)
            .slots
            .entry(language.to_owned())
            .or_default()
            .approved = true;
    }

    pub fn label(&self, language: &str) -> String {
        lock(&self.inner)
            .config
            .spec(language)
            .map_or_else(|| language.to_owned(), |spec| spec.label.clone())
    }

    pub fn take_events(&mut self) -> Vec<Event> {
        std::mem::take(&mut lock(&self.inner).events)
    }

    /// Events if the language-server state is free; otherwise none. The core
    /// event loop uses this so recording lifecycle notes can never queue it
    /// behind a language-server request running on a worker.
    pub fn try_take_events(&mut self) -> Vec<Event> {
        match self.inner.try_lock() {
            Ok(mut inner) => std::mem::take(&mut inner.events),
            Err(std::sync::TryLockError::WouldBlock) => Vec::new(),
            Err(std::sync::TryLockError::Poisoned(error)) => {
                std::mem::take(&mut error.into_inner().events)
            }
        }
    }

    /// Stops servers nobody has asked anything for a while. They start again when next needed.
    pub(crate) fn start_reaper(&mut self) {
        {
            let mut inner = lock(&self.inner);
            if inner.reaper {
                return;
            }
            inner.reaper = true;
        }
        let weak = Arc::downgrade(&self.inner);
        let mut pause = Duration::from_millis(250);
        std::thread::spawn(move || loop {
            std::thread::sleep(pause);
            let Some(inner) = weak.upgrade() else { return };
            // Clients checked out to a worker are in use by definition and are
            // not here to reap. The teardown of the reaped ones waits for the
            // processes to die, so it happens after the lock is released.
            let mut kill = Vec::new();
            {
                let mut inner = lock(&inner);
                let idle = inner.config.idle;
                pause = (idle / 2).clamp(Duration::from_millis(250), Duration::from_secs(5));
                let mut stopped = Vec::new();
                for (language, slot) in &mut inner.slots {
                    if slot
                        .client
                        .as_ref()
                        .is_some_and(|client| client.last_used.elapsed() >= idle)
                    {
                        kill.push(slot.client.take());
                        slot.command = None;
                        slot.pending_close.clear();
                        slot.idled = true;
                        stopped.push(language.clone());
                    }
                }
                for language in stopped {
                    inner.events.push(Event {
                        what: "stopped",
                        target: language,
                        detail: format!("unused for {} seconds", idle.as_secs()),
                    });
                }
            }
            drop(kill);
        });
    }

    /// Answers one tool call. The gate has already been passed.
    pub fn run(
        &mut self,
        query: &Query,
        root: &Path,
        proxy: Option<SocketAddr>,
    ) -> Result<String, String> {
        self.run_with_cancel(query, root, proxy, None)
    }

    /// Answers one tool call, stopping its protocol waits promptly when
    /// `cancel` is raised. The token belongs to one deferred core request;
    /// synchronous callers pass none.
    pub fn run_with_cancel(
        &mut self,
        query: &Query,
        root: &Path,
        proxy: Option<SocketAddr>,
        cancel: Option<Arc<AtomicBool>>,
    ) -> Result<String, String> {
        if cancel
            .as_ref()
            .is_some_and(|cancel| cancel.load(Ordering::Relaxed))
        {
            return Err("cancelled before the language server answered".to_owned());
        }
        let language = self.language_for(query, root)?;
        if query.tool == Tool::Diagnostics && query.path.is_none() {
            return Ok(self.everything(root, query.language.as_deref(), query.everything, cancel));
        }
        self.start_reaper();
        let spec = lock(&self.inner)
            .config
            .spec(&language)
            .cloned()
            .ok_or("no such language")?;
        self.with_client(&spec, root, proxy, cancel, &mut |client| {
            answer(client, query, &spec, root)
        })
    }

    /// Works out what a rename or code action would change, without writing
    /// anything. The gate has already been passed.
    pub fn plan(
        &mut self,
        query: &Query,
        root: &Path,
        proxy: Option<SocketAddr>,
    ) -> Result<edit::Plan, String> {
        self.plan_with_cancel(query, root, proxy, None)
    }

    /// `plan` whose protocol waits stop promptly when `cancel` is raised.
    pub fn plan_with_cancel(
        &mut self,
        query: &Query,
        root: &Path,
        proxy: Option<SocketAddr>,
        cancel: Option<Arc<AtomicBool>>,
    ) -> Result<edit::Plan, String> {
        let language = self.language_for(query, root)?;
        self.start_reaper();
        let spec = lock(&self.inner)
            .config
            .spec(&language)
            .cloned()
            .ok_or("no such language")?;
        self.with_client(&spec, root, proxy, cancel, &mut |client| {
            edit::plan(client, query, &spec, root)
        })
    }

    /// After a multi-file change: tells the server the files' new text and
    /// lists the errors it then reports in them. `None` when no server the
    /// person allowed judges these files, or edits are not to be judged.
    pub fn after_files(
        &mut self,
        files: &[(PathBuf, String)],
        root: &Path,
        proxy: Option<SocketAddr>,
    ) -> Option<String> {
        let spec = self.judged_by(&files.first()?.0)?;
        let wait = lock(&self.inner).config.diagnostics_wait;
        let outcome = self.with_client(&spec, root, proxy, None, &mut |client| {
            let mut synced = Vec::new();
            for (path, relative) in files {
                if spec_matches(&spec, path) {
                    let uri = normal_uri(&path_to_uri(path));
                    let before = client
                        .diagnostics
                        .get(&uri)
                        .map_or(0, |published| published.seq);
                    let (uri, text, changed) = client.sync(path, &spec)?;
                    client.save(&uri, &text)?;
                    synced.push((uri, relative.clone(), text, before, changed));
                }
            }
            let deadline = Instant::now() + wait;
            let mut errors = Vec::new();
            for (uri, relative, text, before, changed) in &synced {
                let left = deadline.saturating_duration_since(Instant::now());
                if *changed && !left.is_zero() {
                    client.await_diagnostics(uri, *before, left)?;
                }
                for item in client.current(uri) {
                    if severity(&item) == 1 {
                        errors.push(describe_diagnostic(relative, &item, Some(text)));
                    }
                }
            }
            Ok(errors)
        });
        match outcome {
            Ok(errors) if errors.is_empty() => {
                Some("\nThe language server reports no errors in the changed files.".into())
            }
            Ok(errors) => {
                let total = errors.len();
                let shown: Vec<String> = errors.into_iter().take(MAX_LISTED / 4).collect();
                Some(format!(
                    "\nThe language server now reports {total} error(s) in the changed files:\n{}{}",
                    shown.join("\n"),
                    if total > MAX_LISTED / 4 { "\n…" } else { "" }
                ))
            }
            Err(_) => None,
        }
    }

    /// Every problem the running servers report, errors first.
    pub(crate) fn everything(
        &mut self,
        root: &Path,
        language: Option<&str>,
        all: bool,
        cancel: Option<Arc<AtomicBool>>,
    ) -> String {
        // Only servers already running have anything to report, and only a
        // free one is looked at: a client checked out to another call is
        // noted as busy rather than waited on, so one slow exchange never
        // holds up the report.
        let languages: Vec<String> = {
            let inner = lock(&self.inner);
            inner
                .slots
                .iter()
                .filter(|(name, slot)| {
                    language.is_none_or(|wanted| wanted == name.as_str())
                        && (slot.client.is_some() || slot.checked_out || slot.starting)
                })
                .map(|(name, _)| name.clone())
                .collect()
        };
        let mut lines = Vec::new();
        let mut running = 0;
        let mut busy = 0;
        for name in languages {
            let Some(mut client) = self.try_checkout(&name) else {
                busy += 1;
                running += 1;
                continue;
            };
            running += 1;
            client.cancel = cancel.clone();
            let _ = client.refresh_open();
            let _ = client.pump(Instant::now() + Duration::from_millis(300), |_| false);
            for (uri, published) in &client.diagnostics {
                let Some(path) = uri_to_path(uri) else {
                    continue;
                };
                let real = path.canonicalize().unwrap_or(path);
                let Ok(inside) = real.strip_prefix(root) else {
                    continue;
                };
                let relative = inside
                    .components()
                    .map(|component| component.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                if !visible(root, &relative) {
                    continue;
                }
                let text = crate::text::read_text(&real);
                for item in &published.items {
                    if all || severity(item) <= 2 {
                        lines.push((
                            severity(item),
                            describe_diagnostic(&relative, item, text.as_deref()),
                        ));
                    }
                }
            }
            self.release(&name, client);
        }
        if running == 0 {
            return "No language server is running in this conversation yet. Pass a path to check a file (that starts its language server).".into();
        }
        if lines.is_empty() {
            let mut message = "No problems reported in the files the language servers have looked at. (Servers report on files they have opened; pass a path to check a particular file.)".to_owned();
            if busy > 0 {
                message.push_str(&format!(
                    " {busy} server(s) are answering another call and were not looked at."
                ));
            }
            return message;
        }
        lines.sort();
        let total = lines.len();
        let shown: Vec<String> = lines
            .into_iter()
            .take(MAX_LISTED)
            .map(|(_, line)| line)
            .collect();
        let mut message = format!(
            "{total} problem(s):
{}{}",
            shown.join(
                "
"
            ),
            if total > MAX_LISTED {
                format!(
                    "
… {} more",
                    total - MAX_LISTED
                )
            } else {
                String::new()
            }
        );
        if busy > 0 {
            message.push_str(&format!(
                "
({busy} server(s) are answering another call and were not looked at.)"
            ));
        }
        message
    }
}

impl Manager {
    /// The language whose server should judge an edit to `path`, if any may.
    /// Only a server the person already allowed in this conversation is used:
    /// an edit never prompts for one.
    pub(crate) fn judged_by(&self, path: &Path) -> Option<Spec> {
        let inner = lock(&self.inner);
        if !inner.config.enabled || !inner.config.diagnostics_on_edit {
            return None;
        }
        let spec = inner.config.spec_for_path(path)?;
        let slot = inner.slots.get(&spec.language)?;
        (spec.enabled && slot.approved).then(|| spec.clone())
    }

    /// Before an edit: what the server says about the file now.
    pub fn before_edit(
        &mut self,
        path: &Path,
        root: &Path,
        proxy: Option<SocketAddr>,
        cancel: Option<Arc<AtomicBool>>,
    ) -> Option<Baseline> {
        let spec = self.judged_by(path)?;
        self.start_reaper();
        let wait = lock(&self.inner).config.diagnostics_wait;
        self.with_client(&spec, root, proxy, cancel, &mut |client| {
            let mut items = Vec::new();
            if path.exists() {
                let uri = normal_uri(&path_to_uri(path));
                let before = client
                    .diagnostics
                    .get(&uri)
                    .map_or(0, |published| published.seq);
                let had = client.diagnostics.contains_key(&uri);
                let (uri, _, changed) = client.sync(path, &spec)?;
                client.settle(wait)?;
                if changed || !had {
                    client.await_diagnostics(&uri, before, wait / 2)?;
                }
                items = client.current(&uri);
            }
            let others = client
                .diagnostics
                .iter()
                .map(|(uri, published)| (uri.clone(), published.items.clone()))
                .collect();
            Ok(Baseline {
                language: spec.language.clone(),
                items,
                others,
            })
        })
        .ok()
    }

    /// After an edit: the problems it introduced, as text for the model and as data for the host.
    pub fn after_edit(
        &mut self,
        path: &Path,
        relative: &str,
        root: &Path,
        proxy: Option<SocketAddr>,
        baseline: Baseline,
        cancel: Option<Arc<AtomicBool>>,
    ) -> Option<(String, Value)> {
        let (spec, wait) = {
            let inner = lock(&self.inner);
            (
                inner.config.spec(&baseline.language).cloned()?,
                inner.config.diagnostics_wait,
            )
        };
        let outcome = self.with_client(&spec, root, proxy, cancel, &mut |client| {
            let uri = normal_uri(&path_to_uri(path));
            let before = client
                .diagnostics
                .get(&uri)
                .map_or(0, |published| published.seq);
            let (uri, text, _) = client.sync(path, &spec)?;
            client.save(&uri, &text)?;
            let reported = client.await_diagnostics(&uri, before, wait)?;
            let after = client.current(&uri);
            let fresh: Vec<Value> = introduced(&baseline.items, &after)
                .into_iter()
                .filter(|item| severity(item) <= 2)
                .collect();
            let mut lines: Vec<String> = fresh
                .iter()
                .take(20)
                .map(|item| describe_diagnostic(relative, item, Some(&text)))
                .collect();
            // Problems the edit caused elsewhere: errors only, in files the server is watching.
            let mut elsewhere = Vec::new();
            for (other, published) in &client.diagnostics {
                if *other == uri {
                    continue;
                }
                let old = baseline.others.get(other).cloned().unwrap_or_default();
                let new: Vec<Value> = introduced(&old, &published.items)
                    .into_iter()
                    .filter(|item| severity(item) == 1)
                    .collect();
                if new.is_empty() {
                    continue;
                }
                let Some(other_path) = uri_to_path(other) else {
                    continue;
                };
                let real = other_path.canonicalize().unwrap_or(other_path);
                let Ok(inside) = real.strip_prefix(root) else {
                    continue;
                };
                let other_relative = inside
                    .components()
                    .map(|component| component.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                if !visible(root, &other_relative) {
                    continue;
                }
                let other_text = crate::text::read_text(&real);
                for item in new.iter().take(10) {
                    elsewhere.push(describe_diagnostic(
                        &other_relative,
                        item,
                        other_text.as_deref(),
                    ));
                }
            }
            elsewhere.truncate(10);
            let remaining = after.iter().filter(|item| severity(item) <= 2).count();
            Ok((
                reported,
                fresh.len(),
                lines.split_off(0),
                elsewhere,
                remaining,
                client.command.clone(),
            ))
        });
        let (reported, count, lines, elsewhere, remaining, command) = match outcome {
            Ok(found) => found,
            Err(error) => {
                return Some((
                    format!(
                        "\n[diagnostics] the language server could not check this edit: {error}"
                    ),
                    json!({ "error": error }),
                ))
            }
        };
        let server = program_of(&command);
        if !reported {
            return Some((
                format!(
                    "\n[diagnostics] {server} had not reported on this file within {:.1} s; call diagnostics with this path to check it.",
                    wait.as_secs_f32()
                ),
                json!({ "server": server, "timedOut": true }),
            ));
        }
        let mut text = if count == 0 {
            format!("\n[diagnostics] {server}: no new errors or warnings in this file")
        } else {
            format!(
                "\n[diagnostics] {server}: this edit introduced {count} problem(s) in this file:\n{}",
                lines.join("\n")
            )
        };
        if count == 0 && remaining > 0 {
            text.push_str(&format!(" ({remaining} reported before the edit remain)"));
        }
        if !elsewhere.is_empty() {
            text.push_str(&format!(
                "\n[diagnostics] new errors in other files:\n{}",
                elsewhere.join("\n")
            ));
        }
        Some((
            text,
            json!({ "server": server, "introduced": count, "remaining": remaining, "elsewhere": elsewhere.len() }),
        ))
    }

    /// A file was deleted: the server forgets it. The close is queued onto
    /// every language's slot rather than written to the server here, so a
    /// deletion never waits on a server — not even for one pipe write. It is
    /// applied before the client's next use; a server that restarts meanwhile
    /// never knew the file.
    pub fn forget(&mut self, path: &Path) {
        let uri = normal_uri(&path_to_uri(path));
        let mut inner = lock(&self.inner);
        for slot in inner.slots.values_mut() {
            if slot.client.is_some() || slot.checked_out || slot.starting {
                slot.pending_close.push(uri.clone());
            }
        }
    }

    /// Every language server this core knows: installed or not, running or not, and why.
    pub fn status(&self, root: &Path) -> Value {
        let mut inner = lock(&self.inner);
        let enabled = inner.config.enabled;
        let config = inner.config.clone();
        let servers: Vec<Value> = config
            .specs
            .iter()
            .map(|spec| {
                let slot = inner.slots.entry(spec.language.clone()).or_default();
                let found = pick_command(spec, root);
                let program = found
                    .as_ref()
                    .ok()
                    .and_then(|command| locate(command, root).ok())
                    .map(|path| path.to_string_lossy().into_owned());
                let recent = slot
                    .crashes
                    .iter()
                    .filter(|at| at.elapsed() < CRASH_WINDOW)
                    .count();
                let mut entry = json!({
                    "language": spec.language,
                    "label": spec.label,
                    "extensions": spec.extensions,
                    "commands": spec.commands,
                    "enabled": enabled && spec.enabled,
                    "installed": found.is_ok(),
                    "approved": slot.approved,
                    "restarts": slot.restarts,
                });
                let state = if !(enabled && spec.enabled) {
                    "disabled"
                } else if slot.checked_out {
                    // Serving a call right now; its details are with the worker.
                    "running"
                } else if slot.starting {
                    "starting"
                } else if let Some(client) = slot.client.as_mut() {
                    if !client.alive() {
                        "crashed"
                    } else {
                        let _ = client.drain();
                        entry["uptimeSeconds"] = json!(client.started.elapsed().as_secs());
                        entry["idleSeconds"] = json!(client.last_used.elapsed().as_secs());
                        entry["openFiles"] = json!(client.documents.len());
                        entry["command"] = json!(client.command);
                        if client.busy() {
                            "indexing"
                        } else {
                            "running"
                        }
                    }
                } else if recent >= MAX_CRASHES {
                    "failed"
                } else if found.is_err() {
                    "missing"
                } else if slot.idled {
                    "idle"
                } else {
                    "available"
                };
                entry["state"] = json!(state);
                if let Some(program) = program {
                    entry["program"] = json!(program);
                }
                if let Err(problem) = &found {
                    entry["problem"] = json!(problem);
                }
                if let Some(error) = &slot.last_error {
                    entry["lastError"] = json!(error);
                }
                entry
            })
            .collect();
        json!({
            "enabled": enabled,
            "diagnosticsOnEdit": config.diagnostics_on_edit,
            "diagnosticsWaitMs": config.diagnostics_wait.as_millis() as u64,
            "idleSeconds": config.idle.as_secs(),
            "servers": servers,
        })
    }
}
