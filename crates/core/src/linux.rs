#![allow(unsafe_code)]
//! Linux command confinement: one persistent user+network namespace per
//! security core, a small holder process inside it, and a hidden runner mode
//! of this same binary which joins that network namespace before making its
//! own user and PID namespaces. Landlock supplies the write-only filesystem
//! policy; a small seccomp filter closes the pathname Unix-socket bypass.
//!
//! Everything unsafe or Linux-specific belongs here so the rest of the core
//! stays platform-independent.

use std::ffi::CString;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const RUNNER_FLAG: &str = "--linux-runner";
const HOLDER_FLAG: &str = "--linux-holder";
const PROXY_PORT_BASE: u16 = 38000;
const PROXY_PORT_SPAN: u16 = 2000;
const CONTROL_READY_TIMEOUT: Duration = Duration::from_secs(5);
static WORKSPACE_ROOT: OnceLock<PathBuf> = OnceLock::new();

/// The core process serves exactly one workspace. Knowing it lets the runtime
/// sockets live outside the tree whose recursive write rule commands receive.
pub fn initialize_workspace_root(root: &Path) {
    let root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let _ = WORKSPACE_ROOT.set(root);
}

#[derive(Clone)]
pub struct ReadyInfo {
    pub holder_pid: u32,
    pub proxy_port: u16,
    pub control: PathBuf,
}

enum SandboxState {
    Untested,
    Unsupported(String),
    Ready { child: Child, info: ReadyInfo },
}

struct Sandbox {
    state: SandboxState,
}

impl Sandbox {
    fn new() -> Self {
        Self {
            state: SandboxState::Untested,
        }
    }
}

fn sandbox() -> &'static Mutex<Sandbox> {
    static SANDBOX: OnceLock<Mutex<Sandbox>> = OnceLock::new();
    SANDBOX.get_or_init(|| Mutex::new(Sandbox::new()))
}

fn io_error(message: impl Into<String>) -> io::Error {
    io::Error::other(message.into())
}

fn errno_error(action: &str) -> io::Error {
    io_error(format!("{action}: {}", io::Error::last_os_error()))
}

fn runtime_dir() -> Result<PathBuf, String> {
    static DIR: OnceLock<Result<PathBuf, String>> = OnceLock::new();
    DIR.get_or_init(|| {
        let mut candidates = Vec::new();
        if let Some(path) = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from) {
            if path.is_absolute() && path.is_dir() {
                candidates.push(path);
            }
        }
        if let Some(path) = std::env::var_os("HOME").map(PathBuf::from) {
            if path.is_absolute() && path.is_dir() {
                candidates.push(path);
            }
        }
        let tmp = PathBuf::from("/tmp");
        if tmp.is_dir() {
            candidates.push(tmp);
        }
        if candidates.is_empty() {
            return Err(
                "no XDG_RUNTIME_DIR, HOME or /tmp for the Linux sandbox runtime".to_owned(),
            );
        }
        let inside_workspace = |base: &Path| {
            let Some(workspace) = WORKSPACE_ROOT.get() else {
                return false;
            };
            fs::canonicalize(base)
                .map(|base| base.starts_with(workspace))
                .unwrap_or(false)
        };
        let base = candidates
            .iter()
            .find(|base| !inside_workspace(base))
            .unwrap_or(&candidates[0])
            .clone();
        let mut random = [0u8; 4];
        getrandom::fill(&mut random).map_err(|_| "could not get randomness".to_owned())?;
        let dir = base.join(format!(
            ".kaelvik-linux-{}-{:08x}",
            std::process::id(),
            u32::from_ne_bytes(random)
        ));
        fs::create_dir_all(&dir)
            .map_err(|error| format!("cannot create {}: {error}", dir.display()))?;
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = fs::metadata(&dir)
            .map_err(|error| error.to_string())?
            .permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&dir, permissions).map_err(|error| error.to_string())?;
        if dir.as_os_str().len() > 70 {
            return Err("the Linux sandbox socket path would be too long".to_owned());
        }
        Ok(dir)
    })
    .clone()
}

pub fn proxy_socket_path() -> Option<PathBuf> {
    runtime_dir().ok().map(|dir| dir.join("proxy.sock"))
}

fn control_socket_path() -> Result<PathBuf, String> {
    runtime_dir().map(|dir| dir.join("control.sock"))
}

pub fn cleanup() {
    let mut state = match sandbox().lock() {
        Ok(state) => state,
        Err(_) => return,
    };
    if let SandboxState::Ready { child, .. } = &mut state.state {
        let _ = child.kill();
        let _ = child.wait();
    }
    state.state = SandboxState::Untested;
    if let Ok(dir) = runtime_dir() {
        let _ = fs::remove_dir_all(runtime_mask_dir(&dir));
        let _ = fs::remove_dir_all(dir);
    }
}

/// Whether the platform passed the real one-time probe. The probe starts the
/// actual holder and one actual runner, rather than inspecting kernel release
/// numbers or configuration files.
pub fn network_enforced() -> bool {
    prepare().is_ok()
}

/// Whether this process once proved the enforced shape and therefore must
/// fail closed for later restricted commands even if the holder has since
/// died. This is intentionally separate from the live state reported to the
/// user: a dead holder must not send commands down the advisory path, but it
/// also is not currently enforcing anything.
pub fn network_enforcement_required() -> bool {
    probe_passed().load(Ordering::SeqCst) || prepare().is_ok()
}

fn probe_passed() -> &'static AtomicBool {
    static PROBE_PASSED: AtomicBool = AtomicBool::new(false);
    &PROBE_PASSED
}

fn prepare() -> Result<ReadyInfo, String> {
    let mut guard = sandbox()
        .lock()
        .map_err(|_| "sandbox state lock poisoned".to_owned())?;
    if let SandboxState::Ready { child, info } = &mut guard.state {
        match child.try_wait() {
            Ok(None) => return Ok(info.clone()),
            Ok(Some(status)) => {
                let error = format!("the Linux sandbox holder exited unexpectedly ({status})");
                guard.state = SandboxState::Unsupported(error.clone());
                return Err(error);
            }
            Err(error) => return Err(format!("cannot inspect the Linux sandbox holder: {error}")),
        }
    }
    if let SandboxState::Unsupported(error) = &guard.state {
        return Err(error.clone());
    }

    match probe() {
        Ok((child, info)) => {
            guard.state = SandboxState::Ready {
                child,
                info: info.clone(),
            };
            probe_passed().store(true, Ordering::SeqCst);
            start_publisher(info.clone());
            Ok(info)
        }
        Err(error) => {
            eprintln!("kaelvik linux sandbox probe failed: {error}");
            guard.state = SandboxState::Unsupported(error.clone());
            Err(error)
        }
    }
}

fn probe() -> Result<(Child, ReadyInfo), String> {
    let dir = runtime_dir()?;
    let control = control_socket_path()?;
    let _ = fs::remove_file(&control);
    let proxy = dir.join("proxy.sock");
    // Run the already-executable inode rather than its pathname. A confined
    // command may control the workspace directory; if the core binary were
    // ever run from there, re-executing the path would let command code
    // replace the trusted holder/runner binary between commands.
    let executable = Path::new("/proc/self/exe");
    let mut child = Command::new(executable)
        .arg(HOLDER_FLAG)
        .arg(&control)
        .arg(&proxy)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|error| format!("cannot start the Linux sandbox holder: {error}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or("the Linux sandbox holder has no result pipe")?;
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let read = BufReader::new(stdout).read_line(&mut line);
        let _ = send.send((read, line));
    });
    let (read, line) = match receive.recv_timeout(CONTROL_READY_TIMEOUT) {
        Ok((read, line)) => (read, line),
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("the Linux sandbox holder readiness probe timed out".to_owned());
        }
    };
    match read {
        Ok(0) | Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("the Linux sandbox holder exited before reporting readiness".to_owned());
        }
        Ok(_) => {}
    }
    let value: serde_json::Value = serde_json::from_str(line.trim()).map_err(|_| {
        format!(
            "the Linux sandbox holder reported unreadable state: {}",
            line.trim()
        )
    })?;
    if let Some(error) = value.get("error").and_then(serde_json::Value::as_str) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("Linux sandbox probe failed: {error}"));
    }
    let proxy_port = value
        .get("proxy_port")
        .and_then(serde_json::Value::as_u64)
        .and_then(|port| u16::try_from(port).ok())
        .ok_or("the Linux sandbox holder did not report its proxy port")?;
    let pid = value
        .get("pid")
        .and_then(serde_json::Value::as_u64)
        .and_then(|pid| u32::try_from(pid).ok())
        .ok_or("the Linux sandbox holder did not report its namespace pid")?;
    let info = ReadyInfo {
        holder_pid: pid,
        proxy_port,
        control,
    };
    let outcome = probe_runner(&info)
        .and_then(|_| {
            control_listeners(&info)
                .map(|_| ())
                .map_err(|error| format!("Linux sandbox control probe failed: {error}"))
        })
        .and_then(|_| {
            control_fd_probe(&info)
                .map_err(|error| format!("Linux sandbox descriptor-passing probe failed: {error}"))
        });
    if let Err(error) = outcome {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok((child, info))
}

fn probe_runner(info: &ReadyInfo) -> Result<(), String> {
    let child = spawn_runner(
        Path::new("/tmp"),
        "true",
        Some(info),
        &[],
        Stdio::null(),
        Stdio::null(),
        Stdio::piped(),
    )?;
    wait_probe(child, "runner")
}

fn probe_open_runner() -> Result<(), String> {
    let child = spawn_runner(
        Path::new("/tmp"),
        "true",
        None,
        &[],
        Stdio::null(),
        Stdio::null(),
        Stdio::piped(),
    )?;
    wait_probe(child, "filesystem runner")
}

fn wait_probe(mut child: Child, what: &str) -> Result<(), String> {
    let mut stderr = child.stderr.take();
    let detail = |stderr: &mut Option<std::process::ChildStderr>| {
        let mut text = String::new();
        if let Some(stderr) = stderr.as_mut() {
            let _ = stderr.read_to_string(&mut text);
        }
        let text = text.trim();
        if text.is_empty() {
            String::new()
        } else {
            format!(": {text}")
        }
    };
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => {
                return Err(format!(
                    "Linux sandbox {what} probe exited with {status}{}",
                    detail(&mut stderr)
                ))
            }
            Ok(None) if started.elapsed() < CONTROL_READY_TIMEOUT => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "Linux sandbox {what} probe timed out{}",
                    detail(&mut stderr)
                ));
            }
            Err(error) => return Err(format!("Linux sandbox {what} probe failed: {error}")),
        }
    }
}

fn spawn_runner(
    root: &Path,
    command: &str,
    info: Option<&ReadyInfo>,
    environment: &[(String, String)],
    stdin: Stdio,
    stdout: Stdio,
    stderr: Stdio,
) -> Result<Child, String> {
    // See the holder spawn above: execute the live inode, not a path a
    // workspace-writable command could replace.
    let executable = Path::new("/proc/self/exe");
    let scratch = scratch_tmp().ok_or("no runtime scratch directory for the Linux sandbox")?;
    let mut process = Command::new(executable);
    process
        .arg(RUNNER_FLAG)
        .arg(root)
        .arg(info.map_or("0".to_owned(), |info| info.holder_pid.to_string()))
        .arg(info.map_or("0".to_owned(), |info| info.proxy_port.to_string()))
        .arg(scratch)
        .arg(command)
        // Linked directories follow the command: the runner is another process
        // and reads its write boundary from these arguments alone (ADR 0092).
        .args(crate::shell::linked(root))
        .stdin(stdin)
        .stdout(stdout)
        .stderr(stderr)
        .process_group(0);
    // Nothing of the core's own environment: keys and tokens must never reach
    // a command. The runner hands what it gets down to the shell inside.
    crate::shell::scrub_environment(&mut process);
    for (name, value) in environment {
        process.env(name, value);
    }
    process
        .spawn()
        .map_err(|error| format!("cannot start the Linux sandbox runner: {error}"))
}

/// Starts a network-restricted command. The caller receives the hidden runner
/// process; inside it, the actual shell is already confined.
pub fn start_networked(
    root: &Path,
    command: &str,
    environment: &[(String, String)],
    stdin: bool,
) -> Result<Child, String> {
    let info = prepare()?;
    spawn_runner(
        root,
        command,
        Some(&info),
        environment,
        input(stdin),
        Stdio::piped(),
        Stdio::piped(),
    )
}

/// Starts an open-network command through the filesystem boundary when the
/// shape probes. If the platform cannot do it, `Ok(None)` asks the caller to
/// use its ordinary advisory path.
pub fn filesystem_enforced() -> bool {
    static OPEN: OnceLock<bool> = OnceLock::new();
    *OPEN.get_or_init(|| probe_open_runner().is_ok())
}

pub fn start_open(
    root: &Path,
    command: &str,
    environment: &[(String, String)],
    stdin: bool,
) -> Result<Option<Child>, String> {
    if !filesystem_enforced() {
        return Ok(None);
    }
    spawn_runner(
        root,
        command,
        None,
        environment,
        input(stdin),
        Stdio::piped(),
        Stdio::piped(),
    )
    .map(Some)
}

/// A pipe for a long-lived program the core talks to (a language server), nothing otherwise.
fn input(piped: bool) -> Stdio {
    if piped {
        Stdio::piped()
    } else {
        Stdio::null()
    }
}

/// Hidden holder entry point. It writes one JSON readiness line on stdout;
/// after that stdout is closed and the process serves the in-namespace TCP
/// bridge and the host-pathname control socket.
pub fn holder_main(control: &Path, proxy_socket: &Path) -> i32 {
    match holder_run(control, proxy_socket) {
        Ok(()) => 0,
        Err(error) => {
            let line = serde_json::json!({ "error": error.to_string() });
            println!("{line}");
            70
        }
    }
}

fn holder_run(control: &Path, proxy_socket: &Path) -> io::Result<()> {
    let original_parent = unsafe { libc::getppid() };
    unsafe {
        libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0);
    }
    let uid = unsafe { libc::geteuid() };
    let gid = unsafe { libc::getegid() };
    if unsafe { libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNET) } != 0 {
        return Err(errno_error("unshare user+network namespaces"));
    }
    write_identity_maps(uid, gid)
        .map_err(|error| io_error(format!("identity user map: {error}")))?;
    loopback_up().map_err(|error| io_error(format!("loopback setup: {error}")))?;

    let port = bind_proxy_port()?;
    let proxy_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))?;
    // Binding is not enough: the probe must know the namespace loopback is
    // really up before any runner is allowed to rely on it.
    let probe = TcpStream::connect((Ipv4Addr::LOCALHOST, port))?;
    let (accepted, _) = proxy_listener.accept()?;
    drop((probe, accepted));
    let control_listener = UnixListener::bind(control)?;
    let holder_pid = std::process::id();
    println!(
        "{}",
        serde_json::json!({ "ok": true, "pid": holder_pid, "proxy_port": port })
    );
    io::stdout().flush()?;

    std::thread::spawn(move || control_loop(control_listener));
    let watchdog_path = control.to_path_buf();
    std::thread::spawn(move || loop {
        // Reparenting to pid 1 is a orphaning signal only when the parent was
        // not already pid 1; inside containers the legitimate parent often is.
        if (original_parent != 1 && unsafe { libc::getppid() } == 1) || !watchdog_path.exists() {
            std::process::exit(0);
        }
        std::thread::sleep(Duration::from_secs(1));
    });
    proxy_loop(proxy_listener, proxy_socket.to_path_buf())
}

fn write_identity_maps(uid: u32, gid: u32) -> Result<(), String> {
    if let Err(error) = fs::write("/proc/self/setgroups", "deny") {
        if error.kind() != io::ErrorKind::NotFound {
            return Err(format!("deny setgroups: {error}"));
        }
    }
    fs::write("/proc/self/gid_map", format!("{gid} {gid} 1"))
        .map_err(|error| format!("gid_map: {error}"))?;
    fs::write("/proc/self/uid_map", format!("{uid} {uid} 1"))
        .map_err(|error| format!("uid_map: {error}"))?;
    Ok(())
}

fn loopback_up() -> io::Result<()> {
    let socket = unsafe { libc::socket(libc::AF_INET, libc::SOCK_DGRAM, 0) };
    if socket < 0 {
        return Err(errno_error("open ioctl socket"));
    }
    let mut request: libc::ifreq = unsafe { std::mem::zeroed() };
    let name = b"lo";
    request.ifr_name[..name.len()].copy_from_slice(unsafe {
        std::slice::from_raw_parts(name.as_ptr().cast::<libc::c_char>(), name.len())
    });
    if unsafe { libc::ioctl(socket, libc::SIOCGIFFLAGS as libc::Ioctl, &mut request) } != 0 {
        let error = errno_error("read loopback flags");
        unsafe { libc::close(socket) };
        return Err(error);
    }
    unsafe {
        request.ifr_ifru.ifru_flags |= (libc::IFF_UP | libc::IFF_RUNNING) as i16;
    }
    let result = unsafe { libc::ioctl(socket, libc::SIOCSIFFLAGS as libc::Ioctl, &request) };
    unsafe { libc::close(socket) };
    if result != 0 {
        return Err(errno_error("bring loopback up"));
    }
    Ok(())
}

fn bind_proxy_port() -> io::Result<u16> {
    let pid = u16::try_from(std::process::id() % u32::from(PROXY_PORT_SPAN)).unwrap_or(0);
    for offset in 0..PROXY_PORT_SPAN {
        let port = PROXY_PORT_BASE + (pid + offset) % PROXY_PORT_SPAN;
        if TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_ok() {
            return Ok(port);
        }
    }
    Err(io_error(
        "no loopback port available for the sandbox proxy bridge",
    ))
}

fn proxy_loop(listener: TcpListener, upstream: PathBuf) -> ! {
    const MAX_BRIDGE_CONNECTIONS: usize = 128;
    let busy = Arc::new(AtomicUsize::new(0));
    for accepted in listener.incoming().flatten() {
        // A confined command may open as many bridge connections as it likes.
        // Bound the threads they can consume; the proxy itself applies the
        // same connection limit on the host side.
        if busy.fetch_add(1, Ordering::SeqCst) >= MAX_BRIDGE_CONNECTIONS {
            busy.fetch_sub(1, Ordering::SeqCst);
            continue;
        }
        let upstream = upstream.clone();
        let busy = Arc::clone(&busy);
        std::thread::spawn(move || {
            if let Ok(host) = UnixStream::connect(upstream) {
                copy_pair(accepted.as_raw_fd(), host.as_raw_fd());
            }
            busy.fetch_sub(1, Ordering::SeqCst);
        });
    }
    std::process::exit(70);
}

fn control_loop(listener: UnixListener) {
    for stream in listener.incoming().flatten() {
        std::thread::spawn(move || {
            let _ = control_request(stream);
        });
    }
}

fn control_request(stream: UnixStream) -> io::Result<()> {
    let (request, fd) = recv_with_optional_fd(&stream)?;
    let request = String::from_utf8_lossy(&request).trim().to_owned();
    if request == "F" {
        if fd.is_some() {
            (&stream).write_all(b"OK\n")?;
        } else {
            (&stream).write_all(b"ERR missing fd\n")?;
        }
        return Ok(());
    }
    if request == "L" {
        let listeners = namespace_listeners().unwrap_or_default();
        let body = serde_json::to_vec(&listeners).map_err(io::Error::other)?;
        (&stream).write_all(&body)?;
        return Ok(());
    }
    let Some((family, port)) = request
        .strip_prefix('C')
        .and_then(|rest| rest.split_once(' '))
        .and_then(|(family, port)| Some((family.to_owned(), port.parse::<u16>().ok()?)))
    else {
        (&stream).write_all(b"ERR bad request\n")?;
        return Ok(());
    };
    let Some(fd) = fd else {
        (&stream).write_all(b"ERR missing fd\n")?;
        return Ok(());
    };
    let address = match family.as_str() {
        "4" => SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
        "6" => SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port),
        _ => {
            (&stream).write_all(b"ERR bad family\n")?;
            return Ok(());
        }
    };
    let target = match TcpStream::connect_timeout(&address, Duration::from_secs(2)) {
        Ok(target) => target,
        Err(error) => {
            (&stream).write_all(format!("ERR {error}\n").as_bytes())?;
            return Ok(());
        }
    };
    (&stream).write_all(b"OK\n")?;
    drop(stream);
    copy_pair(fd.as_raw_fd(), target.as_raw_fd());
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
struct NamespaceListener {
    family: u8,
    port: u16,
    dual: bool,
}

fn namespace_listeners() -> io::Result<Vec<NamespaceListener>> {
    let mut found = Vec::new();
    for line in fs::read_to_string("/proc/self/net/tcp")?.lines().skip(1) {
        if let Some(port) = proc_tcp_listener_port(line) {
            found.push(NamespaceListener {
                family: 4,
                port,
                dual: false,
            });
        }
    }
    if let Ok(text) = fs::read_to_string("/proc/self/net/tcp6") {
        for line in text.lines().skip(1) {
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() < 4 || fields[3] != "0A" {
                continue;
            }
            let Some((address, port_hex)) = fields[1].split_once(':') else {
                continue;
            };
            let Ok(port) = u16::from_str_radix(port_hex, 16) else {
                continue;
            };
            let wildcard = address.bytes().all(|byte| byte == b'0');
            found.push(NamespaceListener {
                family: 6,
                port,
                dual: wildcard,
            });
        }
    }
    found.sort_by_key(|listener| (listener.port, listener.family));
    found.dedup();
    Ok(found)
}

fn proc_tcp_listener_port(line: &str) -> Option<u16> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    if fields.len() < 4 || fields[3] != "0A" {
        return None;
    }
    let (_, port) = fields[1].split_once(':')?;
    u16::from_str_radix(port, 16).ok()
}

#[repr(C, align(8))]
struct ControlBuffer([u8; 64]);

fn recv_with_optional_fd(stream: &UnixStream) -> io::Result<(Vec<u8>, Option<OwnedFd>)> {
    let mut bytes = [0u8; 256];
    let mut iov = libc::iovec {
        iov_base: bytes.as_mut_ptr().cast(),
        iov_len: bytes.len(),
    };
    let fd_len = std::mem::size_of::<RawFd>() as libc::c_uint;
    let space = unsafe { libc::CMSG_SPACE(fd_len) } as usize;
    if space > 64 {
        return Err(io_error("SCM_RIGHTS control buffer is too small"));
    }
    let mut control = ControlBuffer([0u8; 64]);
    let mut message: libc::msghdr = unsafe { std::mem::zeroed() };
    message.msg_iov = &mut iov;
    message.msg_iovlen = 1;
    message.msg_control = control.0.as_mut_ptr().cast();
    message.msg_controllen = control.0.len() as _;
    let count = unsafe { libc::recvmsg(stream.as_raw_fd(), &mut message, 0) };
    if count < 0 {
        return Err(errno_error("recvmsg control request"));
    }
    let mut fd = None;
    if message.msg_controllen as usize >= unsafe { libc::CMSG_LEN(fd_len) } as usize {
        let header = unsafe { libc::CMSG_FIRSTHDR(&message) };
        if !header.is_null() {
            let data = unsafe { libc::CMSG_DATA(header) };
            let raw = unsafe { std::ptr::read_unaligned(data.cast::<RawFd>()) };
            if raw >= 0 {
                fd = Some(unsafe { OwnedFd::from_raw_fd(raw) });
            }
        }
    }
    Ok((bytes[..count as usize].to_vec(), fd))
}

fn send_with_optional_fd(stream: &UnixStream, bytes: &[u8], fd: Option<RawFd>) -> io::Result<()> {
    let mut iov = libc::iovec {
        iov_base: bytes.as_ptr() as *mut libc::c_void,
        iov_len: bytes.len(),
    };
    let fd_len = std::mem::size_of::<RawFd>() as libc::c_uint;
    let space = unsafe { libc::CMSG_SPACE(fd_len) } as usize;
    if space > 64 {
        return Err(io_error("SCM_RIGHTS control buffer is too small"));
    }
    let mut control = ControlBuffer([0u8; 64]);
    let control_len = if fd.is_some() { space } else { 0 };
    let mut message: libc::msghdr = unsafe { std::mem::zeroed() };
    message.msg_iov = &mut iov;
    message.msg_iovlen = 1;
    message.msg_control = if control_len == 0 {
        std::ptr::null_mut()
    } else {
        control.0.as_mut_ptr().cast()
    };
    message.msg_controllen = control_len as _;
    if let Some(raw) = fd {
        let header = unsafe { libc::CMSG_FIRSTHDR(&message) };
        if header.is_null() {
            return Err(io_error("cannot build SCM_RIGHTS control message"));
        }
        unsafe {
            (*header).cmsg_level = libc::SOL_SOCKET;
            (*header).cmsg_type = libc::SCM_RIGHTS;
            (*header).cmsg_len = libc::CMSG_LEN(fd_len) as _;
            std::ptr::write_unaligned(libc::CMSG_DATA(header).cast::<RawFd>(), raw);
        }
    }
    let sent = unsafe { libc::sendmsg(stream.as_raw_fd(), &message, 0) };
    if sent < 0 {
        return Err(errno_error("sendmsg control request"));
    }
    if sent as usize != bytes.len() {
        return Err(io_error("short SCM_RIGHTS control write"));
    }
    Ok(())
}

fn connect_control(path: &Path) -> io::Result<UnixStream> {
    let stream = UnixStream::connect(path)?;
    stream.set_read_timeout(Some(CONTROL_READY_TIMEOUT))?;
    stream.set_write_timeout(Some(CONTROL_READY_TIMEOUT))?;
    Ok(stream)
}

fn control_fd_probe(info: &ReadyInfo) -> io::Result<()> {
    let file = File::open("/dev/null")?;
    let stream = connect_control(&info.control)?;
    send_with_optional_fd(&stream, b"F\n", Some(file.as_raw_fd()))?;
    let mut response = [0u8; 32];
    let count = (&stream).read(&mut response)?;
    if response[..count].starts_with(b"OK") {
        Ok(())
    } else {
        Err(io_error("SCM_RIGHTS probe failed"))
    }
}

fn control_listeners(info: &ReadyInfo) -> io::Result<Vec<NamespaceListener>> {
    let stream = connect_control(&info.control)?;
    send_with_optional_fd(
        &stream, b"L
", None,
    )?;
    let mut response = Vec::new();
    (&stream).read_to_end(&mut response)?;
    serde_json::from_slice(&response).map_err(io::Error::other)
}

fn control_connect(
    info: &ReadyInfo,
    listener: &NamespaceListener,
    accepted: &TcpStream,
) -> io::Result<()> {
    let stream = connect_control(&info.control)?;
    let request = format!("C{} {}\n", listener.family, listener.port);
    send_with_optional_fd(&stream, request.as_bytes(), Some(accepted.as_raw_fd()))?;
    let mut response = [0u8; 256];
    let count = (&stream).read(&mut response)?;
    if response[..count].starts_with(b"OK") {
        Ok(())
    } else {
        Err(io_error(format!(
            "in-namespace connect refused: {}",
            String::from_utf8_lossy(&response[..count]).trim()
        )))
    }
}

fn copy_pair(left: RawFd, right: RawFd) {
    fn dup(fd: RawFd) -> Option<File> {
        let copied = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 3) };
        (copied >= 0).then(|| unsafe { File::from_raw_fd(copied) })
    }
    fn copy_and_shutdown(mut from: File, mut to: File) {
        let _ = io::copy(&mut from, &mut to);
        unsafe { libc::shutdown(to.as_raw_fd(), libc::SHUT_WR) };
    }
    let Some(left_a) = dup(left) else { return };
    let Some(right_a) = dup(right) else { return };
    let Some(left_b) = dup(left) else { return };
    let Some(right_b) = dup(right) else { return };
    let writer = std::thread::spawn(move || copy_and_shutdown(left_a, right_a));
    copy_and_shutdown(right_b, left_b);
    let _ = writer.join();
}

fn start_publisher(info: ReadyInfo) {
    std::thread::spawn(move || publisher_loop(info));
}

fn publisher_loop(info: ReadyInfo) {
    use std::collections::{HashMap, HashSet};
    use std::sync::atomic::{AtomicBool, Ordering};

    struct Published {
        stop: Arc<AtomicBool>,
    }

    let max_ports = 64usize;
    let mut published: HashMap<(u8, u16), Published> = HashMap::new();
    let mut conflicts: HashSet<(u8, u16)> = HashSet::new();
    loop {
        let in_namespace = control_listeners(&info)
            .unwrap_or_default()
            .into_iter()
            .filter(|listener| listener.port != info.proxy_port)
            .collect::<Vec<_>>();
        let wanted: HashSet<(u8, u16)> = in_namespace
            .iter()
            .flat_map(|listener| {
                let mut families = vec![listener.family];
                if listener.dual {
                    families.push(4);
                }
                families
                    .into_iter()
                    .map(|family| (family, listener.port))
                    .collect::<Vec<_>>()
            })
            .collect();
        for key in published.keys().copied().collect::<Vec<_>>() {
            if !wanted.contains(&key) {
                if let Some(entry) = published.remove(&key) {
                    entry.stop.store(true, Ordering::SeqCst);
                }
            }
        }
        for listener in in_namespace {
            let mut families = vec![listener.family];
            if listener.dual {
                families.push(4);
            }
            for family in families {
                if published.len() >= max_ports {
                    continue;
                }
                let key = (family, listener.port);
                if published.contains_key(&key) {
                    continue;
                }
                let address = if family == 4 {
                    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), listener.port)
                } else {
                    SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), listener.port)
                };
                let host = match TcpListener::bind(address) {
                    Ok(host) => host,
                    Err(_) => {
                        if conflicts.insert(key) {
                            eprintln!(
                                "kaelvik: cannot publish in-container port {} on host loopback; the port is already in use",
                                listener.port
                            );
                        }
                        continue;
                    }
                };
                conflicts.remove(&key);
                if host.set_nonblocking(true).is_err() {
                    continue;
                }
                let stop = Arc::new(AtomicBool::new(false));
                let entry_stop = Arc::clone(&stop);
                let info_thread = info.clone();
                let listener_key = NamespaceListener {
                    family,
                    port: listener.port,
                    dual: false,
                };
                std::thread::spawn(move || {
                    while !stop.load(Ordering::SeqCst) {
                        match host.accept() {
                            Ok((accepted, _)) => {
                                let _ = control_connect(&info_thread, &listener_key, &accepted);
                            }
                            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                                std::thread::sleep(Duration::from_millis(50));
                            }
                            Err(_) => std::thread::sleep(Duration::from_millis(100)),
                        }
                    }
                });
                published.insert(key, Published { stop: entry_stop });
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// Hidden runner entry point. It never returns normally: either the shell is
/// exec'ed, or the process exits after forwarding the shell's status.
pub fn runner_main(arguments: &[String]) -> ! {
    let code = match runner_run(arguments) {
        Ok(code) => code,
        Err(error) => {
            eprintln!("kaelvik linux sandbox: {error}");
            126
        }
    };
    std::process::exit(code);
}

fn runner_run(arguments: &[String]) -> Result<i32, String> {
    let [root, holder_pid, proxy_port, scratch, command, linked @ ..] = arguments else {
        return Err("bad runner arguments".to_owned());
    };
    let holder_pid: u32 = holder_pid
        .parse()
        .map_err(|_| "bad holder pid".to_owned())?;
    let proxy_port: u16 = proxy_port
        .parse()
        .map_err(|_| "bad proxy port".to_owned())?;
    if holder_pid != 0 {
        join_network_namespace(holder_pid)?;
    }
    let uid = unsafe { libc::geteuid() };
    let gid = unsafe { libc::getegid() };
    // Create the user namespace first. The PID and mount namespaces made in
    // the second step are then owned by it, which is what lets the trusted
    // init child replace /proc before dropping into the command shell.
    if unsafe { libc::unshare(libc::CLONE_NEWUSER) } != 0 {
        return Err(format!(
            "unshare user namespace: {}",
            io::Error::last_os_error()
        ));
    }
    write_identity_maps(uid, gid)?;
    if unsafe { libc::unshare(libc::CLONE_NEWPID | libc::CLONE_NEWNS) } != 0 {
        return Err(format!(
            "unshare pid+mount namespaces: {}",
            io::Error::last_os_error()
        ));
    }
    let securebits = libc::SECBIT_NOROOT | libc::SECBIT_NOROOT_LOCKED;
    if unsafe { libc::prctl(libc::PR_SET_SECUREBITS, securebits, 0, 0, 0) } != 0 {
        return Err(format!("securebits: {}", io::Error::last_os_error()));
    }
    close_inherited_fds();
    std::env::set_current_dir(root).map_err(|error| format!("chdir {}: {error}", root))?;
    std::env::set_var("TMPDIR", scratch);
    // Many desktop-era tools look here rather than at TMPDIR. Pointing it at
    // the same confined scratch keeps those files writable without opening
    // the user's real runtime directory.
    std::env::set_var("XDG_RUNTIME_DIR", scratch);
    if proxy_port != 0 {
        let proxy = format!("http://127.0.0.1:{proxy_port}");
        for name in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
        ] {
            std::env::set_var(name, &proxy);
        }
        std::env::set_var("NO_PROXY", "127.0.0.1,localhost,::1");
        std::env::set_var("no_proxy", "127.0.0.1,localhost,::1");
        std::env::set_var("NODE_USE_ENV_PROXY", "1");
    }
    let linked: Vec<PathBuf> = linked.iter().map(PathBuf::from).collect();
    spawn_init_and_shell(
        command,
        Path::new(root),
        Path::new(scratch),
        &linked,
        holder_pid != 0,
    )
}

fn join_network_namespace(pid: u32) -> Result<(), String> {
    // Linux requires CAP_SYS_ADMIN both in the network namespace's owner user
    // namespace and in the caller's current user namespace. The owner-euid
    // rule alone therefore is not enough for an unprivileged caller. The
    // runner first enters the holder's user namespace — which the owner-euid
    // rule does permit for the same real user — and only then joins the
    // network namespace. It immediately unshares its own child user namespace
    // before any untrusted command code executes.
    let user_path = format!("/proc/{pid}/ns/user");
    let user = File::open(&user_path).map_err(|error| format!("open {user_path}: {error}"))?;
    if unsafe { libc::setns(user.as_raw_fd(), libc::CLONE_NEWUSER) } != 0 {
        return Err(format!(
            "join holder user namespace: {}",
            io::Error::last_os_error()
        ));
    }
    let path = format!("/proc/{pid}/ns/net");
    let file = File::open(&path).map_err(|error| format!("open {path}: {error}"))?;
    if unsafe { libc::setns(file.as_raw_fd(), libc::CLONE_NEWNET) } != 0 {
        return Err(format!(
            "join network namespace: {}",
            io::Error::last_os_error()
        ));
    }
    Ok(())
}

fn scratch_tmp() -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let dir = runtime_dir().ok()?.join("tmp");
    fs::create_dir_all(&dir).ok()?;
    let mut permissions = fs::metadata(&dir).ok()?.permissions();
    permissions.set_mode(0o700);
    fs::set_permissions(&dir, permissions).ok()?;
    Some(dir)
}

fn open_no_follow(path: &Path, create_dirs: bool, require_dir: bool) -> io::Result<OwnedFd> {
    use std::os::unix::ffi::OsStrExt;
    if !path.is_absolute() {
        return Err(io_error(format!(
            "sandbox path {} is not absolute",
            path.display()
        )));
    }
    let root_name = CString::new("/").map_err(|_| io_error("bad root path"))?;
    let root = unsafe { libc::open(root_name.as_ptr(), libc::O_PATH | libc::O_CLOEXEC) };
    if root < 0 {
        return Err(errno_error("open root for sandbox path"));
    }
    let mut current = unsafe { OwnedFd::from_raw_fd(root) };
    for component in path.components() {
        let name = match component {
            std::path::Component::RootDir => continue,
            std::path::Component::Normal(name) => name,
            std::path::Component::CurDir => continue,
            _ => {
                return Err(io_error(format!(
                    "sandbox path {} has non-normal components",
                    path.display()
                )))
            }
        };
        let name =
            CString::new(name.as_bytes()).map_err(|_| io_error("sandbox path contains NUL"))?;
        loop {
            let opened = unsafe {
                libc::openat(
                    current.as_raw_fd(),
                    name.as_ptr(),
                    libc::O_PATH | libc::O_CLOEXEC | libc::O_NOFOLLOW,
                )
            };
            if opened >= 0 {
                current = unsafe { OwnedFd::from_raw_fd(opened) };
                break;
            }
            let error = io::Error::last_os_error();
            if !(create_dirs && error.raw_os_error() == Some(libc::ENOENT)) {
                return Err(io_error(format!(
                    "open {} without following symlinks: {error}",
                    path.display()
                )));
            }
            let made = unsafe { libc::mkdirat(current.as_raw_fd(), name.as_ptr(), 0o700) };
            if made != 0 {
                let mkdir_error = io::Error::last_os_error();
                if mkdir_error.raw_os_error() != Some(libc::EEXIST) {
                    return Err(io_error(format!(
                        "create {} without following symlinks: {mkdir_error}",
                        path.display()
                    )));
                }
            }
        }
    }
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(current.as_raw_fd(), &mut stat) } != 0 {
        return Err(errno_error("inspect pinned sandbox path"));
    }
    let is_dir = (stat.st_mode & libc::S_IFMT) == libc::S_IFDIR;
    if require_dir && !is_dir {
        return Err(io_error(format!(
            "sandbox path {} is not a directory",
            path.display()
        )));
    }
    Ok(current)
}

fn runtime_mask_dir(runtime: &Path) -> PathBuf {
    let name = runtime
        .file_name()
        .map(|name| format!("{}.mask", name.to_string_lossy()))
        .unwrap_or_else(|| "kaelvik-linux.mask".to_owned());
    runtime.with_file_name(name)
}

/// Credential material is hidden rather than merely unreadable: each
/// credential directory in the user's home is covered with a bind of the
/// empty mask directory, each credential file with a bind of an empty file,
/// so nothing inside the namespace can reach them whatever it runs. A path
/// that does not exist has nothing to protect; one that exists but will not
/// mask fails the command rather than falling back to exposure.
fn mask_credentials(scratch: &Path) -> io::Result<()> {
    let mut paths: Vec<String> = std::env::var_os("HOME")
        .map(PathBuf::from)
        .map(|home| crate::policy::credential_paths(&home.to_string_lossy()))
        .unwrap_or_default();
    // Paths the host forbids outright (the control plane's own state for an
    // unattended run) hide exactly the way credentials do.
    paths.extend(crate::policy::extra_denied_reads());
    if paths.is_empty() {
        return Ok(());
    }
    let Some(runtime) = scratch.parent() else {
        return Err(io_error("scratch has no runtime parent"));
    };
    let mask = runtime_mask_dir(runtime);
    let empty_file = mask.join("empty");
    if fs::metadata(&empty_file).is_err() {
        fs::write(&empty_file, b"")?;
    }
    for path in paths {
        let target = PathBuf::from(&path);
        if fs::symlink_metadata(&target).is_err() {
            continue;
        }
        // Classify by what the path resolves to, not by the entry itself:
        // with dotfiles managers ~/.ssh and friends are symlinks, and the
        // mount target resolves with them — covering a directory with the
        // empty file because the link itself is not a directory makes the
        // mount fail, and with it the whole command. A dangling link hides
        // nothing readable either way.
        let Ok(resolved) = fs::metadata(&target) else {
            continue;
        };
        let source = if resolved.is_dir() {
            mask.as_os_str().as_encoded_bytes().to_vec()
        } else {
            empty_file.as_os_str().as_encoded_bytes().to_vec()
        };
        let source = CString::new(source).map_err(|_| io_error("bad credential mask path"))?;
        let target_c = CString::new(target.as_os_str().as_encoded_bytes())
            .map_err(|_| io_error("bad credential target path"))?;
        if unsafe {
            libc::mount(
                source.as_ptr(),
                target_c.as_ptr(),
                std::ptr::null(),
                libc::MS_BIND,
                std::ptr::null(),
            )
        } != 0
        {
            return Err(errno_error(&format!("mask credential path {path}")));
        }
    }
    Ok(())
}

fn isolate_runtime(scratch: &Path) -> io::Result<()> {
    let Some(runtime) = scratch.parent() else {
        return Err(io_error("scratch has no runtime parent"));
    };
    let mask = runtime_mask_dir(runtime);
    let mask_fd = open_no_follow(&mask, true, true)?;
    let mask_fd_path = format!("/proc/self/fd/{}", mask_fd.as_raw_fd());
    let source = CString::new(mask_fd_path.as_bytes())
        .map_err(|_| io_error("bad runtime mask descriptor path"))?;
    let target = CString::new(runtime.as_os_str().as_encoded_bytes())
        .map_err(|_| io_error("bad runtime path"))?;
    // The runtime directory holds the control and proxy sockets. It can
    // legitimately sit beneath the workspace (for example when the project is
    // the user's home), where a recursive Landlock rule would otherwise make
    // those sockets writable. Cover it with a bind of the empty sibling mask;
    // the mask is also where scratch files really live, so scratch contents
    // still persist across commands of this core without exposing the sockets.
    if unsafe {
        libc::mount(
            source.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            libc::MS_BIND | libc::MS_REC,
            std::ptr::null(),
        )
    } != 0
    {
        return Err(errno_error("mask sandbox runtime"));
    }
    open_no_follow(scratch, true, true)?;
    Ok(())
}

fn path_has_symlink_below(base: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(base) else {
        return true;
    };
    let mut current = base.to_path_buf();
    for component in relative.components() {
        current.push(component.as_os_str());
        if fs::symlink_metadata(&current)
            .map(|metadata| metadata.file_type().is_symlink())
            .unwrap_or(false)
        {
            return true;
        }
    }
    false
}

fn landlock_writable(root: &Path, scratch: &Path, linked: &[PathBuf]) -> Vec<PathBuf> {
    let mut paths = vec![
        root.to_path_buf(),
        PathBuf::from("/dev/null"),
        PathBuf::from("/dev/shm"),
    ];
    // What the person linked to the workspace; one that has gone away is
    // dropped by the canonicalization below and by the rule loop's open.
    paths.extend(linked.iter().cloned());
    // Commands get one private scratch temporary directory, not all of /tmp:
    // /tmp may be the parent of the control runtime on a minimal host, and a
    // writable parent would let a command interfere with the control sockets.
    // The core chooses this directory so every runner shares the same one.
    paths.push(scratch.to_path_buf());
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        if let Ok(home) = fs::canonicalize(home) {
            for relative in [
                ".npm",
                ".cache",
                ".cargo/registry",
                ".cargo/git",
                ".local/share/pnpm/store",
                ".pnpm-store",
            ] {
                let path = home.join(relative);
                // Never turn a cache symlink into a write rule for its target:
                // that would make `~/.cache -> /etc` a confinement escape.
                // Creation and the eventual rule both use no-follow pinned
                // descriptors, so a later swap cannot race this check.
                if open_no_follow(&path, true, true).is_err() {
                    continue;
                }
                if path_has_symlink_below(&home, &path) {
                    continue;
                }
                if let Ok(path) = fs::canonicalize(&path) {
                    if path.starts_with(&home) {
                        paths.push(path);
                    }
                }
            }
        }
    }
    paths
        .into_iter()
        .filter_map(|path| fs::canonicalize(path).ok())
        .collect()
}

fn apply_landlock(root: &Path, scratch: &Path, linked: &[PathBuf]) -> Result<(), String> {
    use landlock::{
        AccessFs, LandlockStatus, PathBeneath, Ruleset, RulesetAttr, RulesetCreatedAttr, ABI,
    };
    // Ask for every write-class control this crate knows; the compatibility
    // layer intersects it with the running kernel's ABI. ABI v3 is the
    // baseline because earlier ABIs cannot express every truncate path.
    let abi = ABI::V10;
    let write = AccessFs::from_write(abi);
    let file_write = write & AccessFs::from_file(abi);
    let ruleset = Ruleset::default()
        .handle_access(write)
        .map_err(|error| format!("write rights unsupported: {error}"))?;
    let mut created = ruleset
        .create()
        .map_err(|error| format!("create ruleset: {error}"))?;
    let mut any = false;
    for path in landlock_writable(root, scratch, linked) {
        let is_null = path == Path::new("/dev/null");
        let required = path == root || path == scratch;
        let fd = match open_no_follow(&path, !is_null, !is_null) {
            Ok(fd) => fd,
            Err(error) if required => {
                return Err(format!(
                    "pin {} without following symlinks: {error}",
                    path.display()
                ))
            }
            Err(_) => continue,
        };
        let access = if is_null { file_write } else { write };
        match created.add_rule(PathBeneath::new(fd, access)) {
            Ok(next) => {
                created = next;
                any = true;
            }
            Err(error) => return Err(format!("allow {}: {error}", path.display())),
        }
    }
    if !any {
        return Err("no writable path could be added".to_owned());
    }
    let status = created
        .restrict_self()
        .map_err(|error| format!("restrict self: {error}"))?;
    match status.landlock {
        LandlockStatus::Available { effective_abi, .. } if effective_abi >= ABI::V3 => Ok(()),
        LandlockStatus::Available { effective_abi, .. } => Err(format!(
            "Landlock ABI {effective_abi:?} is older than the v3 write-confine baseline"
        )),
        status => Err(format!(
            "Landlock is unavailable for the write confine: {status:?}"
        )),
    }
}

enum Bpf {
    Ld(u32),
    And(u32),
    Jeq(u32, &'static str, &'static str),
    Label(&'static str),
    Ret(u32),
}

fn bpf_assemble(instructions: &[Bpf]) -> Result<Vec<libc::sock_filter>, String> {
    let mut labels = std::collections::HashMap::new();
    let mut position = 0usize;
    for instruction in instructions {
        match instruction {
            Bpf::Label(label) => {
                if labels.insert(*label, position).is_some() {
                    return Err(format!("duplicate seccomp label {label}"));
                }
            }
            _ => position += 1,
        }
    }
    let mut output = Vec::new();
    let mut index = 0usize;
    for instruction in instructions {
        let filter = match *instruction {
            Bpf::Label(_) => continue,
            Bpf::Ld(offset) => libc::sock_filter {
                code: 0x20,
                jt: 0,
                jf: 0,
                k: offset,
            },
            Bpf::And(mask) => libc::sock_filter {
                code: 0x54,
                jt: 0,
                jf: 0,
                k: mask,
            },
            Bpf::Jeq(value, yes, no) => {
                let jump = |target: &'static str| -> Result<u8, String> {
                    let target = labels
                        .get(target)
                        .copied()
                        .ok_or_else(|| format!("missing seccomp label {target}"))?;
                    if target <= index {
                        return Err("seccomp jumps must be forward".to_owned());
                    }
                    u8::try_from(target - index - 1).map_err(|_| "seccomp jump too far".to_owned())
                };
                libc::sock_filter {
                    code: 0x15,
                    jt: jump(yes)?,
                    jf: jump(no)?,
                    k: value,
                }
            }
            Bpf::Ret(value) => libc::sock_filter {
                code: 0x06,
                jt: 0,
                jf: 0,
                k: value,
            },
        };
        output.push(filter);
        index += 1;
    }
    Ok(output)
}

fn seccomp_program(restricted_network: bool) -> Result<Vec<libc::sock_filter>, String> {
    const SECCOMP_RET_ALLOW: u32 = 0x7fff0000;
    const SECCOMP_RET_ERRNO: u32 = 0x00050000;
    const SECCOMP_RET_KILL: u32 = 0x80000000;
    const EPERM: u32 = 1;
    const ENOSYS: u32 = 38;
    const CLONE3: u32 = 435;
    const NAMESPACE_FLAGS: u32 = libc::CLONE_NEWNS as u32
        | libc::CLONE_NEWCGROUP as u32
        | libc::CLONE_NEWUTS as u32
        | libc::CLONE_NEWIPC as u32
        | libc::CLONE_NEWUSER as u32
        | libc::CLONE_NEWPID as u32
        | libc::CLONE_NEWNET as u32
        | libc::CLONE_NEWTIME as u32;
    #[cfg(target_arch = "x86_64")]
    let architecture = 0xC000003E;
    #[cfg(target_arch = "aarch64")]
    let architecture = 0xC00000B7;
    #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
    return Err("seccomp boundary supports x86_64 and aarch64 only".to_owned());
    #[cfg(target_endian = "big")]
    return Err("seccomp boundary supports little-endian Linux only".to_owned());

    // seccomp_data on the supported little-endian architectures:
    // nr at 0, arch at 4, then low 32 bits of argument 0/1 at 16/24.
    // Namespace creation is inside the boundary because the trusted runner has
    // already made every namespace the command needs. Allowing the command to
    // mint a nested user namespace would give it a fresh full capability set
    // and needlessly expand the kernel attack surface. clone3 cannot be
    // argument-checked by classic BPF because its flags sit behind a pointer;
    // ENOSYS makes libc fall back to inspectable clone.
    let flags = !(libc::SOCK_CLOEXEC as u32 | libc::SOCK_NONBLOCK as u32);
    let mut instructions = vec![
        Bpf::Ld(4),
        Bpf::Jeq(architecture, "load-number", "kill"),
        Bpf::Label("load-number"),
        Bpf::Ld(0),
        // x32 syscalls share the x86_64 audit architecture but set bit 30 in
        // the syscall number. They would miss every nr comparison below, so
        // close that ABI explicitly before checking individual syscalls.
        Bpf::And(0x40000000),
        Bpf::Jeq(0, "load-number-native", "deny"),
        Bpf::Label("load-number-native"),
        Bpf::Ld(0),
    ];
    if restricted_network {
        instructions.extend([
            Bpf::Jeq(libc::SYS_socket as u32, "socket", "check-pair"),
            Bpf::Label("check-pair"),
            Bpf::Jeq(libc::SYS_socketpair as u32, "pair", "check-io-setup"),
            Bpf::Label("check-io-setup"),
        ]);
    }
    instructions.extend([
        Bpf::Jeq(libc::SYS_io_uring_setup as u32, "deny", "check-io-enter"),
        Bpf::Label("check-io-enter"),
        Bpf::Jeq(libc::SYS_io_uring_enter as u32, "deny", "check-io-register"),
        Bpf::Label("check-io-register"),
        Bpf::Jeq(libc::SYS_io_uring_register as u32, "deny", "check-unshare"),
        Bpf::Label("check-unshare"),
        Bpf::Jeq(libc::SYS_unshare as u32, "deny", "check-setns"),
        Bpf::Label("check-setns"),
        Bpf::Jeq(libc::SYS_setns as u32, "deny", "check-mount"),
        Bpf::Label("check-mount"),
        Bpf::Jeq(libc::SYS_mount as u32, "deny", "check-umount"),
        Bpf::Label("check-umount"),
        Bpf::Jeq(libc::SYS_umount2 as u32, "deny", "check-pivot"),
        Bpf::Label("check-pivot"),
        Bpf::Jeq(libc::SYS_pivot_root as u32, "deny", "check-open-tree"),
        Bpf::Label("check-open-tree"),
        Bpf::Jeq(libc::SYS_open_tree as u32, "deny", "check-move-mount"),
        Bpf::Label("check-move-mount"),
        Bpf::Jeq(libc::SYS_move_mount as u32, "deny", "check-fsopen"),
        Bpf::Label("check-fsopen"),
        Bpf::Jeq(libc::SYS_fsopen as u32, "deny", "check-fsconfig"),
        Bpf::Label("check-fsconfig"),
        Bpf::Jeq(libc::SYS_fsconfig as u32, "deny", "check-fsmount"),
        Bpf::Label("check-fsmount"),
        Bpf::Jeq(libc::SYS_fsmount as u32, "deny", "check-fspick"),
        Bpf::Label("check-fspick"),
        Bpf::Jeq(libc::SYS_fspick as u32, "deny", "check-mount-setattr"),
        Bpf::Label("check-mount-setattr"),
        Bpf::Jeq(libc::SYS_mount_setattr as u32, "deny", "check-clone3"),
        Bpf::Label("check-clone3"),
        Bpf::Jeq(CLONE3, "enosys", "check-clone"),
        Bpf::Label("check-clone"),
        Bpf::Jeq(libc::SYS_clone as u32, "clone-filter", "default-allow"),
        Bpf::Label("default-allow"),
        Bpf::Ret(SECCOMP_RET_ALLOW),
        Bpf::Label("socket"),
        Bpf::Ld(16),
        // Network namespaces do not govern every Linux address family.
        // Restricted commands therefore get only the IP families the netns
        // bounds, plus netlink for ordinary runtime interface discovery;
        // Unix, vsock, packet, bluetooth, TIPC/RDS and future families do not
        // become unreviewed side channels.
        Bpf::Jeq(libc::AF_INET as u32, "allow", "socket-inet6"),
        Bpf::Label("socket-inet6"),
        Bpf::Jeq(libc::AF_INET6 as u32, "allow", "socket-netlink"),
        Bpf::Label("socket-netlink"),
        Bpf::Jeq(libc::AF_NETLINK as u32, "allow", "deny"),
        Bpf::Label("pair"),
        Bpf::Ld(16),
        Bpf::Jeq(libc::AF_UNIX as u32, "pair-type", "allow"),
        Bpf::Label("pair-type"),
        Bpf::Ld(24),
        Bpf::And(flags),
        Bpf::Jeq(libc::SOCK_STREAM as u32, "allow", "pair-seqpacket"),
        Bpf::Label("pair-seqpacket"),
        Bpf::Jeq(libc::SOCK_SEQPACKET as u32, "allow", "deny"),
        Bpf::Label("clone-filter"),
        Bpf::Ld(16),
        Bpf::And(NAMESPACE_FLAGS),
        Bpf::Jeq(0, "allow", "deny"),
        Bpf::Label("allow"),
        Bpf::Ret(SECCOMP_RET_ALLOW),
        Bpf::Label("deny"),
        Bpf::Ret(SECCOMP_RET_ERRNO | EPERM),
        Bpf::Label("enosys"),
        Bpf::Ret(SECCOMP_RET_ERRNO | ENOSYS),
        Bpf::Label("kill"),
        Bpf::Ret(SECCOMP_RET_KILL),
    ]);
    bpf_assemble(&instructions)
}

fn install_seccomp(restricted_network: bool) -> Result<(), String> {
    const SECCOMP_MODE_FILTER: libc::c_ulong = 2;
    let filters = seccomp_program(restricted_network)?;
    let program = libc::sock_fprog {
        len: u16::try_from(filters.len()).map_err(|_| "seccomp program too large".to_owned())?,
        filter: filters.as_ptr().cast_mut(),
    };
    if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
        return Err(format!("no_new_privs: {}", io::Error::last_os_error()));
    }
    if unsafe { libc::prctl(libc::PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program, 0, 0) } != 0 {
        return Err(format!("install filter: {}", io::Error::last_os_error()));
    }
    Ok(())
}

fn close_inherited_fds() {
    let Ok(entries) = fs::read_dir("/proc/self/fd") else {
        return;
    };
    let mut fds = Vec::new();
    for entry in entries.flatten() {
        if let Ok(fd) = entry.file_name().to_string_lossy().parse::<RawFd>() {
            if fd > 2 {
                fds.push(fd);
            }
        }
    }
    for fd in fds {
        unsafe { libc::close(fd) };
    }
}

fn isolate_procfs() -> io::Result<()> {
    let root = CString::new("/").map_err(|_| io_error("bad root path"))?;
    let proc = CString::new("proc").map_err(|_| io_error("bad proc name"))?;
    let target = CString::new("/proc").map_err(|_| io_error("bad proc path"))?;
    // A mount namespace copied from the host may contain shared mounts. Make
    // the copy private first so replacing /proc cannot propagate outside.
    if unsafe {
        libc::mount(
            std::ptr::null(),
            root.as_ptr(),
            std::ptr::null(),
            libc::MS_REC | libc::MS_PRIVATE,
            std::ptr::null(),
        )
    } != 0
    {
        return Err(errno_error("make mounts private"));
    }
    // The runner itself is not yet a member of the new PID namespace, so this
    // mount must happen in the init child. proc then shows only the command's
    // own namespace; otherwise the inherited host /proc would expose host
    // processes and their descriptor entries.
    if unsafe {
        libc::mount(
            proc.as_ptr(),
            target.as_ptr(),
            proc.as_ptr(),
            libc::MS_NOSUID | libc::MS_NOEXEC | libc::MS_NODEV,
            std::ptr::null(),
        )
    } != 0
    {
        return Err(errno_error("mount private procfs"));
    }

    // Toolchains may use /dev/shm, but the host directory is also a
    // same-user IPC channel. Give each command a private tmpfs rather than
    // write access to the host's shared memory namespace. Not every minimal
    // system has the mountpoint; there is nothing to isolate when it is absent.
    let shm = CString::new("/dev/shm").map_err(|_| io_error("bad shm path"))?;
    let tmpfs = CString::new("tmpfs").map_err(|_| io_error("bad tmpfs name"))?;
    let options = CString::new("mode=1777,size=64m").map_err(|_| io_error("bad shm options"))?;
    if Path::new("/dev/shm").exists()
        && unsafe {
            libc::mount(
                tmpfs.as_ptr(),
                shm.as_ptr(),
                tmpfs.as_ptr(),
                libc::MS_NOSUID | libc::MS_NOEXEC | libc::MS_NODEV,
                options.as_ptr().cast(),
            )
        } != 0
    {
        return Err(errno_error("mount private shared memory"));
    }
    Ok(())
}

#[repr(C)]
struct CapabilityHeader {
    version: u32,
    pid: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CapabilityData {
    effective: u32,
    permitted: u32,
    inheritable: u32,
}

fn drop_capabilities() -> io::Result<()> {
    const CAPABILITY_VERSION_3: u32 = 0x20080522;
    unsafe {
        libc::prctl(
            libc::PR_CAP_AMBIENT,
            libc::PR_CAP_AMBIENT_CLEAR_ALL,
            0,
            0,
            0,
        );
    }
    let header = CapabilityHeader {
        version: CAPABILITY_VERSION_3,
        pid: 0,
    };
    let data = [
        CapabilityData {
            effective: 0,
            permitted: 0,
            inheritable: 0,
        },
        CapabilityData {
            effective: 0,
            permitted: 0,
            inheritable: 0,
        },
    ];
    if unsafe { libc::syscall(libc::SYS_capset, &header, data.as_ptr()) } != 0 {
        return Err(errno_error("drop command namespace capabilities"));
    }
    Ok(())
}

fn child_write_stderr(text: &str) {
    unsafe {
        let _ = libc::write(2, text.as_ptr().cast(), text.len());
    }
}

fn spawn_init_and_shell(
    command: &str,
    root: &Path,
    scratch: &Path,
    linked: &[PathBuf],
    restricted_network: bool,
) -> Result<i32, String> {
    let init = unsafe { libc::fork() };
    if init < 0 {
        return Err(format!("fork init: {}", io::Error::last_os_error()));
    }
    if init == 0 {
        unsafe {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0);
        }
        if let Err(error) = isolate_procfs() {
            child_write_stderr(&format!(
                "private procfs: {error}
"
            ));
            unsafe { libc::_exit(125) };
        }
        if let Err(error) = isolate_runtime(scratch) {
            child_write_stderr(&format!(
                "isolated runtime: {error}
"
            ));
            unsafe { libc::_exit(125) };
        }
        if let Err(error) = mask_credentials(scratch) {
            child_write_stderr(&format!(
                "mask credentials: {error}
"
            ));
            unsafe { libc::_exit(125) };
        }
        if let Err(error) = drop_capabilities() {
            child_write_stderr(&format!(
                "drop capabilities: {error}
"
            ));
            unsafe { libc::_exit(125) };
        }
        // The trusted init child is still outside Landlock while it replaces
        // /proc and the control runtime. Those mounts are complete before the
        // shell is forked, so neither init nor the shell needs to retain the
        // user namespace's initial capability set.
        if let Err(error) = apply_landlock(root, scratch, linked) {
            child_write_stderr(&format!(
                "landlock: {error}
"
            ));
            unsafe { libc::_exit(125) };
        }
        // Every command gets the namespace/mount/io_uring boundary. The
        // pathname-Unix-socket boundary is added only on the restricted
        // network path; an open-network command may use local Unix services.
        if let Err(error) = install_seccomp(restricted_network) {
            child_write_stderr(&format!(
                "seccomp: {error}
"
            ));
            unsafe { libc::_exit(125) };
        }
        let shell = unsafe { libc::fork() };
        if shell < 0 {
            unsafe { libc::_exit(127) };
        }
        if shell == 0 {
            exec_shell(command);
        }
        let mut final_status = 127;
        let mut status = 0;
        loop {
            let pid = unsafe { libc::waitpid(-1, &mut status, 0) };
            if pid < 0 {
                break;
            }
            if pid == shell {
                final_status = if libc::WIFEXITED(status) {
                    libc::WEXITSTATUS(status)
                } else if libc::WIFSIGNALED(status) {
                    128 + libc::WTERMSIG(status)
                } else {
                    127
                };
                unsafe { libc::_exit(final_status) };
            }
        }
        unsafe { libc::_exit(final_status) };
    }
    let mut status = 0;
    loop {
        let result = unsafe { libc::waitpid(init, &mut status, 0) };
        if result == init {
            break;
        }
        if result < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
            return Err(format!("wait for init: {}", io::Error::last_os_error()));
        }
    }
    if libc::WIFEXITED(status) {
        Ok(libc::WEXITSTATUS(status))
    } else if libc::WIFSIGNALED(status) {
        Ok(128 + libc::WTERMSIG(status))
    } else {
        Ok(127)
    }
}

fn exec_shell(command: &str) -> ! {
    fn fixed(text: &str) -> CString {
        match CString::new(text) {
            Ok(text) => text,
            Err(_) => unsafe { libc::_exit(127) },
        }
    }
    let shell = fixed("/bin/sh");
    let name = fixed("sh");
    let flag = fixed("-c");
    let command = CString::new(command).unwrap_or_else(|_| fixed("exit 126"));
    unsafe {
        libc::execvp(
            shell.as_ptr(),
            [
                name.as_ptr(),
                flag.as_ptr(),
                command.as_ptr(),
                std::ptr::null(),
            ]
            .as_ptr(),
        );
        libc::_exit(127);
    }
}

/// Main intercept for the hidden modes. Returns `Some(exit)` when this process
/// is a holder or runner rather than the JSON-RPC server.
pub fn hidden_main(arguments: &[String]) -> Option<i32> {
    // Re-executing through /proc/self/exe otherwise leaves the process named
    // "exe", which makes the runner init unrecognizable in its private procfs.
    if matches!(
        arguments.first().map(String::as_str),
        Some(HOLDER_FLAG) | Some(RUNNER_FLAG)
    ) {
        unsafe {
            libc::prctl(libc::PR_SET_NAME, c"kaelvik-core".as_ptr(), 0, 0, 0);
        }
    }
    match arguments.first().map(String::as_str) {
        Some(HOLDER_FLAG) if arguments.len() == 3 => Some(holder_main(
            Path::new(&arguments[1]),
            Path::new(&arguments[2]),
        )),
        Some(RUNNER_FLAG) if arguments.len() >= 6 => runner_main(&arguments[1..]),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seccomp_program_assembles() {
        install_test_only_assemble().unwrap();
    }

    fn install_test_only_assemble() -> Result<Vec<libc::sock_filter>, String> {
        bpf_assemble(&[
            Bpf::Ld(4),
            Bpf::Jeq(1, "allow", "allow"),
            Bpf::Label("allow"),
            Bpf::Ret(0x7fff0000),
        ])
    }

    fn evaluate_seccomp(filters: &[libc::sock_filter], nr: u32, arg0: u32, arg1: u32) -> u32 {
        let mut data = [0u8; 64];
        data[0..4].copy_from_slice(&nr.to_le_bytes());
        #[cfg(target_arch = "x86_64")]
        data[4..8].copy_from_slice(&0xC000003Eu32.to_le_bytes());
        #[cfg(target_arch = "aarch64")]
        data[4..8].copy_from_slice(&0xC00000B7u32.to_le_bytes());
        data[16..20].copy_from_slice(&arg0.to_le_bytes());
        data[24..28].copy_from_slice(&arg1.to_le_bytes());
        let mut pc = 0usize;
        let mut accumulator = 0u32;
        loop {
            let instruction = filters[pc];
            match instruction.code {
                0x20 => {
                    let at = instruction.k as usize;
                    accumulator = u32::from_le_bytes(data[at..at + 4].try_into().unwrap());
                }
                0x54 => accumulator &= instruction.k,
                0x15 => {
                    pc = pc.wrapping_add(usize::from(if accumulator == instruction.k {
                        instruction.jt
                    } else {
                        instruction.jf
                    }));
                }
                0x06 => return instruction.k,
                code => panic!("unexpected BPF opcode {code}"),
            }
            pc += 1;
        }
    }

    #[test]
    fn seccomp_policy_matches_unix_namespace_and_clone_rules() {
        const ERRNO: u32 = 0x00050000;
        const ALLOW: u32 = 0x7fff0000;
        let restricted = seccomp_program(true).unwrap();
        assert_eq!(
            evaluate_seccomp(
                &restricted,
                libc::SYS_socket as u32,
                libc::AF_UNIX as u32,
                0
            ) & 0xffff0000,
            ERRNO
        );
        assert_eq!(
            evaluate_seccomp(
                &restricted,
                libc::SYS_socket as u32,
                libc::AF_INET as u32,
                0
            ),
            ALLOW
        );
        assert_eq!(
            evaluate_seccomp(
                &restricted,
                libc::SYS_socket as u32,
                libc::AF_NETLINK as u32,
                0
            ),
            ALLOW
        );
        assert_eq!(
            evaluate_seccomp(&restricted, libc::SYS_socket as u32, 40, 0) & 0xffff0000,
            ERRNO
        );
        assert_eq!(
            evaluate_seccomp(
                &restricted,
                libc::SYS_socket as u32,
                libc::AF_PACKET as u32,
                0
            ) & 0xffff0000,
            ERRNO
        );
        assert_eq!(
            evaluate_seccomp(
                &restricted,
                libc::SYS_socketpair as u32,
                libc::AF_UNIX as u32,
                libc::SOCK_STREAM as u32
            ),
            ALLOW
        );
        assert_eq!(
            evaluate_seccomp(
                &restricted,
                libc::SYS_socketpair as u32,
                libc::AF_UNIX as u32,
                libc::SOCK_DGRAM as u32
            ) & 0xffff0000,
            ERRNO
        );
        assert_eq!(
            evaluate_seccomp(&restricted, libc::SYS_unshare as u32, 0, 0) & 0xffff0000,
            ERRNO
        );
        assert_eq!(
            evaluate_seccomp(&restricted, libc::SYS_mount as u32, 0, 0) & 0xffff0000,
            ERRNO
        );
        assert_eq!(
            evaluate_seccomp(&restricted, libc::SYS_clone as u32, 0x7e020000, 0) & 0xffff0000,
            ERRNO
        );
        assert_eq!(
            evaluate_seccomp(
                &restricted,
                libc::SYS_clone as u32,
                (libc::CLONE_VM | libc::CLONE_FS | libc::CLONE_FILES) as u32,
                0
            ),
            ALLOW
        );
        assert_eq!(evaluate_seccomp(&restricted, 435, 0, 0) & 0x0000ffff, 38);
        assert_eq!(
            evaluate_seccomp(
                &restricted,
                (libc::SYS_socket as u32) | 0x40000000,
                libc::AF_UNIX as u32,
                0
            ) & 0xffff0000,
            ERRNO
        );

        let open = seccomp_program(false).unwrap();
        assert_eq!(
            evaluate_seccomp(&open, libc::SYS_socket as u32, libc::AF_UNIX as u32, 0),
            ALLOW
        );
        assert_eq!(
            evaluate_seccomp(&open, libc::SYS_unshare as u32, 0, 0) & 0xffff0000,
            ERRNO
        );
    }

    #[test]
    fn detects_symlinks_in_cache_paths() {
        let base =
            std::env::temp_dir().join(format!("kaelvik-linux-symlink-test-{}", std::process::id()));
        let real = base.join("real");
        let outside = base.join("outside");
        fs::create_dir_all(&real).unwrap();
        fs::create_dir_all(&outside).unwrap();
        assert!(!path_has_symlink_below(&base, &real));
        let link = base.join("linked");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert!(path_has_symlink_below(&base, &link));
        assert!(open_no_follow(&real, false, true).is_ok());
        assert!(open_no_follow(&link, false, true).is_err());
        let nested = base.join("made").join("nested");
        assert!(open_no_follow(&nested, true, true).is_ok());
        assert!(nested.is_dir());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn parses_proc_listener_lines() {
        assert_eq!(
            proc_tcp_listener_port("  0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 123 1 0000000000000000 100 0 0 10 0"),
            Some(8080)
        );
        assert_eq!(
            proc_tcp_listener_port("  0: 0100007F:1F90 00000000:0000 01 00000000:00000000"),
            None
        );
    }
}
