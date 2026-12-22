#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used))]

mod audit;
mod base64;
mod bundle;
mod documents;
mod edit;
mod error;
mod filelock;
#[cfg(windows)]
mod job;
#[cfg(target_os = "linux")]
mod linux;
mod lsp;
#[cfg(windows)]
mod mxc;
mod netproxy;
mod paths;
mod policy;
mod protocol;
mod review;
mod rules;
mod search;
mod secrets;
mod securefs;
mod server;
mod shell;
mod store;
mod submit;
mod text;
mod tools;
mod watch;

#[cfg(test)]
mod lsp_real_tests;
#[cfg(test)]
mod lsp_tests;
#[cfg(test)]
mod testing;

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use audit::Audit;
use paths::Workspace;
use server::Server;

const USAGE: &str = "usage: kaelvik-core --workspace <dir> [--extra-root <dir>]... [--audit <file>] [--snapshots <dir>] [--policy-key <hex>] [--network-allow <host,host>] [--sessions <dir>]";

/// Serves line-delimited JSON-RPC on stdin and stdout until stdin closes.
fn main() -> ExitCode {
    if std::env::args().nth(1).as_deref() == Some("--extract-spreadsheet") {
        return match documents::read_spreadsheet(std::io::stdin().lock()) {
            Ok(text) => match std::io::stdout().lock().write_all(text.as_bytes()) {
                Ok(()) => ExitCode::SUCCESS,
                Err(_) => ExitCode::FAILURE,
            },
            Err(error) => ExitCode::from(error as u8),
        };
    }
    #[cfg(target_os = "linux")]
    if let Some(code) = linux::hidden_main(&std::env::args().skip(1).collect::<Vec<_>>()) {
        return ExitCode::from(u8::try_from(code).unwrap_or(1));
    }
    let server = match configure(std::env::args().skip(1)) {
        Ok(server) => server,
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(2);
        }
    };
    let result = serve(server);
    #[cfg(target_os = "linux")]
    linux::cleanup();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("kaelvik-core: {error}");
            ExitCode::FAILURE
        }
    }
}

fn configure(mut arguments: impl Iterator<Item = String>) -> Result<Server, String> {
    let mut workspace = None;
    let mut audit = None;
    let mut snapshots = None;
    let mut policy_key = None;
    let mut extra_hosts = Vec::new();
    let mut extra_roots = Vec::new();
    let mut sessions = None;
    let mut memory = None;
    while let Some(flag) = arguments.next() {
        let value = arguments.next().ok_or(USAGE)?;
        match flag.as_str() {
            "--workspace" => workspace = Some(PathBuf::from(value)),
            "--extra-root" => extra_roots.push(PathBuf::from(value)),
            "--audit" => audit = Some(PathBuf::from(value)),
            "--snapshots" => snapshots = Some(PathBuf::from(value)),
            "--sessions" => sessions = Some(PathBuf::from(value)),
            "--user-memory" => memory = Some(PathBuf::from(value)),
            "--network-allow" => {
                extra_hosts = value
                    .split(',')
                    .map(|host| host.trim().to_ascii_lowercase())
                    .filter(|host| !host.is_empty())
                    .collect();
            }
            "--policy-key" => {
                policy_key = Some(
                    bundle::unhex::<32>(&value)
                        .ok_or("the policy key must be 64 hexadecimal characters")?,
                );
            }
            _ => return Err(USAGE.to_owned()),
        }
    }
    let workspace = Workspace::open(&workspace.ok_or(USAGE)?)
        .map_err(|error| error.to_string())?
        .with_extra(&extra_roots)
        .map_err(|error| error.to_string())?
        .with_memory(memory.as_deref());
    // Commands started in the workspace may write to what the person linked to
    // it; the set is fixed here, before any command runs (ADR 0092).
    shell::link(workspace.root(), workspace.extra());
    #[cfg(target_os = "linux")]
    linux::initialize_workspace_root(workspace.root());
    let project = workspace
        .root()
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let audit = match audit {
        Some(path) => {
            Audit::to_file(&path).map_err(|error| format!("cannot open audit log: {error}"))?
        }
        None => Audit::disabled(),
    }
    .for_project(&project);
    Ok(Server::new(
        workspace,
        audit,
        review::Snapshots::new(snapshots),
        policy_key,
    )
    .with_extra_hosts(extra_hosts)
    .with_sessions(sessions))
}

/// Requests are read on their own thread, so a command that is still running
/// does not hold up the next request: reading a file, a session page or an
/// approval is answered at once, and `tools.cancel` can stop the command.
/// Answers go out as they are ready, matched to requests by id.
fn serve(mut server: Server) -> std::io::Result<()> {
    let (events, received) = std::sync::mpsc::channel();
    server.answer_while_commands_run(events.clone());
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if events.send(server::Event::Line(line)).is_err() {
                return;
            }
        }
        let _ = events.send(server::Event::Closed);
    });
    let mut output = std::io::stdout().lock();
    // Once the host has gone, running commands are stopped; their ends are
    // waited for, briefly, so nothing they started is left behind.
    let mut closing: Option<std::time::Instant> = None;
    loop {
        let event = match closing {
            None => received.recv(),
            Some(since) => {
                let left = std::time::Duration::from_secs(10).saturating_sub(since.elapsed());
                received
                    .recv_timeout(left)
                    .map_err(|_| std::sync::mpsc::RecvError)
            }
        };
        let Ok(event) = event else { break };
        if matches!(event, server::Event::Closed) {
            closing = Some(std::time::Instant::now());
        }
        let lines = server.handle_event(event);
        let mut written = Ok(());
        for line in lines {
            written = written.and_then(|()| writeln!(output, "{line}"));
        }
        if let Err(error) = written.and_then(|()| output.flush()) {
            server.cancel_all();
            return Err(error);
        }
        if closing.is_some() && server.idle() {
            break;
        }
    }
    Ok(())
}
