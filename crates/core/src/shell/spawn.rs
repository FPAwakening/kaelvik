//! How a confined command is spawned on each platform: the interpreter's
//! command line, the low-integrity label Windows needs before it runs, and
//! whether this machine can really close off the network.
// Process-tree walking for per-command interrupts is a raw system call.
#![allow(unsafe_code)]

use std::path::Path;
#[cfg(any(windows, target_os = "macos"))]
use std::process::Stdio;
use std::process::{Child, Command};

use super::ShellKind;

/// The environment a confined command starts from: the little a shell and the
/// toolchains need, and nothing of the core's own — the host process carries
/// model keys and control-plane tokens, and a command must never inherit them.
/// Location variables are not credentials, so they pass; anything a caller
/// deliberately sets is applied afterwards, on top of this base.
pub(crate) fn base_environment() -> Vec<(String, String)> {
    let names: &[&str] = if cfg!(windows) {
        &[
            "PATH",
            "Path",
            "PATHEXT",
            "PSModulePath",
            "SystemRoot",
            "SYSTEMROOT",
            "COMSPEC",
            "USERPROFILE",
            "HOMEDRIVE",
            "HOMEPATH",
            "APPDATA",
            "LOCALAPPDATA",
            "CARGO_HOME",
            "RUSTUP_HOME",
            "GOPATH",
            "GOROOT",
            "JAVA_HOME",
            "DOTNET_ROOT",
            "NODE_PATH",
            "NVM_HOME",
            "NVM_SYMLINK",
            "PYTHONPATH",
            "PYTHONHOME",
            "VIRTUAL_ENV",
            "CONDA_PREFIX",
        ]
    } else {
        &[
            "PATH",
            "HOME",
            "TMPDIR",
            "SHELL",
            "TERM",
            "LANG",
            "LC_ALL",
            "LC_CTYPE",
            "USER",
            "LOGNAME",
            "XDG_RUNTIME_DIR",
            "CARGO_HOME",
            "RUSTUP_HOME",
            "GOPATH",
            "GOROOT",
            "JAVA_HOME",
            "DOTNET_ROOT",
            "NODE_PATH",
            "NVM_HOME",
            "NVM_DIR",
            "PNPM_HOME",
            "PYTHONPATH",
            "PYTHONHOME",
            "VIRTUAL_ENV",
            "CONDA_PREFIX",
        ]
    };
    names
        .iter()
        .filter_map(|name| {
            std::env::var(name)
                .ok()
                .map(|value| (name.to_string(), value))
        })
        .collect()
}

/// Clears the inherited environment and applies the confined base.
pub(crate) fn scrub_environment(process: &mut Command) {
    process.env_clear();
    for (name, value) in base_environment() {
        process.env(name, value);
    }
}

/// The interpreter and arguments one command line runs through.
#[cfg(windows)]
pub fn command_line(kind: ShellKind, command: &str) -> String {
    match kind {
        ShellKind::Cmd => format!("cmd.exe /d /s /c \"{command}\""),
        ShellKind::Pwsh => format!(
            "pwsh.exe -NoProfile -NonInteractive -Command {}",
            windows_argument(command)
        ),
        ShellKind::Sh => format!("sh.exe -c {}", windows_argument(command)),
    }
}

/// Quote one argument the way Windows programs expect their command line to
/// be tokenized: double quotes and backslashes before a quote are escaped.
#[cfg(windows)]
fn windows_argument(text: &str) -> String {
    let mut quoted = String::from("\"");
    let mut backslashes = 0;
    for ch in text.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                quoted.push_str(&"\\".repeat(backslashes * 2 + 1));
                quoted.push('"');
                backslashes = 0;
            }
            _ => {
                quoted.push_str(&"\\".repeat(backslashes));
                quoted.push(ch);
                backslashes = 0;
            }
        }
    }
    quoted.push_str(&"\\".repeat(backslashes * 2));
    quoted.push('"');
    quoted
}

#[cfg(windows)]
pub(super) fn shell_command(
    _root: &Path,
    command: &str,
    kind: ShellKind,
    _isolate_network: bool,
) -> Command {
    use std::os::windows::process::CommandExt;
    const CREATE_SUSPENDED: u32 = 0x4;
    let mut process = Command::new(match kind {
        ShellKind::Cmd => "cmd",
        ShellKind::Pwsh => "pwsh.exe",
        ShellKind::Sh => "sh.exe",
    });
    // Nothing of the core's own environment: keys and tokens must never
    // reach a command. What a caller means to pass is applied on top.
    scrub_environment(&mut process);
    // Started suspended so it can be confined before it runs a single instruction.
    process.creation_flags(CREATE_SUSPENDED);
    // Never resolve a bare name in the current directory: the current directory is
    // the workspace, which the agent can write, so a planted `git.cmd` or `node.cmd`
    // there would otherwise win over the real program. Scripts in the workspace
    // still run when named with an explicit `.\` prefix.
    process.env("NoDefaultCurrentDirectoryInExePath", "1");
    if let Some(scratch) = low_scratch() {
        process
            .env("TEMP", &scratch)
            .env("TMP", &scratch)
            .env("npm_config_cache", scratch.join("npm-cache"));
    }
    // cmd parses its own command line. The outer quotes are for cmd's /C stripping rule; the command inside them is passed through untouched.
    match kind {
        ShellKind::Cmd => {
            process
                .arg("/D")
                .arg("/S")
                .arg("/C")
                .raw_arg(format!("\"{command}\""));
        }
        ShellKind::Pwsh => {
            process
                .args(["-NoProfile", "-NonInteractive", "-Command"])
                .arg(command);
        }
        ShellKind::Sh => {
            process.arg("-c").arg(command);
        }
    }
    process
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(super) fn shell_command(
    _root: &Path,
    command: &str,
    _kind: ShellKind,
    _isolate_network: bool,
) -> Command {
    use std::os::unix::process::CommandExt;
    let mut process = Command::new("sh");
    // Nothing of the core's own environment: keys and tokens must never
    // reach a command. What a caller means to pass is applied on top.
    scrub_environment(&mut process);
    // Its own process group, so everything it starts can be stopped together.
    process.arg("-c").arg(command).process_group(0);
    process
}

/// On macOS the command runs under the system sandbox: it may read anything
/// the user can, but may only write inside the workspace, temporary
/// directories and the usual package caches.
#[cfg(target_os = "macos")]
pub(super) fn shell_command(
    root: &Path,
    command: &str,
    _kind: ShellKind,
    isolate_network: bool,
) -> Command {
    use std::os::unix::process::CommandExt;
    const SANDBOX: &str = "/usr/bin/sandbox-exec";
    let mut process = if Path::new(SANDBOX).exists() {
        let mut process = Command::new(SANDBOX);
        process
            .arg("-p")
            .arg(write_profile(root, isolate_network))
            .arg("/bin/sh");
        process
    } else {
        Command::new("sh")
    };
    // Nothing of the core's own environment: keys and tokens must never
    // reach a command. What a caller means to pass is applied on top.
    scrub_environment(&mut process);
    process.arg("-c").arg(command).process_group(0);
    process
}

/// Only this machine can be reached, which is where the proxy listens.
#[cfg(target_os = "macos")]
const NETWORK_RULES: &str = "(deny network*)(allow network* (remote ip \"localhost:*\"))(allow network* (local ip \"localhost:*\"))";

/// Whether a command can be kept from reaching the network except through
/// the proxy. Checked once by actually running something under the rules, so
/// a system that rejects them falls back to pointing commands at the proxy
/// without the guarantee, instead of failing every command.
#[cfg(target_os = "macos")]
pub fn network_enforced() -> bool {
    use std::sync::OnceLock;
    static WORKS: OnceLock<bool> = OnceLock::new();
    *WORKS.get_or_init(|| {
        Command::new("/usr/bin/sandbox-exec")
            .arg("-p")
            .arg(format!("(version 1)(allow default){NETWORK_RULES}"))
            .arg("/usr/bin/true")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    })
}

/// On Windows the host either can or cannot service the ProcessContainer
/// shape. When it cannot, a program that ignores the proxy settings is not
/// stopped and the core honestly reports the advisory posture.
#[cfg(windows)]
pub fn network_enforced() -> bool {
    crate::mxc::available()
}

/// On this platform a command that ignores the proxy settings is not stopped.
#[cfg(target_os = "linux")]
pub fn network_enforced() -> bool {
    crate::linux::network_enforced()
}

#[cfg(all(not(target_os = "macos"), not(windows), not(target_os = "linux")))]
pub fn network_enforced() -> bool {
    false
}

#[cfg(target_os = "macos")]
pub(super) fn write_profile(root: &Path, isolate_network: bool) -> String {
    let quote = |path: &str| format!("\"{}\"", path.replace('\\', "\\\\").replace('"', "\\\""));
    let home = std::env::var("HOME").unwrap_or_default();
    let mut writable = vec![
        root.to_string_lossy().into_owned(),
        "/private/tmp".into(),
        "/private/var/folders".into(),
        "/dev".into(),
    ];
    writable.extend(
        super::linked(root)
            .iter()
            .map(|dir| dir.to_string_lossy().into_owned()),
    );
    if !home.is_empty() {
        for cache in [
            "Library/Caches",
            ".npm",
            ".cache",
            ".cargo/registry",
            ".cargo/git",
            "Library/pnpm",
        ] {
            writable.push(format!("{home}/{cache}"));
        }
    }
    let allowed: Vec<String> = writable
        .iter()
        .map(|path| format!("(subpath {})", quote(path)))
        .collect();
    // Credentials are denied to the command outright, however it tries to
    // read them; the rules come after the default allow, so they win.
    let mut denied: Vec<String> = if home.is_empty() {
        Vec::new()
    } else {
        crate::policy::credential_paths(&home)
            .iter()
            .map(|path| format!("(subpath {})", quote(path)))
            .collect()
    };
    for path in crate::policy::extra_denied_reads() {
        denied.push(format!("(subpath {})", quote(&path)));
    }
    let unreadable = denied;
    format!(
        "(version 1)(allow default)(deny file-write*)(allow file-write* {}){}{}",
        allowed.join(" "),
        if unreadable.is_empty() {
            String::new()
        } else {
            format!("(deny file-read* {})", unreadable.join(" "))
        },
        if isolate_network { NETWORK_RULES } else { "" }
    )
}

/// Marks a directory, and what is created in it from now on, as writable by
/// low-integrity processes. Reading is unaffected. The recursive operation is
/// recorded per machine and workspace, so later cores do not pay it again.
#[cfg(windows)]
pub(super) fn label_low(dir: &Path) -> bool {
    use std::sync::{Mutex, OnceLock};
    static DONE: OnceLock<Mutex<std::collections::HashSet<std::path::PathBuf>>> = OnceLock::new();
    let key = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let done = DONE.get_or_init(Default::default);
    if done.lock().is_ok_and(|set| set.contains(&key)) {
        return true;
    }
    let marker = low_marker(&key);
    if marker.is_file() {
        if let Ok(mut set) = done.lock() {
            set.insert(key);
        }
        return true;
    }
    let labelled = Command::new("icacls")
        .arg(dir)
        .args(["/setintegritylevel", "(OI)(CI)L", "/T", "/C", "/Q"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if labelled {
        if let Some(parent) = marker.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(marker, b"");
        if let Ok(mut set) = done.lock() {
            set.insert(key);
        }
    }
    labelled
}

/// The machine-local record that `dir` has already been labelled. The file
/// name carries a stable hash plus the path length so that a collision or a
/// forged record can only skip a needed downgrade and fail closed; it cannot
/// grant a low-integrity command access it did not already have.
#[cfg(windows)]
pub(super) fn low_marker(dir: &Path) -> std::path::PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let text = dir.to_string_lossy();
    let mut hash = 0xcbf29ce484222325u64;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    base.join("kaelvik")
        .join("low-integrity-workspaces")
        .join(format!("{hash:016x}-{}", text.len()))
}

/// A temporary directory confined commands may write to.
#[cfg(windows)]
pub(super) fn low_scratch() -> Option<std::path::PathBuf> {
    let dir = std::env::temp_dir().join("kaelvik-scratch");
    std::fs::create_dir_all(&dir).ok()?;
    label_low(&dir).then_some(dir)
}

/// Stops the command and everything it started. Killing only the shell would
/// leave its children running and holding the output pipes open.
#[cfg(windows)]
pub(super) fn kill_tree(child: &mut Child) {
    if !kill_pid(child.id()) {
        let _ = child.kill();
    }
}

/// `taskkill /T /F` by process id: kills the tree where a `Child` object is
/// not at hand — the pseudo-console spawn keeps raw handles instead.
#[cfg(windows)]
pub(super) fn kill_pid(pid: u32) -> bool {
    Command::new("taskkill")
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// Kills every descendant of `pid` but not `pid` itself: inside a session
/// that ends only the foreground command, and the interpreter — still
/// holding the queued sentinel line — survives to answer it. Answers
/// whether anything was found to kill.
#[cfg(windows)]
pub(super) fn kill_descendants(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    // SAFETY: the snapshot handle is checked and closed; each opened process
    // handle is terminated and closed in the same pass; all buffers are
    // stack-owned.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot.is_null() || snapshot as isize == -1 {
            return false;
        }
        let mut parents: std::collections::HashMap<u32, u32> = std::collections::HashMap::new();
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot, &mut entry) != 0;
        while more {
            parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
            more = Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
        let mut targets = Vec::new();
        for (&child, &parent) in &parents {
            let mut cursor = parent;
            for _ in 0..64 {
                if cursor == pid {
                    targets.push(child);
                    break;
                }
                match parents.get(&cursor) {
                    Some(&next) => cursor = next,
                    None => break,
                }
            }
        }
        let found = !targets.is_empty();
        for target in targets {
            let handle: HANDLE = OpenProcess(PROCESS_TERMINATE, 0, target);
            if !handle.is_null() {
                TerminateProcess(handle, 1);
                CloseHandle(handle);
            }
        }
        found
    }
}

#[cfg(not(windows))]
pub(super) fn kill_tree(child: &mut Child) {
    // The shell was made its own process-group leader when it was spawned.
    // Signalling the group directly avoids depending on a PATH `kill` binary.
    if !super::process_group::kill_group(child.id()) {
        let _ = child.kill();
    }
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrubbing_drops_everything_but_the_confined_base() {
        let mut process = Command::new("sh");
        process.env("KAELVIK_MODEL_KEY_TESTONLY", "secret");
        process.env("AWS_SECRET_ACCESS_KEY", "secret");
        scrub_environment(&mut process);
        let names: Vec<&str> = process
            .get_envs()
            .map(|(name, _)| name.to_str().unwrap_or_default())
            .collect();
        assert!(!names.contains(&"KAELVIK_MODEL_KEY_TESTONLY"), "{names:?}");
        assert!(!names.contains(&"AWS_SECRET_ACCESS_KEY"), "{names:?}");
        // The base keeps what a toolchain needs; a variable of the core's own
        // naming never belongs to it.
        assert!(
            names.iter().any(|name| name.eq_ignore_ascii_case("path")),
            "{names:?}"
        );
        assert!(
            names.iter().all(|name| !name.starts_with("KAELVIK_MODEL")),
            "{names:?}"
        );
    }
}
