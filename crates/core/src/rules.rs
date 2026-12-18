//! Permission rules and protected paths configured beyond the built-in ones.
//!
//! Three layers: the organization's (inside the signed policy bundle), the
//! project's and the person's (both handed over by the host, which keeps them
//! outside the workspace so the agent cannot edit them). Rules only ever make
//! things stricter than the built-in decision: a deny or ask rule from any
//! layer wins, and an allow rule never turns a refusal into permission; it
//! only lets the host skip asking for something that would otherwise be asked,
//! and only where the host already may (a confined command, a file change).
//! The organization can also switch off allow rules from the lower layers.

use std::path::Path;
use std::sync::{LazyLock, RwLock};

use globset::{GlobBuilder, GlobMatcher};
use serde_json::{json, Value};

pub const MAX_RULES: usize = 200;
pub const MAX_PROTECTED: usize = 100;
const MAX_PATTERN: usize = 300;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Effect {
    Allow,
    Ask,
    Deny,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    /// A tool name, `*` allowed: `file_write`, `browser_*`.
    Tool,
    /// A command prefix, matched word by word: `npm test`, `git push`.
    Command,
    /// A workspace path glob for changes: `src/**/*.sql`, `secrets/`, `*.lock`.
    Path,
    /// An external tool as `server/tool`, `*` allowed: `jira/*`.
    Mcp,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, PartialOrd, Ord)]
pub enum Layer {
    Org,
    Project,
    User,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Guard {
    /// May be read, never changed.
    ReadOnly,
    /// Neither read, listed, searched nor changed: as if it were not there.
    Hidden,
}

#[derive(Clone, Debug)]
pub struct Rule {
    pub effect: Effect,
    pub kind: Kind,
    pub pattern: String,
    pub layer: Layer,
    pub note: String,
    glob: Option<GlobMatcher>,
}

#[derive(Clone, Debug)]
pub struct Protected {
    pub pattern: String,
    pub guard: Guard,
    pub layer: Layer,
    pub note: String,
    glob: GlobMatcher,
}

/// What one call is, as far as rules are concerned.
#[derive(Clone, Copy, Debug)]
pub enum Subject<'a> {
    Tool(&'a str),
    Command(&'a str),
    Path { path: &'a str, write: bool },
    Mcp(&'a str),
}

impl Effect {
    pub fn name(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Ask => "ask",
            Self::Deny => "deny",
        }
    }
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Tool => "tool",
            Self::Command => "command",
            Self::Path => "path",
            Self::Mcp => "mcp",
        }
    }
}

impl Layer {
    pub fn name(self) -> &'static str {
        match self {
            Self::Org => "org",
            Self::Project => "project",
            Self::User => "user",
        }
    }
}

impl Guard {
    pub fn name(self) -> &'static str {
        match self {
            Self::ReadOnly => "readonly",
            Self::Hidden => "hidden",
        }
    }
}

/// A path glob as people write them: a bare name matches at any depth, a
/// trailing slash means everything under that directory.
fn path_glob(pattern: &str) -> Result<GlobMatcher, String> {
    // A directory is matched as itself: `covers` checks every directory above a path.
    let mut text = pattern
        .trim()
        .trim_start_matches("./")
        .trim_end_matches('/')
        .to_owned();
    if text.is_empty() {
        return Err(format!("\"{pattern}\" names no path"));
    }
    if !text.contains('/') {
        text = format!("**/{text}");
    }
    GlobBuilder::new(&text)
        .literal_separator(true)
        .case_insensitive(true)
        .build()
        .map(|glob| glob.compile_matcher())
        .map_err(|error| format!("\"{pattern}\" is not a valid path pattern: {error}"))
}

/// A path is covered when it or any directory above it matches.
fn covers(glob: &GlobMatcher, path: &str) -> bool {
    let path = path.trim_matches('/');
    if path.is_empty() {
        return false;
    }
    let mut at = path;
    loop {
        if glob.is_match(at) {
            return true;
        }
        match at.rsplit_once('/') {
            Some((parent, _)) => at = parent,
            None => return false,
        }
    }
}

/// `*` stands for any run of characters; everything else is literal.
fn wildcard(pattern: &str, text: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    if parts.len() == 1 {
        return pattern == text;
    }
    let mut rest = text;
    for (index, part) in parts.iter().enumerate() {
        if index == 0 {
            match rest.strip_prefix(part) {
                Some(after) => rest = after,
                None => return false,
            }
        } else if index == parts.len() - 1 {
            return rest.ends_with(part);
        } else {
            match rest.find(part) {
                Some(at) => rest = &rest[at + part.len()..],
                None => return false,
            }
        }
    }
    true
}

/// Anything that strings commands together or redirects them.
fn compound(command: &str) -> bool {
    ["&&", "||", ";", "|", "`", "$(", ">", "<", "\n", "&"]
        .iter()
        .any(|token| command.contains(token))
}

fn words(text: &str) -> Vec<&str> {
    text.split_whitespace().collect()
}

fn starts_with_words(command: &str, prefix: &str) -> bool {
    let command = words(command);
    let prefix = words(prefix);
    !prefix.is_empty()
        && command.len() >= prefix.len()
        && prefix
            .iter()
            .zip(&command)
            .all(|(want, have)| wildcard(want, have))
}

/// The commands a line runs, split at every operator that joins two.
fn segments(command: &str) -> Vec<&str> {
    command
        .split(['&', '|', ';', '\n', '(', ')', '`'])
        .map(str::trim)
        .map(|part| part.trim_start_matches('$').trim())
        .filter(|part| !part.is_empty())
        .collect()
}

impl Rule {
    pub fn parse(value: &Value, layer: Layer) -> Result<Self, String> {
        let effect = match value["effect"].as_str() {
            Some("allow") => Effect::Allow,
            Some("ask") => Effect::Ask,
            Some("deny") => Effect::Deny,
            _ => return Err("a rule's effect must be allow, ask or deny".into()),
        };
        let kind = match value["kind"].as_str() {
            Some("tool") => Kind::Tool,
            Some("command") => Kind::Command,
            Some("path") => Kind::Path,
            Some("mcp") => Kind::Mcp,
            _ => return Err("a rule's kind must be tool, command, path or mcp".into()),
        };
        let pattern = pattern_of(value)?;
        let glob = if kind == Kind::Path {
            Some(path_glob(&pattern)?)
        } else {
            None
        };
        Ok(Self {
            effect,
            kind,
            pattern,
            layer,
            note: note_of(value),
            glob,
        })
    }

    /// Whether this rule speaks about `subject`. Allow rules for commands
    /// never cover a line that joins several commands: approving `npm test`
    /// must not approve `npm test && curl ...`. Deny and ask rules look at
    /// every command in the line.
    pub fn matches(&self, subject: Subject<'_>) -> bool {
        match (self.kind, subject) {
            (Kind::Tool, Subject::Tool(name)) => wildcard(&self.pattern, name),
            (Kind::Mcp, Subject::Mcp(name)) => {
                let plain = name.strip_prefix("mcp__").unwrap_or(name);
                let named = plain.split_once("__").map_or_else(
                    || plain.to_owned(),
                    |(server, tool)| format!("{server}/{tool}"),
                );
                wildcard(&self.pattern, &named)
                    || (!self.pattern.contains('/') && wildcard(&self.pattern, plain))
            }
            (Kind::Command, Subject::Command(command)) => {
                if self.effect == Effect::Allow {
                    !compound(command) && starts_with_words(command, &self.pattern)
                } else {
                    segments(command)
                        .iter()
                        .any(|part| starts_with_words(part, &self.pattern))
                }
            }
            // Path rules are about changing files; keeping a file from being read is what protected paths do.
            (Kind::Path, Subject::Path { path, write: true }) => {
                self.glob.as_ref().is_some_and(|glob| covers(glob, path))
            }
            _ => false,
        }
    }

    pub fn describe(&self) -> Value {
        json!({
            "effect": self.effect.name(),
            "kind": self.kind.name(),
            "pattern": self.pattern,
            "layer": self.layer.name(),
            "note": self.note,
        })
    }
}

impl Protected {
    pub fn parse(value: &Value, layer: Layer) -> Result<Self, String> {
        let guard = match value["mode"].as_str() {
            Some("readonly") => Guard::ReadOnly,
            Some("hidden") => Guard::Hidden,
            _ => return Err("a protected path's mode must be readonly or hidden".into()),
        };
        let pattern = pattern_of(value)?;
        Ok(Self {
            glob: path_glob(&pattern)?,
            pattern,
            guard,
            layer,
            note: note_of(value),
        })
    }

    pub fn covers(&self, path: &str) -> bool {
        covers(&self.glob, path)
    }

    pub fn describe(&self) -> Value {
        json!({
            "pattern": self.pattern,
            "mode": self.guard.name(),
            "layer": self.layer.name(),
            "note": self.note,
        })
    }
}

fn pattern_of(value: &Value) -> Result<String, String> {
    let pattern = value["pattern"].as_str().unwrap_or_default().trim();
    if pattern.is_empty() || pattern.len() > MAX_PATTERN || pattern.chars().any(char::is_control) {
        return Err(format!(
            "a pattern must be 1 to {MAX_PATTERN} printable characters"
        ));
    }
    Ok(pattern.to_owned())
}

fn note_of(value: &Value) -> String {
    value["note"]
        .as_str()
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .take(200)
        .collect()
}

/// Every layer's rules and protected paths, as the core applies them.
#[derive(Clone, Debug)]
pub struct RuleSet {
    pub rules: Vec<Rule>,
    pub protected: Vec<Protected>,
    /// Whether allow rules from the project and the person count. Only the organization can say no.
    pub local_allow: bool,
}

impl Default for RuleSet {
    fn default() -> Self {
        Self {
            rules: Vec::new(),
            protected: Vec::new(),
            local_allow: true,
        }
    }
}

/// The outcome of the configured rules for one call.
#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// A protected path or a deny rule refuses it.
    Deny(String),
    /// An ask rule wants the person asked, even where they approved the tool for the session.
    Ask(String),
    /// Nothing configured stands in the way; `allowed_by` is an allow rule that covers it, if any.
    Default { allowed_by: Option<Value> },
}

pub fn parse_rules(value: Option<&Value>, layer: Layer) -> Result<Vec<Rule>, String> {
    let Some(list) = value.filter(|value| !value.is_null()) else {
        return Ok(Vec::new());
    };
    let list = list
        .as_array()
        .filter(|list| list.len() <= MAX_RULES)
        .ok_or(format!("rules must be a list of at most {MAX_RULES}"))?;
    list.iter().map(|rule| Rule::parse(rule, layer)).collect()
}

pub fn parse_protected(value: Option<&Value>, layer: Layer) -> Result<Vec<Protected>, String> {
    let Some(list) = value.filter(|value| !value.is_null()) else {
        return Ok(Vec::new());
    };
    let list = list
        .as_array()
        .filter(|list| list.len() <= MAX_PROTECTED)
        .ok_or(format!(
            "protected paths must be a list of at most {MAX_PROTECTED}"
        ))?;
    list.iter()
        .map(|entry| Protected::parse(entry, layer))
        .collect()
}

impl RuleSet {
    /// What the configured rules say about a call made of `subjects`.
    pub fn judge(&self, subjects: &[Subject<'_>]) -> Outcome {
        for subject in subjects {
            if let Subject::Path { path, write } = *subject {
                for entry in &self.protected {
                    if !entry.covers(path) {
                        continue;
                    }
                    match entry.guard {
                        Guard::Hidden => {
                            return Outcome::Deny(format!(
                                "protected path ({} layer, hidden): {}",
                                entry.layer.name(),
                                entry.pattern
                            ))
                        }
                        Guard::ReadOnly if write => {
                            return Outcome::Deny(format!(
                                "protected path ({} layer, read-only): {}",
                                entry.layer.name(),
                                entry.pattern
                            ))
                        }
                        Guard::ReadOnly => {}
                    }
                }
            }
        }
        let hit = |effect: Effect| {
            self.rules.iter().find(|rule| {
                rule.effect == effect
                    && (effect != Effect::Allow || rule.layer == Layer::Org || self.local_allow)
                    && subjects.iter().any(|subject| rule.matches(*subject))
            })
        };
        if let Some(rule) = hit(Effect::Deny) {
            return Outcome::Deny(format!(
                "rule ({} layer) denies {} \"{}\"",
                rule.layer.name(),
                rule.kind.name(),
                rule.pattern
            ));
        }
        if let Some(rule) = hit(Effect::Ask) {
            return Outcome::Ask(format!(
                "rule ({} layer) asks for {} \"{}\"",
                rule.layer.name(),
                rule.kind.name(),
                rule.pattern
            ));
        }
        Outcome::Default {
            allowed_by: hit(Effect::Allow).map(Rule::describe),
        }
    }

    /// Every rule that speaks about any of `subjects`, strictest first, for the simulator.
    pub fn chain(&self, subjects: &[Subject<'_>]) -> Vec<Value> {
        let mut hits: Vec<&Rule> = self
            .rules
            .iter()
            .filter(|rule| subjects.iter().any(|subject| rule.matches(*subject)))
            .collect();
        hits.sort_by_key(|rule| {
            (
                match rule.effect {
                    Effect::Deny => 0,
                    Effect::Ask => 1,
                    Effect::Allow => 2,
                },
                rule.layer,
            )
        });
        let mut chain: Vec<Value> = Vec::new();
        for subject in subjects {
            if let Subject::Path { path, .. } = *subject {
                for entry in self.protected.iter().filter(|entry| entry.covers(path)) {
                    let mut item = entry.describe();
                    item["kind"] = json!("protected");
                    if !chain.contains(&item) {
                        chain.push(item);
                    }
                }
            }
        }
        chain.extend(hits.into_iter().map(|rule| {
            let mut item = rule.describe();
            if rule.effect == Effect::Allow && rule.layer != Layer::Org && !self.local_allow {
                item["ignored"] =
                    json!("the organization does not accept allow rules from this layer");
            }
            item
        }));
        chain
    }

    /// Whether a workspace path is hidden by a configured protected path.
    #[cfg(test)]
    pub fn hides(&self, path: &str) -> bool {
        self.protected
            .iter()
            .any(|entry| entry.guard == Guard::Hidden && entry.covers(path))
    }

    pub fn describe(&self) -> Value {
        json!({
            "rules": self.rules.iter().map(Rule::describe).collect::<Vec<_>>(),
            "protected": self.protected.iter().map(Protected::describe).collect::<Vec<_>>(),
            "localAllow": self.local_allow,
        })
    }
}

// The hidden paths in force, for the searches and listings that walk the
// workspace without going through a call's decision. They are keyed by
// workspace: production runs one core per process, while tests run several
// cores side by side and must not hide one another's files. The map sits
// behind a lock because one core answers requests on many threads at once.
static HIDDEN: LazyLock<RwLock<std::collections::HashMap<std::path::PathBuf, Vec<Protected>>>> =
    LazyLock::new(|| RwLock::new(std::collections::HashMap::new()));

pub fn set_hidden(root: &Path, entries: Vec<Protected>) {
    let entries: Vec<Protected> = entries
        .into_iter()
        .filter(|entry| entry.guard == Guard::Hidden)
        .collect();
    let mut guard = HIDDEN
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.insert(root.to_path_buf(), entries);
}

/// Whether searching and listing must pass over a workspace path. This is the
/// one question every walk asks, and it covers both the paths configured as
/// hidden and the built-in protected names (credentials, repository
/// internals): nothing that must not be read should even be seen.
pub fn hidden(root: &Path, path: &str) -> bool {
    if crate::policy::is_protected(path) {
        return true;
    }
    HIDDEN
        .read()
        .map(|entries| {
            entries
                .get(root)
                .is_some_and(|entries| entries.iter().any(|entry| entry.covers(path)))
        })
        .unwrap_or(false)
}

/// The rule a person would be offered when they choose "always allow" for a call.
/// `None` where no narrow rule fits, such as a line that joins several commands.
pub fn suggest(tool: &str, command: Option<&str>) -> Option<Value> {
    match command {
        Some(command) => {
            if compound(command) {
                return None;
            }
            let words = words(command);
            let first = *words.first()?;
            // Package managers and build tools are only meaningful with their subcommand.
            let two = [
                "npm", "pnpm", "yarn", "npx", "cargo", "git", "go", "python", "python3", "py",
                "node", "make", "dotnet", "mvn", "gradle", "gradlew", "pip", "uv", "deno", "bun",
            ]
            .contains(&first.to_ascii_lowercase().as_str());
            let take = if two { 2 } else { 1 };
            let prefix = words
                .iter()
                .take(take)
                .copied()
                .collect::<Vec<_>>()
                .join(" ");
            Some(json!({ "effect": "allow", "kind": "command", "pattern": prefix }))
        }
        None => Some(json!({ "effect": "allow", "kind": "tool", "pattern": tool })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(effect: &str, kind: &str, pattern: &str, layer: Layer) -> Rule {
        Rule::parse(
            &json!({ "effect": effect, "kind": kind, "pattern": pattern }),
            layer,
        )
        .unwrap()
    }

    fn guard(pattern: &str, mode: &str, layer: Layer) -> Protected {
        Protected::parse(&json!({ "pattern": pattern, "mode": mode }), layer).unwrap()
    }

    #[test]
    fn path_patterns_cover_names_at_any_depth_and_whole_directories() {
        let bare = guard("secrets.yaml", "hidden", Layer::User);
        assert!(bare.covers("secrets.yaml"));
        assert!(bare.covers("deploy/prod/secrets.yaml"));
        assert!(!bare.covers("deploy/secrets.yaml.example"));
        let dir = guard("vendor/", "readonly", Layer::User);
        assert!(dir.covers("vendor/lib/a.js"));
        assert!(!dir.covers("src/vendor.js"));
        let named = guard("build", "hidden", Layer::User);
        assert!(named.covers("build/out.js"));
        assert!(named.covers("apps/web/build/x/y.css"));
        let deep = guard("db/**/*.sql", "readonly", Layer::User);
        assert!(deep.covers("db/migrations/001.sql"));
        assert!(deep.covers("DB/Init.SQL"));
        assert!(!deep.covers("src/db.sql"));
    }

    #[test]
    fn protected_paths_refuse_reads_of_hidden_and_writes_of_read_only() {
        let set = RuleSet {
            protected: vec![
                guard("config/prod/", "hidden", Layer::Org),
                guard("*.lock", "readonly", Layer::Project),
            ],
            ..RuleSet::default()
        };
        let read = |path| set.judge(&[Subject::Path { path, write: false }]);
        let write = |path| set.judge(&[Subject::Path { path, write: true }]);
        assert!(matches!(read("config/prod/db.json"), Outcome::Deny(_)));
        assert!(matches!(write("config/prod/db.json"), Outcome::Deny(_)));
        assert!(matches!(read("Cargo.lock"), Outcome::Default { .. }));
        assert!(matches!(write("Cargo.lock"), Outcome::Deny(_)));
        assert!(matches!(write("src/main.rs"), Outcome::Default { .. }));
        assert!(set.hides("config/prod/x"));
        assert!(!set.hides("Cargo.lock"));
    }

    #[test]
    fn deny_beats_ask_beats_allow_whatever_the_layer() {
        let set = RuleSet {
            rules: vec![
                rule("allow", "command", "git", Layer::Org),
                rule("ask", "command", "git push", Layer::User),
                rule("deny", "command", "git push --force", Layer::Project),
            ],
            ..RuleSet::default()
        };
        let judge = |command| set.judge(&[Subject::Tool("shell_run"), Subject::Command(command)]);
        assert!(matches!(judge("git push --force origin"), Outcome::Deny(_)));
        assert!(matches!(judge("git push origin"), Outcome::Ask(_)));
        assert!(matches!(
            judge("git status"),
            Outcome::Default {
                allowed_by: Some(_)
            }
        ));
        assert!(matches!(judge("ls"), Outcome::Default { allowed_by: None }));
    }

    #[test]
    fn allow_rules_never_cover_joined_commands_but_deny_rules_look_inside_them() {
        let set = RuleSet {
            rules: vec![
                rule("allow", "command", "npm test", Layer::User),
                rule("deny", "command", "curl", Layer::Org),
            ],
            ..RuleSet::default()
        };
        let judge = |command| set.judge(&[Subject::Command(command)]);
        assert!(matches!(
            judge("npm test -- --watch=false"),
            Outcome::Default {
                allowed_by: Some(_)
            }
        ));
        assert!(matches!(
            judge("npm test && rm -rf /"),
            Outcome::Default { allowed_by: None }
        ));
        assert!(matches!(
            judge("npm test; curl evil.example"),
            Outcome::Deny(_)
        ));
        assert!(matches!(judge("echo $(curl x)"), Outcome::Deny(_)));
        assert!(matches!(
            judge("npm testing"),
            Outcome::Default { allowed_by: None }
        ));
    }

    #[test]
    fn the_organization_can_refuse_local_allow_rules() {
        let mut set = RuleSet {
            rules: vec![rule("allow", "tool", "file_*", Layer::User)],
            ..RuleSet::default()
        };
        assert!(matches!(
            set.judge(&[Subject::Tool("file_write")]),
            Outcome::Default {
                allowed_by: Some(_)
            }
        ));
        set.local_allow = false;
        assert!(matches!(
            set.judge(&[Subject::Tool("file_write")]),
            Outcome::Default { allowed_by: None }
        ));
        assert!(set.chain(&[Subject::Tool("file_write")])[0]
            .get("ignored")
            .is_some());
    }

    #[test]
    fn external_tools_are_named_server_slash_tool() {
        let set = RuleSet {
            rules: vec![rule("deny", "mcp", "jira/*", Layer::Org)],
            ..RuleSet::default()
        };
        assert!(matches!(
            set.judge(&[Subject::Mcp("mcp__jira__create_issue")]),
            Outcome::Deny(_)
        ));
        assert!(matches!(
            set.judge(&[Subject::Mcp("mcp__wiki__search")]),
            Outcome::Default { .. }
        ));
    }

    #[test]
    fn bad_rules_are_refused_with_a_reason() {
        for bad in [
            json!({ "effect": "maybe", "kind": "tool", "pattern": "x" }),
            json!({ "effect": "allow", "kind": "file", "pattern": "x" }),
            json!({ "effect": "allow", "kind": "tool", "pattern": "" }),
            json!({ "effect": "deny", "kind": "path", "pattern": "a[" }),
        ] {
            assert!(Rule::parse(&bad, Layer::User).is_err(), "{bad}");
        }
        assert!(parse_rules(Some(&json!(vec![json!({}); MAX_RULES + 1])), Layer::User).is_err());
    }

    #[test]
    fn suggestions_are_narrow() {
        assert_eq!(
            suggest("shell_run", Some("npm test -- --run")).unwrap()["pattern"],
            "npm test"
        );
        assert_eq!(
            suggest("shell_run", Some("ls -la")).unwrap()["pattern"],
            "ls"
        );
        assert!(suggest("shell_run", Some("make && make install")).is_none());
        assert_eq!(suggest("file_edit", None).unwrap()["pattern"], "file_edit");
    }

    fn hidden_test_root() -> std::path::PathBuf {
        std::env::temp_dir().join("kaelvik-rules-hidden-root")
    }

    #[test]
    fn hidden_covers_built_in_protected_names() {
        // The built-in credentials and repository internals are part of the
        // one question walks ask, with no separate check to forget.
        assert!(hidden(&hidden_test_root(), ".env"));
        assert!(hidden(&hidden_test_root(), "deploy/.env.production"));
        assert!(!hidden(&hidden_test_root(), "deploy/.env.example"));
        assert!(hidden(&hidden_test_root(), ".git"));
        assert!(hidden(&hidden_test_root(), ".git/config"));
        assert!(hidden(&hidden_test_root(), "keys/id_rsa"));
        assert!(hidden(&hidden_test_root(), "cert.pem"));
        assert!(!hidden(&hidden_test_root(), "src/main.rs"));
    }

    #[test]
    fn hidden_paths_apply_on_every_thread() {
        // The core answers requests on many threads at once: a path hidden on
        // the thread that applied the rules must be hidden on all of them.
        set_hidden(
            &hidden_test_root(),
            vec![guard("secret.txt", "hidden", Layer::User)],
        );
        for _ in 0..4 {
            let on_a_worker = std::thread::spawn(|| hidden(&hidden_test_root(), "docs/secret.txt"));
            assert!(on_a_worker.join().unwrap());
        }
        assert!(hidden(&hidden_test_root(), "secret.txt"));
        assert!(!hidden(&hidden_test_root(), "docs/public.txt"));
        set_hidden(&hidden_test_root(), Vec::new());
    }
}
