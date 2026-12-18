#![cfg(target_os = "linux")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::{Duration, Instant};

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "kaelvik-linux-test-{label}-{}-{:x}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Core {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<std::process::ChildStdout>,
    next_id: u64,
}

impl Core {
    fn start(workspace: &Path) -> Self {
        Self::start_with_home(workspace, None)
    }

    fn start_with_home(workspace: &Path, home: Option<&Path>) -> Self {
        Self::start_with(workspace, home, &[])
    }

    fn start_with(workspace: &Path, home: Option<&Path>, linked: &[&Path]) -> Self {
        let binary = std::env::var("KAELVIK_TEST_CORE")
            .unwrap_or_else(|_| env!("CARGO_BIN_EXE_kaelvik-core").to_owned());
        let mut command = Command::new(binary);
        command
            .arg("--workspace")
            .arg(workspace)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(home) = home {
            command.env("HOME", home);
        }
        for dir in linked {
            command.arg("--extra-root").arg(dir);
        }
        let mut child = command.spawn().unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Self {
            child,
            stdin,
            stdout,
            next_id: 1,
        }
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        writeln!(
            self.stdin,
            "{}",
            json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
        )
        .unwrap();
        self.stdin.flush().unwrap();
        let mut line = String::new();
        self.stdout.read_line(&mut line).unwrap();
        let response: Value = serde_json::from_str(&line).unwrap();
        if let Some(error) = response.get("error") {
            panic!("{method} failed: {error}");
        }
        response["result"].clone()
    }

    fn shell(&mut self, command: &str) -> Value {
        self.shell_with(command, false)
    }

    fn shell_with(&mut self, command: &str, background: bool) -> Value {
        self.invoke_approved(
            "shell_run",
            json!({ "command": command, "background": background }),
        )
    }

    fn invoke_approved(&mut self, name: &str, arguments: Value) -> Value {
        let asked = self.call(
            "tools.invoke",
            json!({ "name": name, "arguments": arguments }),
        );
        assert_eq!(asked["status"], "approval_required", "{asked}");
        self.call("tools.approve", json!({ "ticket": asked["ticket"] }))
    }

    fn enforced(&mut self) -> bool {
        self.call("policy.get", Value::Null)["network"]["state"] == "enforced"
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn python_available() -> bool {
    Command::new("python3")
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn host_process_marker_present(marker: &str) -> bool {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return false;
    };
    entries.flatten().any(|entry| {
        std::fs::read(entry.path().join("cmdline"))
            .map(|cmdline| {
                cmdline
                    .windows(marker.len())
                    .any(|window| window == marker.as_bytes())
            })
            .unwrap_or(false)
    })
}

fn free_port() -> u16 {
    TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

#[test]
fn restricted_commands_cannot_write_home_open_unix_sockets_or_reach_the_network_directly() {
    let dir = TempDir::new("restricted");
    let mut core = Core::start(dir.path());
    if !core.enforced() || !python_available() {
        return;
    }

    let home_file = std::env::var("HOME").unwrap() + "/kaelvik-linux-write-should-fail";
    let _ = std::fs::remove_file(&home_file);
    let truncate_file =
        std::env::temp_dir().join(format!("kaelvik-linux-truncate-{}", std::process::id()));
    std::fs::write(&truncate_file, "keep").unwrap();
    let command = format!("echo ok > confined.txt; if echo x >/tmp/kaelvik-direct-should-fail 2>/dev/null; then echo tmp_status=0; else echo tmp_status=1; fi; if echo x > \"$TMPDIR/scratch-ok\" 2>/dev/null; then echo scratch_status=0; else echo scratch_status=1; fi; python3 -c \"import os; open(os.path.expanduser('~/kaelvik-linux-write-should-fail'),'w').write('bad')\" 2>/dev/null; echo write_status=$?; echo x > \"$HOME/.cache/probe\" 2>/dev/null; echo cache_status=$?; python3 -c \"import socket; socket.socket(socket.AF_UNIX)\" 2>/dev/null; echo unix_status=$?; python3 -c \"import socket; socket.socketpair()\" 2>/dev/null; echo stream_pair_status=$?; python3 -c \"import socket; socket.socketpair(socket.AF_UNIX,socket.SOCK_DGRAM)\" 2>/dev/null; echo datagram_pair_status=$?; python3 -c \"import socket; socket.create_connection(('1.1.1.1',80),2)\" 2>/dev/null; echo net_status=$?; echo proc1=$(cat /proc/1/comm 2>/dev/null); grep CapEff /proc/1/status | sed \"s/^/init-/\"; grep CapEff /proc/self/status; python3 -c \"import ctypes; raise SystemExit(0 if ctypes.CDLL(None).unshare(0x00020000)!=0 else 1)\"; echo unshare_status=$?; echo x >/dev/null; echo null_status=$?; echo x >/dev/shm/probe 2>/dev/null; echo shm_status=$?; python3 -c \"open('{}','r+').truncate()\" 2>/dev/null; echo truncate_status=$?", truncate_file.display());
    let ran = core.shell(&command);
    let content = ran["content"].as_str().unwrap();
    assert!(content.contains("tmp_status=1"), "{content}");
    assert!(content.contains("scratch_status=0"), "{content}");
    assert!(content.contains("write_status=1"), "{content}");
    assert!(content.contains("cache_status=0"), "{content}");
    assert!(content.contains("unix_status=1"), "{content}");
    assert!(content.contains("stream_pair_status=0"), "{content}");
    assert!(content.contains("datagram_pair_status=1"), "{content}");
    assert!(content.contains("net_status=1"), "{content}");
    // A private procfs must show the runner init as pid 1 rather than the
    // host's pid 1, and the exec'ed shell must have no capabilities left to
    // remount or undo that isolation.
    assert!(content.contains("proc1=kaelvik-core"), "{content}");
    assert!(
        content.contains("init-CapEff:	0000000000000000"),
        "{content}"
    );
    assert!(content.contains("CapEff:	0000000000000000"), "{content}");
    assert!(content.contains("unshare_status=0"), "{content}");
    assert!(content.contains("null_status=0"), "{content}");
    assert!(content.contains("shm_status=0"), "{content}");
    assert!(content.contains("truncate_status=1"), "{content}");
    assert!(dir.path().join("confined.txt").exists());
    assert!(!Path::new(&home_file).exists());
    assert_eq!(std::fs::read_to_string(&truncate_file).unwrap(), "keep");
    let _ = std::fs::remove_file(&truncate_file);

    // Scratch persists across commands of the same core, but the sibling
    // control/proxy sockets are hidden even if the workspace rule would
    // otherwise cover the runtime directory.
    let written = core.shell(r#"echo sentinel > "$TMPDIR/persist""#);
    assert_eq!(written["isError"], false, "{written}");
    let reread = core.shell(r#"cat "$TMPDIR/persist" 2>/dev/null; for socket in control.sock proxy.sock; do if [ -e "$XDG_RUNTIME_DIR/../$socket" ]; then echo exposed-$socket; fi; done"#);
    let reread = reread["content"].as_str().unwrap();
    assert!(reread.contains("sentinel"), "{reread}");
    assert!(!reread.contains("exposed-"), "{reread}");
}

#[test]
fn a_development_server_is_reachable_from_the_next_command_and_published_on_loopback() {
    let dir = TempDir::new("publish");
    let port = free_port();
    std::fs::write(
        dir.path().join("server.py"),
        format!(
            "from http.server import BaseHTTPRequestHandler,HTTPServer\n\
             class H(BaseHTTPRequestHandler):\n\
             \x20 def do_GET(self):\n\
             \x20\x20 self.send_response(200); self.end_headers(); self.wfile.write(b'hello')\n\
             \x20 def log_message(self,*args): pass\n\
             HTTPServer(('127.0.0.1',{port}),H).serve_forever()\n"
        ),
    )
    .unwrap();
    let mut core = Core::start(dir.path());
    if !core.enforced() || !python_available() {
        return;
    }

    let started = core.shell_with("python3 server.py", true);
    assert_eq!(started["isError"], false, "{started}");

    // Another command in a later runner joins the same network namespace and
    // can reach the server directly on loopback.
    let script = format!(
        "python3 -c \"import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:{port}',timeout=3).read().decode())\""
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut content = String::new();
    while Instant::now() < deadline {
        let ran = core.shell(&script);
        content = ran["content"].as_str().unwrap().to_owned();
        if content.contains("hello") {
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    assert!(content.contains("hello"), "{content}");

    // The holder also publishes the listener on the host's loopback for the
    // person developing in a browser or another tool.
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut response = String::new();
    while Instant::now() < deadline {
        if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) {
            stream
                .write_all(b"GET / HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
                .unwrap();
            let mut body = String::new();
            if stream.read_to_string(&mut body).is_ok() {
                response = body;
                if response.contains("hello") {
                    break;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    assert!(response.contains("hello"), "{response}");

    let stopped = core.call(
        "tools.invoke",
        json!({ "name": "shell_stop", "arguments": { "job": 1 } }),
    );
    assert_eq!(stopped["isError"], false, "{stopped}");
}

#[test]
fn commands_write_to_a_linked_directory_and_to_no_other_outside_the_workspace() {
    let workspace = TempDir::new("linked-workspace");
    let linked = TempDir::new("linked-shared");
    let stranger = TempDir::new("linked-stranger");
    let mut core = Core::start_with(workspace.path(), None, &[linked.path()]);
    if !core.enforced() {
        return;
    }
    let result = core.shell(&format!(
        "echo x > '{}/in.txt'; echo x > '{}/out.txt' 2>/dev/null; echo finished",
        linked.path().display(),
        stranger.path().display()
    ));
    let content = result["content"].as_str().unwrap();
    assert!(content.contains("finished"), "{content}");
    assert!(linked.path().join("in.txt").exists(), "{content}");
    assert!(!stranger.path().join("out.txt").exists(), "{content}");
}

#[test]
fn cache_symlinks_are_not_turned_into_write_rules() {
    let workspace = TempDir::new("cache-symlink-workspace");
    let home = TempDir::new("cache-symlink-home");
    let outside = TempDir::new("cache-symlink-outside");
    std::os::unix::fs::symlink(outside.path(), home.path().join(".cache")).unwrap();
    let mut core = Core::start_with_home(workspace.path(), Some(home.path()));
    if !core.enforced() {
        return;
    }
    let result = core.shell(r#"echo escape > "$HOME/.cache/pwned" 2>/dev/null; echo status=$?"#);
    let content = result["content"].as_str().unwrap();
    // The shell's exit status for a failed redirection is its own business (dash says 2,
    // bash 1): what matters is that the write did not go through.
    let status = content
        .lines()
        .find_map(|line| line.trim().strip_prefix("status="))
        .and_then(|code| code.trim().parse::<i32>().ok());
    assert!(status.is_some_and(|code| code != 0), "{content}");
    assert!(!outside.path().join("pwned").exists());
}

#[test]
fn a_workspace_that_is_also_home_does_not_contain_the_control_runtime() {
    let directory = TempDir::new("home-workspace");
    let mut core = Core::start_with_home(directory.path(), Some(directory.path()));
    if !core.enforced() {
        return;
    }
    let result = core.shell("echo runtime=$XDG_RUNTIME_DIR");
    let content = result["content"].as_str().unwrap();
    let inside = format!("runtime={}", directory.path().display());
    assert!(!content.contains(&inside), "{content} within {inside}");
}

#[test]
fn the_host_loopback_is_not_visible_inside_the_namespace() {
    let dir = TempDir::new("host-loopback");
    let host = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = host.local_addr().unwrap().port();
    let mut core = Core::start(dir.path());
    if !core.enforced() || !python_available() {
        return;
    }

    let script = format!(
        "python3 -c \"import socket; socket.create_connection(('127.0.0.1',{port}),1); print('connected')\" 2>/dev/null; echo host_loop_status=$?"
    );
    let ran = core.shell(&script);
    let content = ran["content"].as_str().unwrap();
    assert!(!content.contains("connected"), "{content}");
    assert!(!content.contains("host_loop_status=0"), "{content}");
}

#[test]
fn stopping_a_background_command_takes_its_process_tree() {
    let dir = TempDir::new("background-tree");
    let mut core = Core::start(dir.path());
    if !core.enforced() || !python_available() {
        return;
    }
    let marker = format!(
        "kaelvik-tree-{}-{:x}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    let command = format!("python3 -c 'import time; time.sleep(60)' {marker} & wait");
    let started = core.shell_with(&command, true);
    assert_eq!(started["isError"], false, "{started}");

    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline && !host_process_marker_present(&marker) {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        host_process_marker_present(&marker),
        "background child never appeared in host /proc"
    );

    let stopped = core.call(
        "tools.invoke",
        json!({ "name": "shell_stop", "arguments": { "job": 1 } }),
    );
    assert_eq!(stopped["isError"], false, "{stopped}");
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline && host_process_marker_present(&marker) {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        !host_process_marker_present(&marker),
        "background child survived shell_stop"
    );
}
