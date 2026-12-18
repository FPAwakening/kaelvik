//! Language servers for the agent's code-navigation tools.
//!
//! A language server is a program, so it is started the way a command is:
//! through `shell::Piped`, under the same confinement (the write boundary,
//! the allowlist proxy, the network namespace or container where the platform
//! has one), and only after the same rules and the person's approval allow
//! its command line. The command line comes from the core's defaults or the
//! host's settings, never from the agent or the project, and a program found
//! inside the workspace is never started: the agent can write there.
//!
//! One server per language per core (that is, per conversation), started on
//! first use, reused for every later call, stopped after a configurable idle
//! time and started again (without asking again) when it is next needed or
//! after it crashes. A server that crashes three times within ten minutes is
//! left stopped until the conversation is reopened or the settings change.

pub mod edit;

mod client;
mod fmt;
mod manager;
mod query;
mod spec;
#[cfg(test)]
mod tests;
mod wire;

pub use manager::{Baseline, Event, Gate, Manager};
pub use query::{definitions, Query, Tool};
pub use spec::Spec;
#[cfg(test)]
pub use spec::{default_specs, locate};
#[cfg(test)]
pub use wire::{frame, path_to_uri, read_message};

pub(crate) use client::{normal_uri, Client};
pub(crate) use query::position;
pub(crate) use wire::{column_of, uri_to_path};

use std::time::Duration;

/// The agent tools answered by language servers. All of them only look.
pub const TOOLS: [&str; 5] = [
    "go_to_definition",
    "find_references",
    "hover",
    "workspace_symbols",
    "diagnostics",
];

/// The language-server tools that change files. The server only proposes;
/// the core checks, shows and writes each file as it does for file_edit.
pub const EDIT_TOOLS: [&str; 2] = ["rename_symbol", "code_action"];

/// Every tool answered through a language server.
pub fn is_tool(name: &str) -> bool {
    TOOLS.contains(&name) || EDIT_TOOLS.contains(&name)
}

pub(crate) const START_TIMEOUT: Duration = Duration::from_secs(60);
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a freshly started server is given to finish loading the project before the first question.
pub(crate) const READY_TIMEOUT: Duration = Duration::from_secs(45);
pub(crate) const MAX_CRASHES: usize = 3;
pub(crate) const CRASH_WINDOW: Duration = Duration::from_secs(600);
pub(crate) const MAX_OPEN_DOCUMENTS: usize = 64;
pub(crate) const MAX_LISTED: usize = 200;
pub(crate) const MAX_HOVER_BYTES: usize = 8 * 1024;
