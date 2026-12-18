//! Windows ProcessContainer confinement through Microsoft's MXC SDK.
#![allow(unsafe_code)]
//!
//! A command using this backend gets a fresh process security environment:
//! fixed drives are readable, only the workspace and the scratch directory are
//! writable, network traffic follows the core's open or allowlist policy, and
//! the process tree is tied to a kill-on-close job by the backend. Clipboard
//! and input injection stay denied, but win32k itself remains available because
//! ordinary console tools such as Node cannot start without it.

use std::net::SocketAddr;
use std::path::Path;

use mxc_sdk::v1::{
    self, configs, ContainerRequest, Containment, FilesystemPolicy, MxcProcess, NetworkAction,
    NetworkEgressPolicy, NetworkIngressPolicy, NetworkPeerPolicy, NetworkPolicy, NetworkRulePolicy,
    SpawnOptions, UiPolicy,
};

/// Whether this host can service the network shape commands need. Probing is
/// read-only; a later per-command launch failure is still fatal for that
/// command rather than a silent fall back to advisory confinement.
pub fn available() -> bool {
    use std::sync::OnceLock;
    static WORKS: OnceLock<bool> = OnceLock::new();
    *WORKS.get_or_init(|| {
        let request = ContainerRequest {
            network: Some(network_policy(true)),
            ..ContainerRequest::new("cmd.exe /d /c exit 0")
        };
        v1::probe(Some(&request))
            .map(|output| output.tier.is_some())
            .unwrap_or(false)
    })
}

/// The user's credential material, denied to every command outright: a shell
/// cannot be pattern-matched into revealing what it reads, so the confinement
/// itself keeps `.ssh`, cloud credentials and the Windows credential stores
/// out of reach. Nothing here can be inside the workspace, which is the one
/// place commands may write.
fn credential_denies() -> Vec<String> {
    let mut denied: Vec<String> = Vec::new();
    if let Ok(home) = std::env::var("USERPROFILE") {
        for path in crate::policy::credential_paths(&home.replace('\\', "/")) {
            // The container backend fails its whole security environment when
            // a denied path is not there to be denied, and a path that does
            // not exist has nothing to protect either way.
            if std::fs::symlink_metadata(&path).is_err() {
                continue;
            }
            denied.push(ordinary(Path::new(&path)));
        }
    }
    for var in ["APPDATA", "LOCALAPPDATA"] {
        if let Ok(base) = std::env::var(var) {
            denied.push(ordinary(Path::new(&format!(
                "{base}/Microsoft/Credentials"
            ))));
        }
    }
    for path in crate::policy::extra_denied_reads() {
        denied.push(ordinary(Path::new(&path)));
    }
    denied.sort();
    denied.dedup();
    denied
}

/// Starts `command` in a fresh container. The caller owns the returned live
/// process; dropping it kills the tree, and killing it is tree-wide because
/// the backend places it in a kill-on-close job before resuming it.
pub fn start(
    root: &Path,
    command: &str,
    kind: crate::shell::ShellKind,
    proxy: Option<SocketAddr>,
    environment: &[(String, String)],
) -> Result<MxcProcess, String> {
    let root_text = ordinary(root);
    let scratch = scratch().ok_or("the confined scratch directory could not be created")?;
    let scratch_text = ordinary(&scratch);
    let mut readwrite = vec![root_text.clone(), scratch_text.clone()];
    // Directories the person linked to this workspace are writable like it (ADR 0092).
    readwrite.extend(crate::shell::linked(root).iter().map(|dir| ordinary(dir)));
    readwrite.sort();
    readwrite.dedup();

    let mut entries = vec![
        ("TEMP".to_owned(), scratch_text.clone()),
        ("TMP".to_owned(), scratch_text.clone()),
        (
            "npm_config_cache".to_owned(),
            ordinary(&scratch.join("npm-cache")),
        ),
        // Bare names never resolve in the current directory: the workspace is
        // agent-writable, so a planted `git.cmd` there must never win.
        (
            "NoDefaultCurrentDirectoryInExePath".to_owned(),
            "1".to_owned(),
        ),
    ];
    if let Some(proxy) = proxy {
        let address = format!("http://{proxy}");
        entries.extend([
            ("HTTP_PROXY".to_owned(), address.clone()),
            ("HTTPS_PROXY".to_owned(), address.clone()),
            ("ALL_PROXY".to_owned(), address),
            ("NO_PROXY".to_owned(), "localhost,127.0.0.1,::1".to_owned()),
            // Node's own HTTP client only honours the variables when told to.
            ("NODE_USE_ENV_PROXY".to_owned(), "1".to_owned()),
        ]);
    }
    // The container starts from the user's clean profile environment rather
    // than this process's environment, so model keys and other secrets in the
    // host process do not leak into commands. Toolchain location variables are
    // the exception: they are not credentials, and without them a shell or
    // activation script that prepared the parent process would silently stop
    // working inside the container.
    for name in [
        "PATH",
        "Path",
        "PATHEXT",
        "PSModulePath",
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
    ] {
        if let Ok(value) = std::env::var(name) {
            entries.push((name.to_owned(), value));
        }
    }
    entries.extend(environment.iter().cloned());

    let request = ContainerRequest {
        command: crate::shell::command_line(kind, command),
        working_directory: Some(root_text),
        filesystem: Some(FilesystemPolicy {
            readwrite_paths: readwrite,
            readonly_paths: fixed_drive_roots(),
            denied_paths: credential_denies(),
            clear_policy_on_exit: Some(true),
        }),
        network: Some(network_policy(proxy.is_some())),
        ui: Some(UiPolicy {
            disable: false,
            ..UiPolicy::default()
        }),
        // Zero is the contract's infinite timeout. Kaelvik owns user-visible
        // deadlines itself; background commands must not be timed out by MXC.
        timeout_ms: Some(0),
        containment: Containment::ProcessContainer(configs::ProcessContainerConfig::default()),
        environment: Some(entries),
        inherit_default_environment: Some(true),
        ..ContainerRequest::new("")
    };
    v1::spawn(request, SpawnOptions::default()).map_err(|error| {
        format!(
            "the command could not be confined in a process container, so it was not run: {error}"
        )
    })
}

/// With an allowlist proxy, direct outbound traffic is denied but every IPv4
/// loopback port remains reachable. That is deliberately the macOS seatbelt
/// shape: the allowlist proxy is reachable and local development servers keep
/// working. The SDK's runtime-proxy mode is not used because it permits the
/// proxy port alone and would break those servers. Without a proxy the core's
/// network policy is open, so both directions explicitly allow traffic while
/// the filesystem and process-tree confinement still apply.
fn network_policy(restricted: bool) -> NetworkPolicy {
    if !restricted {
        return NetworkPolicy {
            egress: Some(NetworkEgressPolicy {
                default: Some(NetworkAction::Allow),
                allow: None,
                deny: None,
            }),
            ingress: Some(NetworkIngressPolicy {
                default: Some(NetworkAction::Allow),
                host_loopback: Some(NetworkAction::Allow),
            }),
            runtime_config: None,
        };
    }
    NetworkPolicy {
        egress: Some(NetworkEgressPolicy {
            default: Some(NetworkAction::Deny),
            allow: Some(vec![NetworkRulePolicy {
                to: Some(vec![NetworkPeerPolicy::new("127.0.0.0/8")]),
                ports: None,
            }]),
            deny: None,
        }),
        ingress: Some(NetworkIngressPolicy {
            default: Some(NetworkAction::Deny),
            host_loopback: Some(NetworkAction::Allow),
        }),
        runtime_config: None,
    }
}

/// The root of every fixed drive, readable so toolchains and system files keep
/// working. Removable drives, mapped drives and UNC shares are not enumerated
/// here; the workspace itself is still granted read-write wherever it is.
fn fixed_drive_roots() -> Vec<String> {
    use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetLogicalDriveStringsW};
    use windows_sys::Win32::System::WindowsProgramming::DRIVE_FIXED;

    let mut buffer = vec![0u16; 512];
    // SAFETY: the buffer is valid writable memory of the length passed. The
    // returned length is bounded by that same length per the API contract.
    let length = unsafe { GetLogicalDriveStringsW(buffer.len() as u32, buffer.as_mut_ptr()) };
    if length == 0 || length as usize >= buffer.len() {
        return Vec::new();
    }
    let mut roots = Vec::new();
    for entry in buffer[..length as usize].split(|unit| *unit == 0) {
        if entry.is_empty() {
            continue;
        }
        // `split` excludes the terminator, so make an explicitly terminated copy.
        let mut terminated = entry.to_vec();
        terminated.push(0);
        // SAFETY: `terminated` is a live NUL-terminated UTF-16 drive root.
        if unsafe { GetDriveTypeW(terminated.as_ptr()) } == DRIVE_FIXED {
            roots.push(String::from_utf16_lossy(entry));
        }
    }
    roots
}

/// Windows canonical paths use the `\?\` verbatim prefix. ProcessContainer
/// policy entries and `cmd.exe`'s current directory need the ordinary form.
fn ordinary(path: &Path) -> String {
    let text = path.to_string_lossy().into_owned();
    if let Some(unc) = text.strip_prefix("\\\\?\\UNC\\") {
        format!("\\\\{unc}")
    } else {
        text.strip_prefix("\\\\?\\").unwrap_or(&text).to_owned()
    }
}

fn scratch() -> Option<std::path::PathBuf> {
    let dir = std::env::temp_dir().join("kaelvik-scratch");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_network_policy_allows_and_restricted_policy_denies_direct_egress() {
        let open = network_policy(false);
        assert_eq!(
            open.egress.as_ref().and_then(|egress| egress.default),
            Some(NetworkAction::Allow)
        );
        assert_eq!(
            open.ingress.as_ref().and_then(|ingress| ingress.default),
            Some(NetworkAction::Allow)
        );

        let restricted = network_policy(true);
        assert_eq!(
            restricted.egress.as_ref().and_then(|egress| egress.default),
            Some(NetworkAction::Deny)
        );
        assert_eq!(
            restricted
                .ingress
                .as_ref()
                .and_then(|ingress| ingress.host_loopback),
            Some(NetworkAction::Allow)
        );
    }

    #[test]
    fn verbatim_paths_become_ordinary_paths() {
        assert_eq!(ordinary(Path::new(r"\\?\C:\work")), "C:\\work");
        assert_eq!(
            ordinary(Path::new(r"\\?\UNC\server\share")),
            "\\\\server\\share"
        );
        assert_eq!(ordinary(Path::new(r"C:\work")), "C:\\work");
    }
}
