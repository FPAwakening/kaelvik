//! Runs one approved command with a deadline, bounded output, and no
//! processes left behind when it is cut short.

use std::io::{Read, Write};
use std::net::SocketAddr;
use std::path::Path;
use std::process::{Child, Stdio};
use std::time::{Duration, Instant};

#[cfg(unix)]
mod process_group {
    #![allow(unsafe_code)]

    /// Sends SIGKILL to the process group whose id is the shell's process id.
    pub fn kill_group(pid: u32) -> bool {
        // SAFETY: the signal number is valid and the process group id is only
        // a numeric target; no memory is shared with the callee. If the group
        // has already gone the call simply fails.
        unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) == 0 }
    }

    /// Sends SIGKILL to the shell itself when its group is already gone.
    pub fn kill_process(pid: u32) -> bool {
        // SAFETY: as above; signalling an already finished process simply fails.
        unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) == 0 }
    }
}

#[cfg(windows)]
mod terminate_handle {
    #![allow(unsafe_code)]

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};

    /// A termination handle opened while the command is known to be alive, so
    /// a later stop cannot land on an unrelated process that reused the pid.
    pub struct Process(HANDLE);

    impl Process {
        pub fn open(pid: u32) -> Option<Self> {
            // SAFETY: the access mask and pid are plain values; the returned
            // handle is checked before being stored and is closed in Drop.
            let handle = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
            if handle.is_null() {
                None
            } else {
                Some(Self(handle))
            }
        }

        pub fn terminate(&self) {
            // SAFETY: the handle is open for the lifetime of this value and
            // termination of an already exited process is a harmless failure.
            unsafe {
                TerminateProcess(self.0, 1);
            }
        }
    }

    impl Drop for Process {
        fn drop(&mut self) {
            // SAFETY: this handle came from OpenProcess and is closed exactly once.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

pub(crate) const MAX_OUTPUT_BYTES: u64 = 64 * 1024;
/// Marks where output was cut off.
pub const TRUNCATED: &str = "…";
pub const DEFAULT_TIMEOUT_SECS: u64 = 120;
pub const MAX_TIMEOUT_SECS: u64 = 3600;

/// Which command interpreter a Windows command asked for. `Cmd` is also the
/// platform default name everywhere else; Unix rejects the other two.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum ShellKind {
    #[default]
    Cmd,
    Pwsh,
    Sh,
}

impl ShellKind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Cmd => "cmd",
            Self::Pwsh => "pwsh",
            Self::Sh => "sh",
        }
    }

    /// The interpreter that really runs the command on this platform, for
    /// approval cards and audit: Unix always runs `sh -c`, so the default
    /// there is reported as `sh`, not as the Windows-only `cmd`.
    pub fn label(self) -> &'static str {
        if cfg!(windows) {
            self.name()
        } else {
            "sh"
        }
    }

    /// The interpreter a persistent session runs for this kind: `pwsh` runs
    /// PowerShell anywhere; anything else is `cmd` on Windows and `sh`
    /// elsewhere.
    pub fn session_label(self) -> &'static str {
        if matches!(self, Self::Pwsh) {
            "pwsh"
        } else if cfg!(windows) {
            "cmd"
        } else {
            "sh"
        }
    }

    pub fn parse(text: Option<&str>) -> Result<Self, String> {
        match text {
            None | Some("cmd") => Ok(Self::Cmd),
            Some("pwsh") => Ok(Self::Pwsh),
            Some("sh") => Ok(Self::Sh),
            Some(_) => Err("shell must be one of: cmd, pwsh, sh".into()),
        }
    }
}

mod pty;
mod spawn;
#[cfg(windows)]
pub(crate) use spawn::base_environment;
#[cfg(windows)]
pub use spawn::command_line;
pub use spawn::network_enforced;
#[cfg(unix)]
pub(crate) use spawn::scrub_environment;
#[cfg(windows)]
use spawn::{kill_tree, label_low, shell_command};
#[cfg(not(windows))]
use spawn::{kill_tree, shell_command};

/// Command output is UTF-8 on most systems, but a localized Windows
/// program (cmd.exe included) writes its messages in the machine's ANSI
/// code page. Decode as UTF-8 first, and only where the bytes prove not
/// to be UTF-8 fall back to GB18030, the code page a Chinese Windows uses.
fn decode(bytes: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_owned();
    }
    #[cfg(windows)]
    if let Some(text) = decode_gb18030(bytes) {
        return text;
    }
    String::from_utf8_lossy(bytes).into_owned()
}

#[cfg(windows)]
fn decode_gb18030(bytes: &[u8]) -> Option<String> {
    let (text, _) = encoding::decode(bytes, encoding::DecoderTrap::Strict, encoding::all::GB18030);
    text.ok()
}

/// Removes what a real terminal adds that is presentation, not output:
/// ANSI control sequences (cursor moves, mode switches, the OSC title) and
/// carriage returns. The command's own echo and the sentinel line stay —
/// `find_marker` only ever matches the echoed sentinel's expanded output.
fn strip_terminal(text: &str) -> String {
    let mut cleaned = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(ch) = chars.next() {
        if ch != '\u{1b}' {
            if ch != '\r' {
                cleaned.push(ch);
            }
            continue;
        }
        match chars.next() {
            Some('[') => {
                // CSI: parameters and intermediates end at 0x40..=0x7E.
                for c in chars.by_ref() {
                    if ('\u{40}'..='\u{7e}').contains(&c) {
                        break;
                    }
                }
            }
            Some(']') => {
                // OSC: ends at BEL or ESC backslash.
                let mut escaped = false;
                for c in chars.by_ref() {
                    if c == '\u{7}' || (escaped && c == '\\') {
                        break;
                    }
                    escaped = c == '\u{1b}';
                }
            }
            // Any other two-byte escape is dropped with its introducer.
            _ => {}
        }
    }
    cleaned
}

/// Runs `command` in `root`. With `proxy`, the command's traffic is pointed
/// at it, and where the operating system allows, any other route is closed.
#[cfg(test)]
pub fn run(
    root: &Path,
    command: &str,
    timeout: Duration,
    proxy: Option<SocketAddr>,
    environment: &[(String, String)],
) -> Result<String, String> {
    run_in(root, command, ShellKind::Cmd, timeout, proxy, environment)
}

/// As `run`, with an explicit Windows command interpreter.
pub fn run_in(
    root: &Path,
    command: &str,
    kind: ShellKind,
    timeout: Duration,
    proxy: Option<SocketAddr>,
    environment: &[(String, String)],
) -> Result<String, String> {
    Ok(Running::start_in(
        root,
        command,
        kind,
        timeout,
        proxy,
        environment,
        MAX_OUTPUT_BYTES,
    )?
    .wait(&std::sync::atomic::AtomicBool::new(false)))
}

/// How the process ended, as far as the command's output is concerned.
enum Exit {
    Code(i32),
    Signal,
}

impl Exit {
    fn describe(&self) -> String {
        match self {
            Self::Code(code) => format!("exit code {code}"),
            Self::Signal => "terminated by a signal".to_owned(),
        }
    }
}

/// A Windows command is either in the long-standing job/low-integrity path or
/// in an MXC process container. The latter already owns tree cleanup.
#[cfg(windows)]
enum WindowsProcess {
    Plain {
        child: Child,
        job: Option<crate::job::Job>,
        contained: bool,
    },
    /// The session interpreter on a pseudo-console: confined exactly like
    /// `Plain`, but its standard handles are the console's, not our pipes —
    /// which is what lets a foreground command be interrupted in place.
    Pty(pty::PtyProcess),
    Mxc(mxc_sdk::v1::MxcProcess),
}

/// A command that has been started, confined, and not yet waited for.
struct Started {
    #[cfg(windows)]
    process: WindowsProcess,
    #[cfg(not(windows))]
    child: Child,
}

impl Started {
    #[cfg(windows)]
    fn take_stdout(&mut self) -> Option<Box<dyn Read + Send>> {
        match &mut self.process {
            WindowsProcess::Plain { child, .. } => child
                .stdout
                .take()
                .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
            // A pseudo-console process has no stdio pipes; the terminal's
            // own ends carry input and output.
            WindowsProcess::Pty(_) => None,
            WindowsProcess::Mxc(process) => process.take_stdout(),
        }
    }

    #[cfg(not(windows))]
    fn take_stdout(&mut self) -> Option<Box<dyn Read + Send>> {
        self.child
            .stdout
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>)
    }

    #[cfg(windows)]
    fn take_stdin(&mut self) -> Option<Box<dyn Write + Send>> {
        match &mut self.process {
            WindowsProcess::Plain { child, .. } => child
                .stdin
                .take()
                .map(|pipe| Box::new(pipe) as Box<dyn Write + Send>),
            WindowsProcess::Pty(_) => None,
            WindowsProcess::Mxc(process) => process.take_stdin(),
        }
    }

    #[cfg(not(windows))]
    fn take_stdin(&mut self) -> Option<Box<dyn Write + Send>> {
        self.child
            .stdin
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Write + Send>)
    }

    #[cfg(windows)]
    fn take_stderr(&mut self) -> Option<Box<dyn Read + Send>> {
        match &mut self.process {
            WindowsProcess::Plain { child, .. } => child
                .stderr
                .take()
                .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
            WindowsProcess::Pty(_) => None,
            WindowsProcess::Mxc(process) => process.take_stderr(),
        }
    }

    #[cfg(not(windows))]
    fn take_stderr(&mut self) -> Option<Box<dyn Read + Send>> {
        self.child
            .stderr
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>)
    }

    #[cfg(windows)]
    fn try_wait(&mut self) -> std::io::Result<Option<Exit>> {
        match &mut self.process {
            WindowsProcess::Plain { child, .. } => {
                Ok(child.try_wait()?.map(|status| match status.code() {
                    Some(code) => Exit::Code(code),
                    None => Exit::Signal,
                }))
            }
            WindowsProcess::Pty(process) => Ok(process.try_wait()?.map(Exit::Code)),
            WindowsProcess::Mxc(process) => Ok(process.try_wait()?.map(Exit::Code)),
        }
    }

    #[cfg(not(windows))]
    fn try_wait(&mut self) -> std::io::Result<Option<Exit>> {
        Ok(self.child.try_wait()?.map(|status| match status.code() {
            Some(code) => Exit::Code(code),
            None => Exit::Signal,
        }))
    }

    /// Blocks until the root process ends. Tree cleanup is deliberately not
    /// part of this wait: the owner calls `stop` afterwards in every outcome.
    #[cfg(windows)]
    fn wait_blocking(&mut self) -> Result<Exit, String> {
        match &mut self.process {
            WindowsProcess::Plain { child, .. } => child
                .wait()
                .map(|status| match status.code() {
                    Some(code) => Exit::Code(code),
                    None => Exit::Signal,
                })
                .map_err(|error| error.to_string()),
            WindowsProcess::Pty(process) => process
                .wait_blocking()
                .map(Exit::Code)
                .map_err(|error| error.to_string()),
            WindowsProcess::Mxc(process) => match process.wait() {
                Ok(mxc_sdk::v1::WaitResult::Exited(code)) => Ok(Exit::Code(code)),
                Ok(mxc_sdk::v1::WaitResult::TimedOut) => {
                    Err("the confined command's own wait timed out".to_owned())
                }
                Err(error) => Err(error.to_string()),
            },
        }
    }

    /// Blocks until the root process ends. Tree cleanup is deliberately not
    /// part of this wait: the owner calls `stop` afterwards in every outcome.
    #[cfg(not(windows))]
    fn wait_blocking(&mut self) -> Result<Exit, String> {
        self.child
            .wait()
            .map(|status| match status.code() {
                Some(code) => Exit::Code(code),
                None => Exit::Signal,
            })
            .map_err(|error| error.to_string())
    }

    /// The root process id, used only to interrupt the blocking wait.
    fn id(&self) -> u32 {
        #[cfg(windows)]
        match &self.process {
            WindowsProcess::Plain { child, .. } => child.id(),
            WindowsProcess::Pty(process) => process.id(),
            WindowsProcess::Mxc(process) => process.id(),
        }
        #[cfg(not(windows))]
        self.child.id()
    }

    /// Stops the command and everything it started, and reaps it.
    fn stop(&mut self) {
        #[cfg(windows)]
        match &mut self.process {
            WindowsProcess::Plain {
                child,
                job,
                contained,
            } => {
                match job {
                    Some(job) if *contained => job.terminate(),
                    _ => kill_tree(child),
                }
                let _ = child.wait();
            }
            WindowsProcess::Pty(process) => process.stop(),
            WindowsProcess::Mxc(process) => {
                let _ = process.kill();
                let _ = process.wait();
            }
        }
        #[cfg(not(windows))]
        {
            kill_tree(&mut self.child);
            let _ = self.child.wait();
        }
    }
}

/// The directories linked to each workspace root (ADR 0092), as the core
/// registered them when it started. A confined command started in that root
/// may write there as well; a command started anywhere else — a narrowed MCP
/// server, a subagent's worktree — finds nothing here and keeps to its root.
static LINKED: std::sync::Mutex<Vec<(std::path::PathBuf, Vec<std::path::PathBuf>)>> =
    std::sync::Mutex::new(Vec::new());

/// Registers `extra` as writable for commands started in `root`. Called once
/// per workspace as the core starts: the set does not change under a running
/// conversation.
pub fn link(root: &Path, extra: &[std::path::PathBuf]) {
    let key = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let dirs = extra
        .iter()
        .filter_map(|dir| std::fs::canonicalize(dir).ok())
        .collect();
    if let Ok(mut linked) = LINKED.lock() {
        linked.retain(|(known, _)| known != &key);
        linked.push((key, dirs));
    }
}

/// The directories linked to `root`, canonical; empty for any other directory.
pub(crate) fn linked(root: &Path) -> Vec<std::path::PathBuf> {
    let key = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    LINKED
        .lock()
        .ok()
        .and_then(|linked| {
            linked
                .iter()
                .find(|(known, _)| known == &key)
                .map(|(_, dirs)| dirs.clone())
        })
        .unwrap_or_default()
}

/// Starts `command` in `root` under the same confinement whether it will be
/// waited for or left running: pointed at the proxy, and on Windows unable
/// to write outside the workspace before it runs a single instruction.
fn start(
    root: &Path,
    command: &str,
    kind: ShellKind,
    proxy: Option<SocketAddr>,
    environment: &[(String, String)],
    stdin: bool,
) -> Result<Started, String> {
    #[cfg(not(windows))]
    if kind != ShellKind::Cmd {
        return Err("the shell field is only supported on Windows".into());
    }
    #[cfg(windows)]
    if crate::mxc::available() {
        // ProcessContainer is the primary Windows confinement whenever the
        // host can service it, whether the network policy is open or proxied.
        // Once the host probe said it is available, a failure to create this
        // command's container is fatal rather than a silent fall back to the
        // low-integrity path.
        return crate::mxc::start(root, command, kind, proxy, environment).map(|process| Started {
            process: WindowsProcess::Mxc(process),
        });
    }
    #[cfg(target_os = "linux")]
    if let Some(proxy) = proxy {
        if crate::linux::network_enforcement_required() {
            // The bridge supplies the in-namespace proxy address itself. If the
            // probe passed but this command cannot be placed in the shared
            // namespace, the command fails rather than silently dropping to the
            // advisory path.
            return crate::linux::start_networked(root, command, environment, stdin)
                .map(|child| Started { child });
        }
        // Network enforcement may be unavailable while the filesystem runner
        // still works (for example where unprivileged user namespaces are
        // disabled). Keep the write boundary even on the advisory network path.
        let mut proxied = environment.to_vec();
        let address = format!("http://{proxy}");
        for name in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
        ] {
            proxied.push((name.to_owned(), address.clone()));
        }
        proxied.push(("NO_PROXY".to_owned(), "localhost,127.0.0.1,::1".to_owned()));
        proxied.push(("no_proxy".to_owned(), "localhost,127.0.0.1,::1".to_owned()));
        proxied.push(("NODE_USE_ENV_PROXY".to_owned(), "1".to_owned()));
        if let Some(child) = crate::linux::start_open(root, command, &proxied, stdin)? {
            return Ok(Started { child });
        }
    }
    #[cfg(target_os = "linux")]
    if proxy.is_none() {
        if let Some(child) = crate::linux::start_open(root, command, environment, stdin)? {
            return Ok(Started { child });
        }
    }
    start_plain(root, command, kind, proxy, environment, stdin)
}

/// The answer of a spawn path that cannot keep paths unreadable when the host
/// named some in `KAELVIK_DENY_READ`: refusing the command. Those paths are the
/// control plane's own state during an unattended task; a command that could
/// read them is worse than a command that does not run.
fn read_denial_unavailable(denied: &[String]) -> Result<(), String> {
    if denied.is_empty() {
        return Ok(());
    }
    Err("this host cannot keep the paths its operator denied unreadable for this kind of command, so it was not run".into())
}

/// The plain fallback spawn: an ordinary child process pointed at the proxy,
/// still workspace-confined on Windows via the job and integrity label. Used
/// directly only when a confined backend cannot serve the request at all —
/// today, a session whose container pipe does not carry standard input.
fn start_plain(
    root: &Path,
    command: &str,
    kind: ShellKind,
    proxy: Option<SocketAddr>,
    environment: &[(String, String)],
    stdin: bool,
) -> Result<Started, String> {
    // This spawn hides nothing from reading except under the macOS sandbox, so
    // when the host named paths that must stay unreadable it does not run at all.
    if !cfg!(target_os = "macos") || !Path::new("/usr/bin/sandbox-exec").exists() {
        read_denial_unavailable(&crate::policy::extra_denied_reads())?;
    }
    let mut process = shell_command(root, command, kind, proxy.is_some() && network_enforced());
    for (name, value) in environment {
        process.env(name, value);
    }
    if let Some(proxy) = proxy {
        let address = format!("http://{proxy}");
        for name in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
        ] {
            process.env(name, &address);
        }
        process
            .env("NO_PROXY", "localhost,127.0.0.1,::1")
            .env("no_proxy", "localhost,127.0.0.1,::1")
            // Node's own HTTP client only honours the variables when told to.
            .env("NODE_USE_ENV_PROXY", "1");
    }
    process
        .current_dir(root)
        .stdin(if stdin { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    let job = crate::job::Job::new();
    // Only the Windows path below ever needs to stop it again.
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut child = process.spawn().map_err(|error| error.to_string())?;
    #[cfg(windows)]
    let contained = job.as_ref().is_some_and(|job| job.adopt(&child));
    #[cfg(windows)]
    {
        // Fails closed: a command that cannot be confined is not run at all.
        let confined = label_low(root) && crate::job::lower_integrity(&child);
        // Linked directories are labelled the same way, best effort: one that
        // cannot be labelled (a network drive, say) stays read-only to the
        // command rather than stopping every command in the project.
        for dir in linked(root) {
            let _ = label_low(&dir);
        }
        if !confined {
            let _ = child.kill();
            let _ = child.wait();
            return Err(
                "the command could not be confined to the workspace, so it was not run".into(),
            );
        }
        crate::job::resume(&child);
    }
    Ok(Started {
        #[cfg(windows)]
        process: WindowsProcess::Plain {
            child,
            job,
            contained,
        },
        #[cfg(not(windows))]
        child,
    })
}

/// How much of a background command's output is kept: the most recent part.
const MAX_TAIL_BYTES: usize = 256 * 1024;

/// The recent output of a background command, and how much has scrolled away.
#[derive(Default)]
struct Tail {
    bytes: std::collections::VecDeque<u8>,
    /// How many bytes have been dropped from the front.
    dropped: u64,
}

/// A command left running: a development server, a watcher, a long build.
/// It is confined exactly as a waited-for command is, and it is stopped,
/// with everything it started, when this value is dropped.
pub struct Background {
    started: Started,
    tail: std::sync::Arc<std::sync::Mutex<Tail>>,
    /// How far the output has been handed out, counted from the very start.
    read: u64,
    pub command: String,
    pub since: Instant,
    exit: Option<String>,
}

impl Background {
    #[cfg(test)]
    pub fn start(root: &Path, command: &str, proxy: Option<SocketAddr>) -> Result<Self, String> {
        Self::start_in(root, command, ShellKind::Cmd, proxy)
    }

    pub fn start_in(
        root: &Path,
        command: &str,
        kind: ShellKind,
        proxy: Option<SocketAddr>,
    ) -> Result<Self, String> {
        let mut started = start(root, command, kind, proxy, &[], false)?;
        let tail = std::sync::Arc::new(std::sync::Mutex::new(Tail::default()));
        for pipe in [started.take_stdout(), started.take_stderr()]
            .into_iter()
            .flatten()
        {
            let tail = tail.clone();
            std::thread::spawn(move || {
                let mut pipe = pipe;
                let mut chunk = [0u8; 8192];
                while let Ok(count @ 1..) = pipe.read(&mut chunk) {
                    let Ok(mut tail) = tail.lock() else { break };
                    tail.bytes.extend(&chunk[..count]);
                    let over = tail.bytes.len().saturating_sub(MAX_TAIL_BYTES);
                    tail.bytes.drain(..over);
                    tail.dropped += over as u64;
                }
            });
        }
        Ok(Self {
            started,
            tail,
            read: 0,
            command: command.to_owned(),
            since: Instant::now(),
            exit: None,
        })
    }

    /// How it ended, once it has: "exit code 0", or that a signal ended it.
    pub fn exit(&mut self) -> Option<&str> {
        if self.exit.is_none() {
            if let Ok(Some(exit)) = self.started.try_wait() {
                self.exit = Some(exit.describe());
                // Give the readers a moment to take what was still in the pipes.
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        self.exit.as_deref()
    }

    /// The output produced since the last call, with a note if some of it
    /// scrolled away unread.
    pub fn take_output(&mut self) -> String {
        let Ok(tail) = self.tail.lock() else {
            return String::new();
        };
        let end = tail.dropped + tail.bytes.len() as u64;
        let from = self.read.max(tail.dropped);
        let lost = from - self.read;
        let fresh: Vec<u8> = tail
            .bytes
            .iter()
            .skip((from - tail.dropped) as usize)
            .copied()
            .collect();
        self.read = end;
        let text = decode(&fresh);
        if lost > 0 {
            format!("{TRUNCATED} {lost} bytes of earlier output were not kept\n{text}")
        } else {
            text
        }
    }

    /// The newest output, at most `limit` bytes, without marking it read: for
    /// the person watching, so the agent still gets everything new from
    /// `take_output`.
    pub fn peek_output(&self, limit: usize) -> String {
        let Ok(tail) = self.tail.lock() else {
            return String::new();
        };
        let skip = tail.bytes.len().saturating_sub(limit);
        let shown: Vec<u8> = tail.bytes.iter().skip(skip).copied().collect();
        let text = decode(&shown);
        if skip > 0 || tail.dropped > 0 {
            format!("{TRUNCATED} only the newest output is shown\n{text}")
        } else {
            text
        }
    }

    pub fn stop(&mut self) {
        self.started.stop();
        if self.exit.is_none() {
            self.exit = Some("stopped".to_owned());
        }
    }
}

impl Drop for Background {
    fn drop(&mut self) {
        self.started.stop();
    }
}

/// A long-lived program the core talks to over its standard input and output:
/// a language server. It is started and confined exactly as a command is —
/// pointed at the proxy, unable to write outside the workspace where the
/// platform enforces that — and stopped with everything it started when this
/// value is dropped. Standard error keeps only its most recent part.
pub struct Piped {
    started: Started,
    pub stdin: Option<Box<dyn Write + Send>>,
    pub stdout: Option<Box<dyn Read + Send>>,
    stderr: std::sync::Arc<std::sync::Mutex<Tail>>,
    exit: Option<String>,
}

impl Piped {
    pub fn start(
        root: &Path,
        command: &str,
        proxy: Option<SocketAddr>,
        environment: &[(String, String)],
    ) -> Result<Self, String> {
        let mut started = start(root, command, ShellKind::Cmd, proxy, environment, true)?;
        let stdin = started.take_stdin();
        let stdout = started.take_stdout();
        if stdin.is_none() || stdout.is_none() {
            started.stop();
            return Err("the program's standard input or output could not be connected".into());
        }
        let stderr = std::sync::Arc::new(std::sync::Mutex::new(Tail::default()));
        if let Some(pipe) = started.take_stderr() {
            let tail = stderr.clone();
            std::thread::spawn(move || {
                let mut pipe = pipe;
                let mut chunk = [0u8; 4096];
                while let Ok(count @ 1..) = pipe.read(&mut chunk) {
                    let Ok(mut tail) = tail.lock() else { break };
                    tail.bytes.extend(&chunk[..count]);
                    let over = tail.bytes.len().saturating_sub(16 * 1024);
                    tail.bytes.drain(..over);
                    tail.dropped += over as u64;
                }
            });
        }
        Ok(Self {
            started,
            stdin,
            stdout,
            stderr,
            exit: None,
        })
    }

    /// How it ended, once it has.
    pub fn exit(&mut self) -> Option<&str> {
        if self.exit.is_none() {
            if let Ok(Some(exit)) = self.started.try_wait() {
                self.exit = Some(exit.describe());
            }
        }
        self.exit.as_deref()
    }

    /// The last thing it printed on standard error, for saying why it failed.
    pub fn last_error(&self, limit: usize) -> String {
        let Ok(tail) = self.stderr.lock() else {
            return String::new();
        };
        let skip = tail.bytes.len().saturating_sub(limit);
        let shown: Vec<u8> = tail.bytes.iter().skip(skip).copied().collect();
        decode(&shown).trim().to_owned()
    }
}

impl Drop for Piped {
    fn drop(&mut self) {
        self.stdin = None;
        self.started.stop();
    }
}

/// A long-lived interpreter — `cmd /Q` on Windows, `sh` elsewhere — confined
/// exactly as a command is, whose working directory and variables survive
/// across calls. Commands run in it are ended by a unique sentinel line
/// rather than a process exit, so a command that reads standard input simply
/// never reports done; timing out or cancelling one ends the whole session
/// (the tree is killed) and the next `open` starts fresh. ADR 0083.
pub struct Session {
    started: std::sync::Mutex<Started>,
    stdin: std::sync::Mutex<Box<dyn Write + Send>>,
    tail: std::sync::Arc<SessionTail>,
    kind: ShellKind,
    /// A real terminal behind the interpreter, where the platform gives
    /// one: its foreground command can then be interrupted without ending
    /// the session, and dropping it hangs the terminal up.
    terminal: Option<pty::Pty>,
    /// The keypress that submits a line on this session's input: a
    /// pseudo-console wants carriage return, a pipe wants newline.
    enter: &'static str,
}

struct SessionTail {
    tail: std::sync::Mutex<Tail>,
    woken: std::sync::Condvar,
    /// A reader reached the end of its pipe: the interpreter is gone.
    ended: std::sync::atomic::AtomicBool,
}

/// How one command run inside a `Session` came back.
#[derive(Debug)]
pub enum ExecEnd {
    /// The sentinel answered with an exit code; `output` is what the command
    /// printed, trimmed of the interpreter's own prompt noise.
    Ran { code: i64, output: String },
    /// The wait gave up (cancel or timeout), the foreground command was
    /// interrupted with the terminal's Ctrl+C semantics, and the interpreter
    /// answered the sentinel: the session is still alive. `output` opens
    /// with the reason and the exit code, and carries whatever the command
    /// printed.
    Interrupted { output: String },
    /// No sentinel within the timeout, a cancel, or the interpreter dying:
    /// the session was killed. `note` says which and that the session is gone.
    Ended(String),
}

impl Session {
    /// Opens a session and proves it answers before handing it back. A real
    /// terminal is tried first: on one, a cancelled or timed-out command can
    /// be interrupted and the session lives. Where the platform cannot give
    /// one — or the confined backend cannot carry it — the pipe protocol
    /// remains, and if that backend cannot carry standard input either a
    /// plain (still workspace-confined) spawn is retried.
    pub fn open(root: &Path, kind: ShellKind, proxy: Option<SocketAddr>) -> Result<Self, String> {
        type Attempt = fn(&Path, ShellKind, Option<SocketAddr>) -> Result<Session, String>;
        let attempts: [Attempt; 3] = [
            Self::open_pty,
            |root, kind, proxy| Self::open_in(root, kind, proxy, false),
            |root, kind, proxy| Self::open_in(root, kind, proxy, true),
        ];
        for attempt in attempts {
            if let Ok(session) = attempt(root, kind, proxy) {
                if session.probe() {
                    return Ok(session);
                }
            }
        }
        Err("the shell session started but did not answer".into())
    }

    /// The environment a session interpreter gets on its terminal: the same
    /// proxy variables every command gets, plus a quiet prompt — `PROMPT`
    /// silences cmd, `PS1` does the same for an interactive sh.
    #[cfg(any(windows, target_os = "macos"))]
    fn session_environment(proxy: Option<SocketAddr>) -> Vec<(String, String)> {
        let mut environment = vec![
            ("PROMPT".to_owned(), " ".to_owned()),
            ("PS1".to_owned(), String::new()),
        ];
        // The console session is spawned apart from `shell_command`, so it names
        // this itself: bare names never resolve in the agent-writable workspace.
        if cfg!(windows) {
            environment.push((
                "NoDefaultCurrentDirectoryInExePath".to_owned(),
                "1".to_owned(),
            ));
        }
        if let Some(proxy) = proxy {
            let address = format!("http://{proxy}");
            for name in [
                "HTTP_PROXY",
                "HTTPS_PROXY",
                "ALL_PROXY",
                "http_proxy",
                "https_proxy",
                "all_proxy",
            ] {
                environment.push((name.to_owned(), address.clone()));
            }
            environment.push(("NO_PROXY".to_owned(), "localhost,127.0.0.1,::1".to_owned()));
            environment.push(("no_proxy".to_owned(), "localhost,127.0.0.1,::1".to_owned()));
            // Node's own HTTP client only honours the variables when told to.
            environment.push(("NODE_USE_ENV_PROXY".to_owned(), "1".to_owned()));
        }
        environment
    }

    /// A session on a ConPTY console. ProcessContainer carries the network
    /// boundary and a console cannot be placed inside it, so on hosts that
    /// service that backend the session keeps the pipe protocol.
    #[cfg(windows)]
    fn open_pty(root: &Path, kind: ShellKind, proxy: Option<SocketAddr>) -> Result<Self, String> {
        if crate::mxc::available() {
            return Err("the container backend keeps the session on pipes".into());
        }
        // A console outside the container hides nothing from reading.
        read_denial_unavailable(&crate::policy::extra_denied_reads())?;
        let (terminal, child) = pty::open(root, kind, &Self::session_environment(proxy))?;
        Self::assemble(
            Started {
                process: WindowsProcess::Pty(child),
            },
            Some(terminal),
            kind,
            "\r",
        )
    }

    /// A session on an `openpty` pair, under the same seatbelt profile every
    /// command gets.
    #[cfg(target_os = "macos")]
    fn open_pty(root: &Path, kind: ShellKind, proxy: Option<SocketAddr>) -> Result<Self, String> {
        if !Path::new("/usr/bin/sandbox-exec").exists() {
            read_denial_unavailable(&crate::policy::extra_denied_reads())?;
        }
        let (terminal, child) = pty::open(
            root,
            kind,
            proxy.is_some() && network_enforced(),
            &Self::session_environment(proxy),
        )?;
        Self::assemble(Started { child }, Some(terminal), kind, "\n")
    }

    /// The Linux confinement places commands through the holder/runner
    /// protocol, which has no channel for a terminal; sessions stay on pipes.
    /// `pty::open` there always answers that way.
    #[cfg(all(unix, not(target_os = "macos")))]
    fn open_pty(root: &Path, kind: ShellKind, _proxy: Option<SocketAddr>) -> Result<Self, String> {
        pty::open(root, kind, false, &[]).and_then(|(terminal, child)| {
            Self::assemble(Started { child }, Some(terminal), kind, "\n")
        })
    }

    fn open_in(
        root: &Path,
        kind: ShellKind,
        proxy: Option<SocketAddr>,
        plain: bool,
    ) -> Result<Self, String> {
        // The session's own command is the interpreter itself, nested inside
        // the same `kind -c` wrapper every command gets: `cmd /c "cmd /Q"`,
        // `sh -c "exec sh"`, or PowerShell reading commands from its stdin.
        // Confinement, cwd and the tree kill are unchanged.
        #[cfg(windows)]
        let text = match kind {
            ShellKind::Pwsh => "pwsh.exe -NoLogo -NoProfile -",
            _ => "cmd /Q",
        };
        #[cfg(not(windows))]
        let text = match kind {
            ShellKind::Pwsh => "exec pwsh -NoLogo -NoProfile -",
            _ => "exec sh",
        };
        // A one-space prompt keeps the output nearly clean while cmd still
        // runs; non-interactive sh prints no prompt at all.
        let environment = [("PROMPT".to_owned(), " ".to_owned())];
        let started = if plain {
            start_plain(root, text, kind, proxy, &environment, true)?
        } else {
            start(root, text, kind, proxy, &environment, true)?
        };
        Self::assemble(started, None, kind, "\n")
    }

    /// Wires a started interpreter to a session: the terminal's ends when
    /// there is one, else the process's stdio pipes; a tail collecting all
    /// output on reader threads.
    fn assemble(
        mut started: Started,
        terminal: Option<pty::Pty>,
        kind: ShellKind,
        enter: &'static str,
    ) -> Result<Self, String> {
        let (stdin, outputs): (Box<dyn Write + Send>, Vec<Box<dyn Read + Send>>) = match &terminal {
            Some(terminal) => {
                let (input, output) = terminal.ends()?;
                (input, vec![output])
            }
            None => {
                let Some(stdin) = started.take_stdin() else {
                    started.stop();
                    return Err("the session's standard input could not be connected".into());
                };
                let outputs = [started.take_stdout(), started.take_stderr()]
                    .into_iter()
                    .flatten()
                    .collect();
                (stdin, outputs)
            }
        };
        let tail = std::sync::Arc::new(SessionTail {
            tail: std::sync::Mutex::new(Tail::default()),
            woken: std::sync::Condvar::new(),
            ended: std::sync::atomic::AtomicBool::new(false),
        });
        for pipe in outputs {
            let tail = tail.clone();
            std::thread::spawn(move || {
                let mut pipe = pipe;
                let mut chunk = [0u8; 8192];
                while let Ok(count @ 1..) = pipe.read(&mut chunk) {
                    if let Ok(mut guard) = tail.tail.lock() {
                        guard.bytes.extend(&chunk[..count]);
                        let over = guard.bytes.len().saturating_sub(MAX_TAIL_BYTES);
                        guard.bytes.drain(..over);
                        guard.dropped += over as u64;
                    }
                    tail.woken.notify_all();
                }
                tail.ended.store(true, std::sync::atomic::Ordering::SeqCst);
                tail.woken.notify_all();
            });
        }
        Ok(Self {
            started: std::sync::Mutex::new(started),
            stdin: std::sync::Mutex::new(stdin),
            tail,
            kind,
            terminal,
            enter,
        })
    }

    /// The first command every session runs: proves the interpreter reads
    /// what is written and answers. False on a dead or unconnected pipe.
    fn probe(&self) -> bool {
        matches!(
            self.exec(
                "echo ok",
                Duration::from_secs(5),
                &std::sync::atomic::AtomicBool::new(false)
            ),
            ExecEnd::Ran { .. }
        )
    }

    /// Whether the interpreter is still there to answer.
    pub fn alive(&self) -> bool {
        if self.tail.ended.load(std::sync::atomic::Ordering::SeqCst) {
            return false;
        }
        match self.started.lock() {
            Ok(mut started) => !matches!(started.try_wait(), Ok(Some(_))),
            Err(_) => false,
        }
    }

    pub fn kind(&self) -> ShellKind {
        self.kind
    }

    /// Runs `command` in the session and waits for its sentinel: the answer
    /// carries the command's exit code and output. Timeout and `cancel`
    /// first try to interrupt just the foreground command — a real terminal
    /// turns that into Ctrl+C semantics the interpreter survives; a session
    /// on pipes, or a command that ignores the interrupt, ends the session
    /// (the tree is killed) — the next `open` starts fresh.
    pub fn exec(
        &self,
        command: &str,
        timeout: Duration,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> ExecEnd {
        // The marker is unpredictable on purpose: a command that can print
        // the expected sentinel answer would otherwise forge its exit code
        // and slide the session out of step. Randomness failing is a reason
        // not to run at all, never to fall back to a guessable marker.
        let mut entropy = [0u8; 12];
        if getrandom::fill(&mut entropy).is_err() {
            return ExecEnd::Ended("could not get randomness for the session marker".into());
        }
        let random: String = entropy.iter().map(|byte| format!("{byte:02x}")).collect();
        let marker = format!("__KV_{random}_");
        let sentinel = sentinel(self.kind, &marker);
        let enter = self.enter;
        // The position is taken before the write, not after: a fast command
        // can print its marker before a post-write sample, and the wait
        // would then scan past it until the timeout kills the session.
        let mark = self.total();
        {
            let Ok(mut stdin) = self.stdin.lock() else {
                return ExecEnd::Ended("the session's input could not be taken".into());
            };
            if stdin
                .write_all(format!("{command}{enter}{sentinel}{enter}").as_bytes())
                .and_then(|()| stdin.flush())
                .is_err()
            {
                return ExecEnd::Ended(
                    "the session's interpreter was not there to take the command; \
                     the session ended"
                        .into(),
                );
            }
        }
        let deadline = Instant::now() + timeout;
        match self.wait_marker(mark, &marker, deadline, Some(cancel)) {
            Wait::Found(position, code) => ExecEnd::Ran {
                code,
                output: self.output_between(mark, position),
            },
            Wait::Dead => {
                ExecEnd::Ended("the session's interpreter ended while the command ran".into())
            }
            Wait::Cancelled => self.abandon(mark, &marker, CANCELLED),
            Wait::TimedOut => self.abandon(
                mark,
                &marker,
                &format!("timed out after {} seconds", timeout.as_secs()),
            ),
        }
    }

    /// A wait gave up before the sentinel. Try to end only the foreground
    /// command — the terminal's Ctrl+C semantics first, then simply killing
    /// the interpreter's descendants, which the queued sentinel survives —
    /// giving each a moment to let the sentinel answer. Only when nothing
    /// less works is the whole session killed.
    fn abandon(&self, mark: u64, marker: &str, reason: &str) -> ExecEnd {
        if self.interrupt() {
            let grace = Instant::now() + Duration::from_millis(1500);
            if let Wait::Found(position, code) = self.wait_marker(mark, marker, grace, None) {
                let output = self.output_between(mark, position);
                return ExecEnd::Interrupted {
                    output: format!(
                        "{reason}; the command was interrupted (exit code {code}) and the session is still running\n{output}"
                    ),
                };
            }
        }
        if self.kill_foreground() {
            let grace = Instant::now() + Duration::from_secs(3);
            if let Wait::Found(position, code) = self.wait_marker(mark, marker, grace, None) {
                let output = self.output_between(mark, position);
                return ExecEnd::Interrupted {
                    output: format!(
                        "{reason}; the command was interrupted (exit code {code}) and the session is still running\n{output}"
                    ),
                };
            }
        }
        // Ctrl+C in a Windows console can discard queued input, including
        // the original sentinel, even though the interpreter has survived.
        // A fresh marker must be acknowledged before the session can be reused.
        #[cfg(windows)]
        if self.terminal.is_some() && self.alive() {
            let mut entropy = [0u8; 12];
            if getrandom::fill(&mut entropy).is_ok() {
                let random: String = entropy.iter().map(|byte| format!("{byte:02x}")).collect();
                let recovery = format!("__KV_{random}_");
                let probe = sentinel(self.kind, &recovery);
                let recovery_mark = self.total();
                if self.type_text(&format!("{probe}{}", self.enter)).is_ok() {
                    let grace = Instant::now() + Duration::from_secs(3);
                    if let Wait::Found(_, _) =
                        self.wait_marker(recovery_mark, &recovery, grace, None)
                    {
                        let output = self.output_between(mark, recovery_mark);
                        return ExecEnd::Interrupted {
                            output: format!(
                                "{reason}; the command was interrupted (exit code unavailable) and the session is still running\n{output}"
                            ),
                        };
                    }
                }
            }
        }
        self.stop();
        ExecEnd::Ended(if reason == CANCELLED {
            format!("{CANCELLED}; the shell session ended with it")
        } else {
            format!("{reason}; the shell session was ended and starts fresh on the next call")
        })
    }

    /// Ends the interpreter's foreground command tree while leaving the
    /// interpreter itself running: on Windows by walking the process tree,
    /// on a unix terminal by SIGKILL to the terminal's foreground process
    /// group. False where no lighter channel exists.
    fn kill_foreground(&self) -> bool {
        #[cfg(windows)]
        {
            let pid = match self.started.lock() {
                Ok(started) => started.id(),
                Err(_) => return false,
            };
            spawn::kill_descendants(pid)
        }
        #[cfg(unix)]
        {
            self.terminal
                .as_ref()
                .map(|terminal| {
                    terminal.kill_foreground();
                    true
                })
                .unwrap_or(false)
        }
    }

    /// Waits for the sentinel to print `marker` + an exit code, until the
    /// deadline, a cancel flag (when watched), or the interpreter's end.
    fn wait_marker(
        &self,
        mark: u64,
        marker: &str,
        deadline: Instant,
        cancel: Option<&std::sync::atomic::AtomicBool>,
    ) -> Wait {
        loop {
            let Ok(guard) = self.tail.tail.lock() else {
                return Wait::Dead;
            };
            if let Some((position, code)) = find_marker(&guard, mark, marker) {
                return Wait::Found(position, code);
            }
            if self.tail.ended.load(std::sync::atomic::Ordering::SeqCst) {
                return Wait::Dead;
            }
            if cancel.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Relaxed)) {
                return Wait::Cancelled;
            }
            let now = Instant::now();
            if now >= deadline {
                return Wait::TimedOut;
            }
            let slice = deadline
                .saturating_duration_since(now)
                .min(Duration::from_millis(50));
            let _ = self.tail.woken.wait_timeout(guard, slice);
        }
    }

    /// The decoded output the session printed between `mark` and `position`
    /// (absolute tail positions), with the truncation note when the start
    /// already scrolled away.
    fn output_between(&self, mark: u64, position: u64) -> String {
        let Ok(guard) = self.tail.tail.lock() else {
            return String::new();
        };
        let begin = mark.saturating_sub(guard.dropped) as usize;
        let end = position.saturating_sub(guard.dropped) as usize;
        let mut output = decode(
            &guard
                .bytes
                .range(begin..end.min(guard.bytes.len()))
                .copied()
                .collect::<Vec<u8>>(),
        );
        if self.terminal.is_some() {
            output = strip_terminal(&output);
        }
        let mut output = output.trim().to_owned();
        if mark < guard.dropped {
            output = format!("{TRUNCATED} earlier output was not kept\n{output}");
        }
        output
    }

    /// Sends the terminal's interrupt byte to the foreground command: on a
    /// unix terminal it is SIGINT for the foreground job, on ConPTY the
    /// console's Ctrl+C event — in both cases the interpreter survives.
    /// False when the session runs on pipes, where no such channel exists.
    fn interrupt(&self) -> bool {
        let Some(terminal) = &self.terminal else {
            return false;
        };
        terminal.interrupt().is_ok()
    }

    /// Writes `text` to the session's input without waiting for a command to
    /// finish: answers a running program's prompt, or queues the next line.
    pub fn type_text(&self, text: &str) -> Result<(), String> {
        if !self.alive() {
            return Err("the shell session ended; run a command to start a fresh one".into());
        }
        let mut stdin = self
            .stdin
            .lock()
            .map_err(|_| "the session's input could not be taken".to_owned())?;
        stdin
            .write_all(text.as_bytes())
            .and_then(|()| stdin.flush())
            .map_err(|error| format!("the session's input could not be written: {error}"))
    }

    /// The newest output, at most `limit` bytes; for `type_text`'s reply.
    pub fn recent(&self, limit: usize) -> String {
        let Ok(guard) = self.tail.tail.lock() else {
            return String::new();
        };
        let skip = guard.bytes.len().saturating_sub(limit);
        let mut text = decode(&guard.bytes.iter().skip(skip).copied().collect::<Vec<u8>>());
        if self.terminal.is_some() {
            text = strip_terminal(&text);
        }
        if skip > 0 || guard.dropped > 0 {
            format!("{TRUNCATED} only the newest output is shown\n{text}")
        } else {
            text
        }
    }

    /// Total bytes the session ever printed: where `exec` marks its start.
    fn total(&self) -> u64 {
        self.tail
            .tail
            .lock()
            .map(|tail| tail.dropped + tail.bytes.len() as u64)
            .unwrap_or(0)
    }

    /// Ends the session now: the interpreter's tree is killed. On a real
    /// terminal the foreground job sits in a process group of its own and
    /// is killed first, or it would outlive the shell.
    pub fn stop(&self) {
        #[cfg(unix)]
        if let Some(terminal) = &self.terminal {
            terminal.kill_foreground();
        }
        if let Ok(mut started) = self.started.lock() {
            started.stop();
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop();
    }
}

/// What a wait on a session's output came back with.
enum Wait {
    /// The sentinel printed marker + exit code at this position.
    Found(u64, i64),
    /// The interpreter's output ended.
    Dead,
    /// The cancel flag was set.
    Cancelled,
    /// The deadline passed.
    TimedOut,
}

/// Finds `marker` followed by an exit code in the tail at or after `mark`,
/// returning the marker's absolute position and the code. The echo of the
/// sentinel line itself cannot match: it prints the unexpanded
/// `%errorlevel%`/`$?`, not digits.
/// The line that ends a command in a session: prints the marker and the
/// command's exit code so `exec` knows where output stops.
fn sentinel(kind: ShellKind, marker: &str) -> String {
    if kind == ShellKind::Pwsh {
        // $LASTEXITCODE only exists after a native command; $? says whether
        // the last statement succeeded, for cmdlets and expressions.
        format!(
            "Write-Output \"{marker}$(if($null -ne $LASTEXITCODE){{$LASTEXITCODE}}elseif($?){{0}}else{{1}})\""
        )
    } else if cfg!(windows) {
        format!("echo {marker}%errorlevel%")
    } else {
        format!("echo \"{marker}$?\"")
    }
}

fn find_marker(tail: &Tail, mark: u64, marker: &str) -> Option<(u64, i64)> {
    let start = mark.saturating_sub(tail.dropped) as usize;
    let window = tail.bytes.iter().skip(start.min(tail.bytes.len()));
    let needle = marker.as_bytes();
    let mut offset = 0usize;
    let bytes: Vec<u8> = window.copied().collect();
    while offset + needle.len() < bytes.len() {
        let at = bytes[offset..]
            .windows(needle.len())
            .position(|piece| piece == needle)
            .map(|found| found + offset)?;
        let digits = at + needle.len();
        let mut end = digits;
        while end < bytes.len() && (bytes[end].is_ascii_digit() || bytes[end] == b'-') {
            end += 1;
        }
        if end > digits {
            let code = decode(&bytes[digits..end]).trim().parse().unwrap_or(0);
            return Some((tail.dropped + start as u64 + at as u64, code));
        }
        offset = digits;
    }
    None
}

/// What the waiting side can use to interrupt the wait thread's blocking
/// wait. It deliberately does not own the process object: cleanup stays with
/// that object in the wait thread.
struct Stopper {
    pid: u32,
    #[cfg(windows)]
    handle: Option<terminate_handle::Process>,
}

impl Stopper {
    fn new(started: &Started) -> Self {
        #[cfg(windows)]
        let handle = terminate_handle::Process::open(started.id());
        Self {
            pid: started.id(),
            #[cfg(windows)]
            handle,
        }
    }

    fn stop(&self) {
        #[cfg(windows)]
        {
            if let Some(handle) = &self.handle {
                handle.terminate();
            } else if let Some(handle) = terminate_handle::Process::open(self.pid) {
                handle.terminate();
            }
        }
        #[cfg(not(windows))]
        if !process_group::kill_group(self.pid) {
            process_group::kill_process(self.pid);
        }
    }
}

/// A waited-for command that has been started and confined. Waiting is a
/// separate step so it can happen on another thread while the core goes on
/// answering, and so it can be cut short.
pub struct Running {
    started: Started,
    stdout: std::thread::JoinHandle<String>,
    stderr: std::thread::JoinHandle<String>,
    timeout: Duration,
}

impl Running {
    /// Starts `command` as `run` would, without waiting for it.
    pub fn start(
        root: &Path,
        command: &str,
        timeout: Duration,
        proxy: Option<SocketAddr>,
        environment: &[(String, String)],
        limit: u64,
    ) -> Result<Self, String> {
        Self::start_in(
            root,
            command,
            ShellKind::Cmd,
            timeout,
            proxy,
            environment,
            limit,
        )
    }

    /// Starts `command` as `run` would, with an explicit Windows interpreter.
    pub fn start_in(
        root: &Path,
        command: &str,
        kind: ShellKind,
        timeout: Duration,
        proxy: Option<SocketAddr>,
        environment: &[(String, String)],
        limit: u64,
    ) -> Result<Self, String> {
        let mut started = start(root, command, kind, proxy, environment, false)?;
        let stdout = capture(started.take_stdout(), limit);
        let stderr = capture(started.take_stderr(), limit);
        Ok(Self {
            started,
            stdout,
            stderr,
            timeout,
        })
    }

    /// Like `start_in` with the output limit `run` uses.
    pub fn start_default_in(
        root: &Path,
        command: &str,
        kind: ShellKind,
        timeout: Duration,
        proxy: Option<SocketAddr>,
    ) -> Result<Self, String> {
        Self::start_in(root, command, kind, timeout, proxy, &[], MAX_OUTPUT_BYTES)
    }

    /// Waits until the command ends, runs out of time, or `cancel` is set;
    /// in the last two cases it is stopped with everything it started. The
    /// first line says which.
    pub fn wait(self, cancel: &std::sync::atomic::AtomicBool) -> String {
        let Self {
            started,
            stdout,
            stderr,
            timeout,
        } = self;
        let deadline = Instant::now() + timeout;
        enum End {
            Exited(Exit),
            TimedOut,
            Cancelled,
            Failed(String),
        }

        // The process object belongs to one short-lived waiter, so the wait
        // itself is the operating system's blocking primitive rather than a
        // try_wait loop. The stopper only interrupts that wait; the waiter
        // still owns tree cleanup and reaping.
        let stopper = Stopper::new(&started);
        let (finished_tx, finished) = std::sync::mpsc::channel();
        let waiter = std::thread::spawn(move || {
            let mut started = started;
            let outcome = started.wait_blocking();
            let _ = finished_tx.send(outcome);
            // Whether it finished, ran out of time or was cancelled, nothing
            // the command started may outlive it: a leftover process would
            // also keep the output pipes open.
            started.stop();
        });

        const CANCEL_CHECK: Duration = Duration::from_millis(20);
        let end = loop {
            if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                break End::Cancelled;
            }
            let now = Instant::now();
            if now >= deadline {
                break End::TimedOut;
            }
            let slice = deadline.saturating_duration_since(now).min(CANCEL_CHECK);
            match finished.recv_timeout(slice) {
                Ok(Ok(exit)) => break End::Exited(exit),
                Ok(Err(error)) => break End::Failed(error),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    break End::Failed("the command waiter ended before reporting".to_owned());
                }
            }
        };
        if matches!(end, End::TimedOut | End::Cancelled) {
            stopper.stop();
            // Take the root wait result too, then join below; the waiter sends
            // it before the sometimes longer tree cleanup begins.
            let _ = finished.recv();
        }
        let _ = waiter.join();

        let mut output = match end {
            End::Exited(exit) => format!("{}\n", exit.describe()),
            End::TimedOut => format!(
                "timed out after {} seconds and was stopped; pass a larger timeout_seconds if the command needs longer\n",
                timeout.as_secs()
            ),
            End::Cancelled => format!("{CANCELLED}\n"),
            End::Failed(error) => format!("could not be waited for ({error}) and was stopped\n"),
        };
        for (label, stream) in [("", stdout), ("[stderr]\n", stderr)] {
            let text = stream.join().unwrap_or_default();
            if !text.is_empty() {
                output.push_str(label);
                output.push_str(&text);
            }
        }
        output
    }
}

/// The first line of a command's output when the person stopped it.
pub const CANCELLED: &str =
    "cancelled: the person stopped this command, and everything it started was ended";

/// Reads a pipe on its own thread, keeping the start and the end of what it
/// says and draining the middle, so a chatty command cannot block on a full
/// pipe or exhaust memory, and the summary or error a build prints last is
/// still there.
fn capture<R: Read + Send + 'static>(
    pipe: Option<R>,
    limit: u64,
) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let Some(pipe) = pipe else {
            return String::new();
        };
        keep_ends(pipe, limit)
    })
}

/// The first and last `limit / 2` bytes of `pipe`, with a note of how much in between was left out.
fn keep_ends<R: Read>(mut pipe: R, limit: u64) -> String {
    let half = usize::try_from(limit / 2).unwrap_or(usize::MAX);
    let mut head = Vec::new();
    let _ = pipe.by_ref().take(half as u64).read_to_end(&mut head);
    let mut tail = std::collections::VecDeque::<u8>::new();
    let mut dropped: u64 = 0;
    let mut buffer = [0u8; 8192];
    loop {
        let read = match pipe.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(read) => read,
        };
        tail.extend(&buffer[..read]);
        let over = tail.len().saturating_sub(half);
        if over > 0 {
            tail.drain(..over);
            dropped += over as u64;
        }
    }
    let tail: Vec<u8> = tail.into();
    if dropped == 0 {
        return decode(&[head, tail].concat());
    }
    // Cut on character boundaries, so neither end decodes into garbage.
    let head_end = utf8_prefix(&head);
    let tail_start = tail
        .iter()
        .take(3)
        .take_while(|byte| (**byte & 0xC0) == 0x80)
        .count();
    let omitted = dropped + (head.len() - head_end) as u64 + tail_start as u64;
    format!(
        "{}\n{TRUNCATED} {omitted} bytes omitted from the middle of the output {TRUNCATED}\n{}",
        decode(&head[..head_end]),
        decode(&tail[tail_start..])
    )
}

/// How much of `bytes` is whole UTF-8, ignoring a character cut off at the end.
fn utf8_prefix(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(error) if error.error_len().is_none() => error.valid_up_to(),
        Err(_) => bytes.len(),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Interactive terminal behaviour — the session opening in the workspace it
    /// was started for, input typed into a running program, a cancel cutting
    /// only the foreground command — pins the desktop-Windows behaviour of
    /// the terminal and confinement machinery. Windows Server is not a host
    /// the product supports, and its sessions diverge from this behaviour
    /// non-deterministically: the same installation answers a capability
    /// probe one way and the real test the other under parallel load, so no
    /// behavioural probe can represent it. The tests behind this gate skip
    /// on a server installation instead of failing, because where the
    /// facility itself is absent there is no behaviour to pin down. The
    /// edition is read once per binary from the registry — the one source
    /// that cannot drift with load.
    #[cfg(windows)]
    pub(crate) fn desktop_terminal_behavior() -> bool {
        !windows_server_host()
    }

    /// True on a Windows Server installation, false on a desktop one. Asked
    /// of `reg.exe` rather than any API whose answer the test itself is
    /// trying to judge; a host that cannot even answer is treated as a
    /// server, because only a desktop host is ever expected to run these
    /// tests.
    #[cfg(windows)]
    fn windows_server_host() -> bool {
        static SERVER: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *SERVER.get_or_init(|| {
            let answer = std::process::Command::new("reg")
                .args([
                    "query",
                    "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion",
                    "/v",
                    "InstallationType",
                ])
                .output();
            match answer {
                Ok(output) => {
                    let text = String::from_utf8_lossy(&output.stdout);
                    !text.contains("Client")
                }
                Err(_) => true,
            }
        })
    }

    /// A command that first leaves a marker file and then sleeps: the file is
    /// the out-of-band proof that the foreground program is underway, so a
    /// cancelling test never has to guess its start with a fixed sleep.
    pub(crate) fn slow_command(marker: &std::path::Path) -> String {
        #[cfg(windows)]
        return format!(
            "echo x>\"{}\" & powershell -NoProfile -Command Start-Sleep -Seconds 30",
            marker.display()
        );
        #[cfg(not(windows))]
        return format!("touch \"{}\" && sleep 30", marker.display());
    }

    /// Waits until the slow command's marker exists, plus a short margin for
    /// the shell to have the sleep itself in the foreground.
    pub(crate) fn foreground_started(marker: &std::path::Path) -> bool {
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            if marker.exists() {
                std::thread::sleep(Duration::from_millis(300));
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    /// Writes stay inside the workspace a command was started for even where
    /// another workspace opened the directory: that separation is the
    /// machine's integrity labelling working per workspace, which server
    /// installations collapse — and a server installation is not a supported
    /// host, so the test behind this gate skips there (see
    /// `desktop_terminal_behavior` for why the edition is asked instead of
    /// the behaviour).
    #[cfg(windows)]
    pub(crate) fn per_workspace_write_boundaries() -> bool {
        !windows_server_host()
    }

    #[test]
    fn long_output_keeps_its_start_and_its_end() {
        let mut text = String::from("START\n");
        for n in 0..10_000 {
            text.push_str(&format!("line {n} 中文\n"));
        }
        text.push_str("error: the last line matters\n");
        let kept = keep_ends(text.as_bytes(), 4096);
        assert!(kept.starts_with("START\nline 0"), "{}", &kept[..40]);
        assert!(kept.ends_with("error: the last line matters\n"));
        assert!(kept.contains("bytes omitted from the middle"), "{kept}");
        assert!(kept.len() < 4096 + 200);
        assert!(!kept.contains('\u{FFFD}'));
        let omitted: usize = kept
            .split(" bytes omitted")
            .next()
            .unwrap()
            .rsplit(' ')
            .next()
            .unwrap()
            .parse()
            .unwrap();
        assert!(omitted >= text.len() - 4096 && omitted <= text.len() - 4096 + 6);

        assert_eq!(keep_ends("short".as_bytes(), 4096), "short");
    }

    #[test]
    fn a_background_command_keeps_running_hands_out_its_output_once_and_can_be_stopped() {
        let dir = crate::testing::TempDir::new("background");
        std::fs::write(
            dir.path().join("server.js"),
            "console.log('ready'); let n = 0; setInterval(() => console.log('tick ' + n++), 100);",
        )
        .unwrap();
        let mut job = Background::start(dir.path(), "node server.js", None).unwrap();
        let mut seen = String::new();
        let deadline = Instant::now() + Duration::from_secs(20);
        while !seen.contains("tick 2") && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
            seen.push_str(&job.take_output());
        }
        assert!(
            seen.starts_with("ready") && seen.contains("tick 2"),
            "{seen}"
        );
        assert_eq!(job.exit(), None);
        // What was handed out is not handed out again.
        assert!(!job.take_output().contains("ready"));
        job.stop();
        assert_eq!(job.exit(), Some("stopped"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_command_lines_use_the_selected_interpreter() {
        assert_eq!(
            command_line(ShellKind::Cmd, "echo hi"),
            "cmd.exe /d /s /c \"echo hi\""
        );
        assert!(command_line(ShellKind::Pwsh, "Write-Output hi")
            .starts_with("pwsh.exe -NoProfile -NonInteractive -Command \""));
        assert!(command_line(ShellKind::Sh, "echo hi").starts_with("sh.exe -c \""));
    }

    #[cfg(windows)]
    #[test]
    fn localised_output_is_decoded_from_the_machine_code_page() {
        // "错误" in GBK (and every GB18030 encoding), as a Chinese cmd.exe prints it.
        let gbk: &[u8] = &[0xb4, 0xed, 0xce, 0xf3];
        assert_eq!(decode(gbk), "错误");
        // UTF-8 still wins where both would decode.
        assert_eq!(decode("错误".as_bytes()), "错误");
    }

    #[cfg(windows)]
    #[test]
    fn successful_low_integrity_labelling_leaves_a_machine_local_marker() {
        let dir = TempDir::new("shell-low-marker");
        let key = dir.path().canonicalize().unwrap();
        let marker = spawn::low_marker(&key);
        let _ = std::fs::remove_file(&marker);
        assert!(spawn::label_low(dir.path()));
        assert!(marker.is_file(), "{marker:?}");
        assert!(spawn::label_low(dir.path()));
        let _ = std::fs::remove_file(&marker);
    }

    #[test]
    fn a_spawn_that_cannot_hide_denied_paths_refuses_to_run() {
        assert!(read_denial_unavailable(&[]).is_ok());
        let refused = read_denial_unavailable(&["/srv/kaelvik/data".to_owned()]);
        assert!(refused.unwrap_err().contains("was not run"));
    }

    #[cfg(windows)]
    #[test]
    fn a_console_session_never_resolves_bare_names_in_the_workspace() {
        let environment = Session::session_environment(None);
        assert!(environment
            .iter()
            .any(|(name, value)| name == "NoDefaultCurrentDirectoryInExePath" && value == "1"));
    }

    #[cfg(windows)]
    #[test]
    fn low_integrity_markers_are_stable_and_per_workspace() {
        let first = spawn::low_marker(Path::new(r"C:\work\one"));
        assert_eq!(first, spawn::low_marker(Path::new(r"C:\work\one")));
        assert_ne!(first, spawn::low_marker(Path::new(r"C:\work\two")));
        assert!(
            first
                .parent()
                .is_some_and(|parent| parent.ends_with("low-integrity-workspaces")),
            "{first:?}"
        );
    }

    #[test]
    fn a_background_command_that_ends_reports_how() {
        let dir = crate::testing::TempDir::new("background-exit");
        let mut job = Background::start(
            dir.path(),
            "node -e \"console.log('done'); process.exit(3)\"",
            None,
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        while job.exit().is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(job.exit(), Some("exit code 3"));
        assert_eq!(job.take_output().trim(), "done");
    }

    #[test]
    fn keeps_only_the_recent_output_of_a_chatty_background_command_and_says_so() {
        let dir = crate::testing::TempDir::new("background-chatty");
        let script = "process.stdout.write('x'.repeat(400000) + 'END')";
        let mut job =
            Background::start(dir.path(), &format!("node -e \"{script}\""), None).unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        while job.exit().is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        let output = job.take_output();
        assert!(
            output.ends_with("END") && output.contains("earlier output were not kept"),
            "{}",
            &output[..80]
        );
        assert!(output.len() <= MAX_TAIL_BYTES + 100);
    }
    use crate::testing::TempDir;

    #[cfg(windows)]
    fn enforced_proxy() -> Option<SocketAddr> {
        crate::mxc::available().then(|| SocketAddr::from(([127, 0, 0, 1], 9)))
    }

    #[cfg(windows)]
    #[test]
    fn enforced_commands_cannot_reach_the_network_directly_but_can_use_loopback() {
        let Some(proxy) = enforced_proxy() else {
            return;
        };
        let dir = TempDir::new("shell-mxc-network");
        let script = "const net=require('net');const s=net.connect(443,'1.1.1.1');s.on('connect',()=>{console.log('external=yes');process.exit(0)});s.on('error',e=>{console.log('external=no:'+e.code);process.exit(0)});setTimeout(()=>{console.log('external=timeout');process.exit(0)},3000)";
        let output = run(
            dir.path(),
            &format!("node -e \"{script}\""),
            Duration::from_secs(20),
            Some(proxy),
            &[],
        )
        .unwrap();
        assert!(output.contains("external=no:"), "{output}");

        let listener = std::net::TcpListener::bind("0.0.0.0:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let script = format!("const net=require('net');const s=net.connect({port},'127.1.2.3');s.on('connect',()=>{{console.log('local=yes');process.exit(0)}});s.on('error',e=>{{console.log('local=no:'+e.code);process.exit(0)}});setTimeout(()=>{{console.log('local=timeout');process.exit(0)}},3000)");
        let output = run(
            dir.path(),
            &format!("node -e \"{script}\""),
            Duration::from_secs(20),
            Some(proxy),
            &[],
        )
        .unwrap();
        drop(listener);
        assert!(output.contains("local=yes"), "{output}");
    }

    #[cfg(windows)]
    #[test]
    fn enforced_commands_receive_proxy_and_scratch_environment() {
        let Some(proxy) = enforced_proxy() else {
            return;
        };
        let dir = TempDir::new("shell-mxc-env");
        let output = run(
            dir.path(),
            "echo proxy=%HTTP_PROXY% & echo no=%NO_PROXY% & echo node=%NODE_USE_ENV_PROXY% & echo custom=%KAELVIK_MXC_TEST% & echo temp=%TEMP%",
            Duration::from_secs(20),
            Some(proxy),
            &[("KAELVIK_MXC_TEST".to_owned(), "yes".to_owned())],
        )
        .unwrap();
        assert!(output.contains("proxy=http://127.0.0.1:9"), "{output}");
        assert!(output.contains("no=localhost,127.0.0.1,::1"), "{output}");
        assert!(output.contains("node=1"), "{output}");
        assert!(output.contains("custom=yes"), "{output}");
        assert!(!output.contains("temp=%TEMP%"), "{output}");
    }

    #[cfg(windows)]
    #[test]
    fn enforced_commands_write_only_inside_the_workspace() {
        let Some(proxy) = enforced_proxy() else {
            return;
        };
        let dir = TempDir::new("shell-mxc-filesystem");
        let outside = std::env::var("USERPROFILE").unwrap()
            + &format!(r"\kaelvik-mxc-enforced-probe-{}.txt", std::process::id());
        let command = format!(
            "mkdir sub & echo in > sub\\inside.txt & echo out > \"{outside}\" & echo finished",
        );
        let canonical_root = dir.path().canonicalize().unwrap();
        let output = run(
            &canonical_root,
            &command,
            Duration::from_secs(30),
            Some(proxy),
            &[],
        )
        .unwrap();
        let leaked = Path::new(&outside).exists();
        let _ = std::fs::remove_file(&outside);
        assert!(output.contains("finished"), "{output}");
        assert!(
            dir.path().join("sub").join("inside.txt").exists(),
            "{output}"
        );
        assert!(!leaked, "the command wrote outside the workspace: {output}");
    }

    #[cfg(windows)]
    #[test]
    fn enforced_background_commands_stream_output_and_stop_their_tree() {
        let Some(proxy) = enforced_proxy() else {
            return;
        };
        let dir = TempDir::new("shell-mxc-background");
        std::fs::write(
            dir.path().join("server.js"),
            "console.log('ready'); setInterval(() => console.log('tick'), 100);",
        )
        .unwrap();
        let mut job = Background::start(dir.path(), "node server.js", Some(proxy)).unwrap();
        let mut seen = String::new();
        let deadline = Instant::now() + Duration::from_secs(20);
        while !seen.contains("tick") && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
            seen.push_str(&job.take_output());
        }
        assert!(seen.contains("ready") && seen.contains("tick"), "{seen}");
        job.stop();
        assert_eq!(job.exit(), Some("stopped"));
    }

    #[test]
    fn reports_the_exit_code_and_keeps_stderr_apart() {
        let dir = TempDir::new("shell");
        let output = run(
            dir.path(),
            "echo out && echo err 1>&2 && exit 3",
            Duration::from_secs(20),
            None,
            &[],
        )
        .unwrap();
        assert!(output.starts_with("exit code 3\n"), "{output}");
        assert!(output.contains("out"), "{output}");
        assert!(output.contains("[stderr]\nerr"), "{output}");
    }

    #[test]
    fn cancellation_stops_a_waited_command_promptly() {
        let dir = TempDir::new("shell-cancel");
        let running = Running::start_default_in(
            dir.path(),
            "node -e \"setTimeout(() => {}, 60000)\"",
            ShellKind::Cmd,
            Duration::from_secs(30),
            None,
        )
        .unwrap();
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let signal = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            signal.store(true, std::sync::atomic::Ordering::Relaxed);
        });
        let started = Instant::now();
        let output = running.wait(&cancel);
        assert!(output.starts_with(CANCELLED), "{output}");
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "took {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn a_timeout_stops_the_whole_process_tree_promptly() {
        let dir = TempDir::new("shell-tree");
        // The shell starts a second, long-lived process; both must be gone for the pipes to close.
        let command = if cfg!(windows) {
            "node -e \"setTimeout(() => {}, 60000)\""
        } else {
            "sleep 60 & wait"
        };
        let started = Instant::now();
        let output = run(dir.path(), command, Duration::from_secs(1), None, &[]).unwrap();
        assert!(output.starts_with("timed out after 1 seconds"), "{output}");
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "took {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn nothing_the_command_started_outlives_it() {
        let dir = TempDir::new("shell-stray");
        // The background process inherits the output pipes; if it survived, reading them would block for a minute.
        let command = if cfg!(windows) {
            "start /b ping -n 60 127.0.0.1 & echo done"
        } else {
            "sleep 60 & echo done"
        };
        let started = Instant::now();
        let output = run(dir.path(), command, Duration::from_secs(30), None, &[]).unwrap();
        assert!(output.contains("done"), "{output}");
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "took {:?}",
            started.elapsed()
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_command_can_write_inside_the_workspace_but_not_elsewhere() {
        let dir = TempDir::new("shell-sandbox");
        let root = dir.path().canonicalize().unwrap();
        let outside = format!(
            "{}/kaelvik-sandbox-probe-{}",
            std::env::var("HOME").unwrap(),
            std::process::id()
        );
        let command = format!("echo in > inside.txt; echo out > '{outside}'; echo finished");
        let output = run(&root, &command, Duration::from_secs(20), None, &[]).unwrap();
        let leaked = Path::new(&outside).exists();
        let _ = std::fs::remove_file(&outside);
        assert!(output.contains("finished"), "{output}");
        assert!(root.join("inside.txt").exists(), "{output}");
        assert!(!leaked, "the command wrote outside the workspace: {output}");
    }

    #[cfg(windows)]
    #[test]
    fn a_command_can_write_inside_the_workspace_but_not_elsewhere() {
        let dir = TempDir::new("shell-sandbox");
        let outside = std::env::var("USERPROFILE").unwrap()
            + &format!(r"\kaelvik-sandbox-probe-{}.txt", std::process::id());
        let command = format!(
            "mkdir sub & echo in > sub\\inside.txt & echo out > \"{outside}\" & echo finished",
        );
        let output = run(dir.path(), &command, Duration::from_secs(30), None, &[]).unwrap();
        let leaked = Path::new(&outside).exists();
        let _ = std::fs::remove_file(&outside);
        assert!(output.contains("finished"), "{output}");
        assert!(
            dir.path().join("sub").join("inside.txt").exists(),
            "{output}"
        );
        assert!(!leaked, "the command wrote outside the workspace: {output}");
    }

    /// A directory in the person's home: nowhere a confined command may write by itself.
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    fn home_probe(label: &str) -> std::path::PathBuf {
        let home = std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap();
        let dir = Path::new(&home).join(format!("kaelvik-{label}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    #[test]
    fn a_command_can_write_to_a_linked_directory_only_from_the_workspace_it_is_linked_to() {
        #[cfg(target_os = "linux")]
        if !crate::linux::filesystem_enforced() {
            return;
        }
        #[cfg(windows)]
        if !per_workspace_write_boundaries() {
            eprintln!("skipping: per-workspace write boundaries do not hold on this host");
            return;
        }
        let project = TempDir::new("shell-linked-project");
        let elsewhere = TempDir::new("shell-linked-elsewhere");
        let shared = home_probe("linked-probe");
        let write = |name: &str| {
            let target = shared.join(name);
            format!("echo x > \"{}\" & echo finished", target.display())
                .replace(" & ", if cfg!(windows) { " & " } else { "; " })
        };
        // Before the link, the directory is as closed as any other outside the workspace.
        let before = run(
            project.path(),
            &write("before.txt"),
            Duration::from_secs(30),
            None,
            &[],
        )
        .unwrap();
        link(project.path(), std::slice::from_ref(&shared));
        let after = run(
            project.path(),
            &write("after.txt"),
            Duration::from_secs(30),
            None,
            &[],
        )
        .unwrap();
        // The link is the workspace's: a command started in another root gains nothing.
        let other = run(
            elsewhere.path(),
            &write("other.txt"),
            Duration::from_secs(30),
            None,
            &[],
        )
        .unwrap();
        let seen = |name: &str| shared.join(name).exists();
        let (was_closed, opened, kept_apart) =
            (!seen("before.txt"), seen("after.txt"), !seen("other.txt"));
        link(project.path(), &[]);
        let _ = std::fs::remove_dir_all(&shared);
        assert!(before.contains("finished"), "{before}");
        assert!(
            was_closed,
            "the directory was writable before it was linked: {before}"
        );
        assert!(opened, "the linked directory stayed closed: {after}");
        assert!(
            kept_apart,
            "another workspace wrote to the linked directory: {other}"
        );
    }

    /// The job-and-integrity path is what a Windows host without
    /// ProcessContainer runs; started directly here so it is exercised on
    /// hosts that have the container too.
    #[cfg(windows)]
    #[test]
    fn the_low_integrity_fallback_opens_a_linked_directory_to_commands() {
        let project = TempDir::new("shell-linked-fallback");
        let shared = home_probe("linked-fallback");
        let attempt = |name: &str| {
            let command = format!(
                "echo x > \"{}\" & echo finished",
                shared.join(name).display()
            );
            let mut started =
                start_plain(project.path(), &command, ShellKind::Cmd, None, &[], false).unwrap();
            let stdout = capture(started.take_stdout(), MAX_OUTPUT_BYTES);
            let stderr = capture(started.take_stderr(), MAX_OUTPUT_BYTES);
            Running {
                started,
                stdout,
                stderr,
                timeout: Duration::from_secs(30),
            }
            .wait(&std::sync::atomic::AtomicBool::new(false))
        };
        let before = attempt("before.txt");
        link(project.path(), std::slice::from_ref(&shared));
        let after = attempt("after.txt");
        let (was_closed, opened) = (
            !shared.join("before.txt").exists(),
            shared.join("after.txt").exists(),
        );
        link(project.path(), &[]);
        let _ = std::fs::remove_dir_all(&shared);
        assert!(before.contains("finished"), "{before}");
        assert!(was_closed, "writable before it was linked: {before}");
        assert!(opened, "the linked directory stayed closed: {after}");
    }

    #[test]
    fn a_session_keeps_its_directory_and_variables_between_commands() {
        #[cfg(windows)]
        if !desktop_terminal_behavior() {
            eprintln!("skipping: interactive terminal behaviour does not hold on this host");
            return;
        }
        let dir = TempDir::new("session-state");
        std::fs::create_dir_all(dir.path().join("sub")).unwrap();
        let session = Session::open(dir.path(), ShellKind::Cmd, None).unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let ExecEnd::Ran { code, .. } = session.exec("cd sub", Duration::from_secs(15), &cancel)
        else {
            panic!("cd did not run");
        };
        assert_eq!(code, 0);
        #[cfg(windows)]
        let mark = "set \"KV_SESS=inside\" & echo done";
        #[cfg(not(windows))]
        let mark = "KV_SESS=inside; echo done";
        let ExecEnd::Ran { code, .. } = session.exec(mark, Duration::from_secs(15), &cancel) else {
            panic!("the marking command did not run");
        };
        assert_eq!(code, 0);
        #[cfg(windows)]
        let check = "cd & echo [%KV_SESS%]";
        #[cfg(not(windows))]
        let check = "pwd; echo \"[$KV_SESS]\"";
        let ExecEnd::Ran { output, .. } = session.exec(check, Duration::from_secs(15), &cancel)
        else {
            panic!("the check did not run");
        };
        assert!(
            output.contains("sub") && output.contains("[inside]"),
            "{output}"
        );
    }

    #[test]
    fn a_session_reports_each_commands_exit_code() {
        let dir = TempDir::new("session-codes");
        let session = Session::open(dir.path(), ShellKind::Cmd, None).unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        #[cfg(windows)]
        let failing = "dir __definitely_missing__";
        #[cfg(not(windows))]
        let failing = "ls __definitely_missing__";
        let ExecEnd::Ran { code, output } = session.exec(failing, Duration::from_secs(15), &cancel)
        else {
            panic!("the failing command did not run");
        };
        assert_ne!(code, 0);
        assert!(!output.trim().is_empty(), "{output}");
    }

    #[test]
    fn a_session_takes_input_for_a_running_program() {
        #[cfg(windows)]
        if !desktop_terminal_behavior() {
            eprintln!("skipping: interactive terminal behaviour does not hold on this host");
            return;
        }
        let dir = TempDir::new("session-type");
        let session = Session::open(dir.path(), ShellKind::Cmd, None).unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        // Interactive input is typed, not exec'd: the program's question is
        // answered line by line, then a normal exec sees what it set.
        #[cfg(windows)]
        let ask = "set /p KV_ANS=pick: \n";
        #[cfg(not(windows))]
        let ask = "read KV_ANS\n";
        session.type_text(ask).unwrap();
        std::thread::sleep(Duration::from_millis(400));
        session.type_text("apple\n").unwrap();
        std::thread::sleep(Duration::from_millis(400));
        #[cfg(windows)]
        let check = "echo got %KV_ANS%";
        #[cfg(not(windows))]
        let check = "echo \"got $KV_ANS\"";
        let ExecEnd::Ran { code, output } = session.exec(check, Duration::from_secs(15), &cancel)
        else {
            panic!("the check did not run");
        };
        assert_eq!(code, 0);
        assert!(output.contains("got apple"), "{output}");
    }

    #[test]
    fn a_session_ends_cleanly_when_its_interpreter_exits() {
        let dir = TempDir::new("session-exit");
        let session = Session::open(dir.path(), ShellKind::Cmd, None).unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let end = session.exec("exit", Duration::from_secs(15), &cancel);
        // The interpreter is gone whether its sentinel raced the pipe close
        // or not; a fresh exec must not be able to pretend otherwise.
        let deadline = Instant::now() + Duration::from_secs(5);
        while session.alive() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!session.alive(), "{end:?}");
        assert!(matches!(
            session.exec("echo hi", Duration::from_secs(5), &cancel),
            ExecEnd::Ended(_)
        ));
    }

    #[test]
    fn the_session_sentinel_carries_the_exit_code_for_each_shell() {
        assert!(sentinel(ShellKind::Pwsh, "__KV_7_").contains("LASTEXITCODE"));
        if cfg!(windows) {
            // A Windows sh session is really `cmd`, so it gets its sentinel.
            assert!(sentinel(ShellKind::Cmd, "__KV_7_").contains("%errorlevel%"));
            assert!(sentinel(ShellKind::Sh, "__KV_7_").contains("%errorlevel%"));
        } else {
            assert!(sentinel(ShellKind::Cmd, "__KV_7_").contains("$?"));
            assert!(sentinel(ShellKind::Sh, "__KV_7_").contains("$?"));
        }
    }

    #[test]
    fn the_session_label_names_the_interpreter_the_session_runs() {
        assert_eq!(ShellKind::Pwsh.session_label(), "pwsh");
        #[cfg(windows)]
        {
            assert_eq!(ShellKind::Cmd.session_label(), "cmd");
            assert_eq!(ShellKind::Sh.session_label(), "cmd");
        }
        #[cfg(not(windows))]
        {
            assert_eq!(ShellKind::Cmd.session_label(), "sh");
            assert_eq!(ShellKind::Sh.session_label(), "sh");
        }
    }

    #[test]
    fn a_cancelled_session_command_is_interrupted_where_a_terminal_allows() {
        #[cfg(windows)]
        if !desktop_terminal_behavior() {
            eprintln!("skipping: interactive terminal behaviour does not hold on this host");
            return;
        }
        let dir = TempDir::new("session-interrupt");
        let session = std::sync::Arc::new(Session::open(dir.path(), ShellKind::Cmd, None).unwrap());
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let marker = dir.path().join("started.txt");
        let slow = slow_command(&marker);
        let worker = {
            let session = session.clone();
            let cancel = cancel.clone();
            std::thread::spawn(move || session.exec(&slow, Duration::from_secs(60), &cancel))
        };
        assert!(
            foreground_started(&marker),
            "the foreground command never started"
        );
        cancel.store(true, std::sync::atomic::Ordering::Relaxed);
        match worker.join().unwrap() {
            ExecEnd::Interrupted { output } => {
                // A real terminal ends only the foreground command.
                assert!(session.terminal.is_some(), "{output}");
                assert!(output.contains("cancelled"), "{output}");
                assert!(session.alive(), "{output}");
                let end = session.exec(
                    "echo still-here",
                    Duration::from_secs(15),
                    &std::sync::atomic::AtomicBool::new(false),
                );
                assert!(
                    matches!(end, ExecEnd::Ran { code: 0, .. }),
                    "the session did not survive the interrupt: {end:?}"
                );
            }
            ExecEnd::Ended(_) => {
                // Dying with the command is the only outcome a piped session
                // has — but a macOS terminal session ends this way too: the
                // interpreter runs non-interactively, so without job control
                // the foreground command never leaves the interpreter's
                // process group and the interrupt reaches them both. That is
                // a real degradation of the cancel on macOS (the session's
                // directory and variables are lost), tracked in
                // docs/04-pending-verification.md — the assertion here only
                // pins that the cancel ends the command one way or the other.
                assert!(!session.alive());
            }
            end => panic!("{end:?}"),
        }
    }

    /// The ConPTY backend itself, exercised directly: on hosts where
    /// ProcessContainer owns confinement `Session::open` never reaches it,
    /// so the mechanics need this separate look.
    #[cfg(windows)]
    #[test]
    fn a_conpty_session_interrupts_its_foreground_command() {
        let dir = TempDir::new("conpty-interrupt");
        if !desktop_terminal_behavior() {
            eprintln!("skipping: interactive terminal behaviour does not hold on this host");
            return;
        }
        let Ok((terminal, child)) = pty::open(
            dir.path(),
            ShellKind::Cmd,
            &Session::session_environment(None),
        ) else {
            panic!("the pseudo-console could not be opened");
        };
        let session = std::sync::Arc::new(
            Session::assemble(
                Started {
                    process: WindowsProcess::Pty(child),
                },
                Some(terminal),
                ShellKind::Cmd,
                "\r",
            )
            .unwrap(),
        );
        assert!(session.probe(), "the conpty session did not answer");
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let marker = dir.path().join("started.txt");
        let slow = slow_command(&marker);
        let worker = {
            let session = session.clone();
            let cancel = cancel.clone();
            std::thread::spawn(move || session.exec(&slow, Duration::from_secs(60), &cancel))
        };
        assert!(
            foreground_started(&marker),
            "the foreground command never started: {}",
            session.recent(2048)
        );
        cancel.store(true, std::sync::atomic::Ordering::Relaxed);
        let end = worker.join().unwrap();
        let ExecEnd::Interrupted { output } = end else {
            panic!("the foreground command was not interrupted in place: {end:?}");
        };
        assert!(output.contains("cancelled"), "{output}");
        assert!(session.alive(), "{output}");
        let end = session.exec(
            "echo still-here & ver >nul",
            Duration::from_secs(15),
            &std::sync::atomic::AtomicBool::new(false),
        );
        match end {
            ExecEnd::Ran { code, output } => {
                assert_eq!(code, 0);
                assert!(output.contains("still-here"), "{output}");
            }
            end => panic!("the session did not survive the interrupt: {end:?}"),
        }
    }

    /// A foreground program can consume the already queued completion line.
    /// The session must prove that the interpreter is ready again using
    /// another marker, not infer readiness from a live process alone.
    #[cfg(windows)]
    #[test]
    fn a_conpty_session_recovers_when_the_foreground_consumes_the_sentinel() {
        if !desktop_terminal_behavior() {
            eprintln!("skipping: interactive terminal behaviour does not hold on this host");
            return;
        }
        let dir = TempDir::new("conpty-recovery");
        let (terminal, child) = pty::open(
            dir.path(),
            ShellKind::Cmd,
            &Session::session_environment(None),
        )
        .unwrap();
        let session = std::sync::Arc::new(
            Session::assemble(
                Started {
                    process: WindowsProcess::Pty(child),
                },
                Some(terminal),
                ShellKind::Cmd,
                "\r",
            )
            .unwrap(),
        );
        assert!(session.probe());
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ExecEnd::Ran { code: 0, .. } =
            session.exec("set KV_PRESERVED=apple", Duration::from_secs(10), &cancel)
        else {
            panic!("could not set session state");
        };
        let worker = {
            let session = session.clone();
            let cancel = cancel.clone();
            std::thread::spawn(move || {
                session.exec(
                    r#"powershell.exe -NoProfile -Command "do { $line = [Console]::ReadLine() } until ($line -match '^echo __KV_'); Set-Content -Path started.txt -Value ready; Start-Sleep -Seconds 30; Set-Content -Path completed.txt -Value completed""#,
                    Duration::from_secs(60),
                    &cancel,
                )
            })
        };
        assert!(
            foreground_started(&dir.path().join("started.txt")),
            "the foreground did not consume the completion line: {}",
            session.recent(2048)
        );
        cancel.store(true, std::sync::atomic::Ordering::Relaxed);
        let ExecEnd::Interrupted { output } = worker.join().unwrap() else {
            panic!("the session did not recover the discarded marker");
        };
        assert!(output.contains("exit code unavailable"), "{output}");
        assert!(!dir.path().join("completed.txt").exists());
        assert!(session.alive());
        cancel.store(false, std::sync::atomic::Ordering::Relaxed);
        let ExecEnd::Ran { code, output } = session.exec(
            "echo preserved %KV_PRESERVED% & ver >nul",
            Duration::from_secs(10),
            &cancel,
        ) else {
            panic!("the recovered session did not answer");
        };
        assert_eq!(code, 0);
        assert!(output.contains("preserved apple"), "{output}");
    }

    #[cfg(windows)]
    #[test]
    fn a_conpty_session_keeps_interactive_input_and_powershell_state() {
        if !desktop_terminal_behavior() {
            eprintln!("skipping: interactive terminal behaviour does not hold on this host");
            return;
        }
        let pwsh_available = std::process::Command::new("where.exe")
            .arg("pwsh.exe")
            .output()
            .is_ok_and(|output| output.status.success());
        let kinds = if pwsh_available {
            vec![ShellKind::Cmd, ShellKind::Pwsh]
        } else {
            eprintln!("skipping optional PowerShell 7 console: pwsh.exe not installed");
            vec![ShellKind::Cmd]
        };
        for kind in kinds {
            let dir = TempDir::new("conpty-interactive");
            let (terminal, child) =
                pty::open(dir.path(), kind, &Session::session_environment(None)).unwrap();
            let session = Session::assemble(
                Started {
                    process: WindowsProcess::Pty(child),
                },
                Some(terminal),
                kind,
                "\r",
            )
            .unwrap();
            assert!(
                session.probe(),
                "{}: {}",
                kind.session_label(),
                session.recent(2048)
            );
            let (question, check) = match kind {
                ShellKind::Pwsh => ("$KV_ANS = Read-Host 'pick-value'\r", "echo \"got $KV_ANS\""),
                _ => ("set /p KV_ANS=pick-value: \r", "echo got %KV_ANS%"),
            };
            session.type_text(question).unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            while !session.recent(2048).contains("pick-value") && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            assert!(session.recent(2048).contains("pick-value"));
            session.type_text("apple\r").unwrap();
            let ExecEnd::Ran { code, output } = session.exec(
                check,
                Duration::from_secs(10),
                &std::sync::atomic::AtomicBool::new(false),
            ) else {
                panic!("{}: {}", kind.session_label(), session.recent(2048));
            };
            assert_eq!(code, 0);
            assert!(
                output.contains("got apple"),
                "{}: {output}",
                kind.session_label()
            );
        }
    }

    #[test]
    fn session_exec_works_on_a_spawned_thread() {
        let dir = TempDir::new("session-thread");
        let session = std::sync::Arc::new(Session::open(dir.path(), ShellKind::Cmd, None).unwrap());
        let worker = {
            let session = session.clone();
            std::thread::spawn(move || {
                session.exec(
                    "echo thread-ok",
                    Duration::from_secs(10),
                    &std::sync::atomic::AtomicBool::new(false),
                )
            })
        };
        match worker.join().unwrap() {
            ExecEnd::Ran { code, output } => {
                assert_eq!(code, 0);
                assert!(output.contains("thread-ok"), "{output}");
            }
            end => panic!("{end:?}"),
        }
    }
}
