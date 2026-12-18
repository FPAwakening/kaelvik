use serde_json::{json, Value};

use crate::error::CoreError;
use crate::policy::{decide, Action, Decision};
use crate::rules::{Layer, Outcome, Protected, Rule, RuleSet, Subject};
use crate::tools::Call;

use super::Server;

impl Server {
    /// Puts the organization's and the local layers together after either changes.
    pub(super) fn refresh_rules(&mut self) {
        let org = &self.policy.permissions;
        self.rules = RuleSet {
            rules: org
                .rules
                .iter()
                .cloned()
                .chain(self.local_rules.iter().cloned())
                .collect(),
            protected: org
                .protected
                .iter()
                .cloned()
                .chain(self.local_protected.iter().cloned())
                .collect(),
            local_allow: org.local_allow,
        };
        crate::rules::set_hidden(self.workspace.root(), self.rules.protected.clone());
    }

    /// Replaces the project's and the person's layers. The host keeps them where the agent cannot write.
    pub(super) fn set_rules(&mut self, params: &Value) -> Result<Value, CoreError> {
        let mut rules = Vec::new();
        let mut protected = Vec::new();
        for (key, layer) in [("project", Layer::Project), ("user", Layer::User)] {
            let given = params.get(key).cloned().unwrap_or(Value::Null);
            rules.extend(
                crate::rules::parse_rules(given.get("rules"), layer)
                    .map_err(|error| CoreError::InvalidRules(format!("{key}: {error}")))?,
            );
            protected.extend(
                crate::rules::parse_protected(given.get("protected"), layer)
                    .map_err(|error| CoreError::InvalidRules(format!("{key}: {error}")))?,
            );
        }
        if rules.len() > crate::rules::MAX_RULES * 2
            || protected.len() > crate::rules::MAX_PROTECTED * 2
        {
            return Err(CoreError::InvalidRules("too many rules".into()));
        }
        let before = (self.local_rules.len(), self.local_protected.len());
        let summary = |rules: &[Rule], protected: &[Protected]| {
            let count = |effect| rules.iter().filter(|rule| rule.effect == effect).count();
            format!(
                "{} allow, {} ask, {} deny, {} protected",
                count(crate::rules::Effect::Allow),
                count(crate::rules::Effect::Ask),
                count(crate::rules::Effect::Deny),
                protected.len()
            )
        };
        let after = summary(&rules, &protected);
        let changed = params
            .get("change")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .chars()
            .filter(|c| !c.is_control())
            .take(300)
            .collect::<String>();
        let quiet = params.get("quiet").and_then(Value::as_bool) == Some(true);
        self.local_rules = rules;
        self.local_protected = protected;
        self.refresh_rules();
        // Loading the saved rules at start is not a change; anything else goes on the record.
        if !quiet {
            self.audit.record(
                "permissions",
                if changed.is_empty() {
                    "local rules"
                } else {
                    &changed
                },
                "updated",
                &format!(
                    "was {} rules and {} protected; now {after}",
                    before.0, before.1
                ),
            );
        }
        Ok(self.rules.describe())
    }

    /// What every layer decides about one call, and which rules say so: the simulator on the settings page.
    pub(super) fn explain(&self, params: &Value) -> Result<Value, CoreError> {
        let value = params
            .get("value")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| CoreError::InvalidArgs("nothing to check".into()))?;
        let kind = params
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("command");
        let verdict = |name: &str, action: Action<'_>, subjects: &[Subject<'_>]| {
            let (decision, reason, allowed_by) = self.verdict(name, &action, subjects);
            json!({
                "decision": decision,
                "reason": reason,
                "preapproved": allowed_by,
                "chain": self.rules.chain(subjects),
            })
        };
        match kind {
            "command" => Ok(json!({
                "run": verdict("shell_run", Action::Shell, &[Subject::Tool("shell_run"), Subject::Command(value)]),
            })),
            "path" => {
                let path = value.trim_start_matches("./").replace('\\', "/");
                Ok(json!({
                    "read": verdict("file_read", Action::Read(&path), &[Subject::Tool("file_read"), Subject::Path { path: &path, write: false }]),
                    "write": verdict("file_edit", Action::Write(&path), &[Subject::Tool("file_edit"), Subject::Path { path: &path, write: true }]),
                }))
            }
            "tool" => {
                let forbidden = self.host_forbids(value);
                Ok(json!({
                    "use": {
                        "decision": if forbidden.is_some() { "deny" } else { "allow" },
                        "reason": forbidden.unwrap_or_default(),
                        "chain": self.rules.chain(&[Subject::Tool(value)]),
                    }
                }))
            }
            "mcp" => {
                let name = if value.starts_with("mcp__") {
                    value.to_owned()
                } else {
                    format!("mcp__{}", value.replacen('/', "__", 1))
                };
                let forbidden = self.host_forbids(&name);
                Ok(json!({
                    "use": {
                        "decision": if forbidden.is_some() { "deny" } else { "ask" },
                        "reason": forbidden.unwrap_or("every call to an external server asks"),
                        "chain": self.rules.chain(&[Subject::Mcp(&name)]),
                    }
                }))
            }
            _ => Err(CoreError::InvalidArgs(
                "kind must be command, path, tool or mcp".into(),
            )),
        }
    }

    /// The final decision for a call of the core's own: "allow", "ask" or "deny",
    /// the reason, and an allow rule that lets the host skip asking, if one does.
    fn verdict(
        &self,
        name: &str,
        action: &Action<'_>,
        subjects: &[Subject<'_>],
    ) -> (&'static str, String, Option<Value>) {
        match self.judge(name, action, subjects) {
            (Decision::Allow, _, _) => ("allow", String::new(), None),
            (Decision::Deny(reason), configured, _) => (
                "deny",
                configured.unwrap_or_else(|| reason.to_owned()),
                None,
            ),
            (Decision::Ask(reason), configured, allowed_by) => (
                "ask",
                configured.unwrap_or_else(|| reason.to_owned()),
                allowed_by,
            ),
        }
    }

    /// Built-in rules first, then the configured layers, which can only make it stricter.
    /// Returns the decision, the configured rule's own reason when one decided, and an allow rule covering an ask.
    pub(super) fn judge(
        &self,
        _name: &str,
        action: &Action<'_>,
        subjects: &[Subject<'_>],
    ) -> (Decision, Option<String>, Option<Value>) {
        let built_in = self.decide(action);
        if matches!(built_in, Decision::Deny(_)) {
            return (built_in, None, None);
        }
        match self.rules.judge(subjects) {
            Outcome::Deny(reason) => (
                Decision::Deny("a configured rule or protected path refuses this"),
                Some(reason),
                None,
            ),
            Outcome::Ask(reason) => (
                Decision::Ask("a configured rule asks for this"),
                Some(reason),
                None,
            ),
            Outcome::Default { allowed_by } => match built_in {
                Decision::Ask(_) => (built_in, None, allowed_by),
                other => (other, None, None),
            },
        }
    }

    /// What the call is, as far as configured rules are concerned.
    pub(super) fn subjects<'a>(name: &'a str, call: &'a Call) -> Vec<Subject<'a>> {
        let mut subjects = vec![Subject::Tool(name)];
        match call.action() {
            Action::Read(path) | Action::List(path) => {
                subjects.push(Subject::Path { path, write: false })
            }
            Action::Write(path) => subjects.push(Subject::Path { path, write: true }),
            // shell_type's input is not a command: it may be an answer or a
            // password, so command rules do not match it.
            Action::Shell if !matches!(call, Call::Type { .. }) => {
                subjects.push(Subject::Command(call.target()))
            }
            Action::Shell | Action::Ask => {}
        }
        subjects
    }

    /// Whether the signed policy in force is past its expiry. While it is, the
    /// agent is degraded to read-only (FR-AC-13); a fresh bundle lifts it the
    /// moment one loads, because the check is derived, not latched.
    pub(super) fn policy_expired(&self) -> bool {
        self.policy.signed
            && self.policy.expires_at
                <= std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |elapsed| elapsed.as_millis() as u64)
    }

    /// Whether this installation is managed — it was given the organization's
    /// key — but no signed bundle is in force yet: never signed in, the cached
    /// copy gone, or none issued for this repository. Without the bound the
    /// core would quietly run the unrestricted built-in policy, which is a
    /// weaker posture than an expired bundle degrades to; the same read-only
    /// degradation applies instead, and lifts the moment a bundle loads,
    /// because the check is derived, not latched.
    pub(super) fn managed_without_bundle(&self) -> bool {
        self.policy_key.is_some() && !self.policy.signed
    }

    /// Why the person's role in this project rules a tool out, if it does.
    /// A reader may only have the agent read; someone outside the project, nothing.
    /// The same read-only bound holds while the policy in force has expired,
    /// and while a managed installation has no bundle in force at all.
    pub(super) fn role_forbids(&self, reading: bool) -> Option<&'static str> {
        match self.policy.project.as_ref().map(|project| project.role.as_str()) {
            Some("none") => Some("you are not a member of this project, so the agent may not work in it; ask a project maintainer or an administrator"),
            _ if !reading && self.managed_without_bundle() => Some("this installation is managed but no policy bundle is in force yet; sign in, and until one arrives the agent may read but may not change files, run commands or submit"),
            _ if !reading && self.policy_expired() => Some("the organization policy in force has expired; until a fresh one arrives the agent may read but may not change files, run commands or submit"),
            Some("reader") if !reading => Some("your role in this project is reader: the agent may read here but not change files, run commands or submit"),
            _ => None,
        }
    }

    /// Why a tool the host provides may not be used right now, if it may not.
    /// The same limits as the core's own tools: the person's role in the
    /// project, and the tools the current mode or step names.
    pub(super) fn host_forbids(&self, name: &str) -> Option<&'static str> {
        // Every tool of every external server answers to the one name a step can list.
        let kind = if name.starts_with("mcp__") {
            "mcp"
        } else if name.starts_with("browser_") || name == "visual_check" {
            // All of the browser's abilities answer to the one name a step can list;
            // a visual check only looks at pages through it.
            "browser"
        } else if name == "visual_baseline" {
            // Accepting a new baseline image writes it into the project, so it is an edit
            // (and the host puts every one to the person besides).
            "file_edit"
        } else if name == "remember" {
            // Remembering writes the project's instructions, so it is an edit.
            "file_edit"
        } else if name == "subagent" {
            // A named specialist delegates exactly the way an exploration does.
            "explore"
        } else if name == "delegate" || name == "subagent_merge" {
            // A writable subagent changes files (in its worktree, then in the workspace when merged).
            "file_edit"
        } else if name == "web_search" {
            // Searching the web goes wherever reading it goes.
            "web_fetch"
        } else {
            name
        };
        // The task list is the conversation's own notes, and a skill is written guidance; neither reaches anything.
        // Discarding a subagent's worktree only throws away work that never reached the workspace.
        let harmless = kind == "todo_write"
            || kind == "skill"
            || kind == "subagent_discard"
            || kind == "tool_search";
        if let Some(reason) = self.role_forbids(
            harmless
                || kind == "explore"
                || kind == "symbol_search"
                || kind == "repo_outline"
                || kind == "codebase_search"
                || kind == "kb_search",
        ) {
            return Some(reason);
        }
        // A deny rule from any layer can switch a host tool off; ask and allow rules do not apply to them.
        let mut subjects = vec![if name.starts_with("mcp__") {
            Subject::Mcp(name)
        } else {
            Subject::Tool(name)
        }];
        if kind != name {
            subjects.push(Subject::Tool(kind));
        }
        if matches!(self.rules.judge(&subjects), Outcome::Deny(_)) {
            return Some("a configured permission rule denies this tool");
        }
        match &self.allowed {
            Some(allowed) if !harmless && !allowed.iter().any(|tool| tool == kind) => {
                Some("this tool is not among those the current mode or step allows")
            }
            _ => None,
        }
    }

    /// What the built-in rules decide, plus the host's standing ask to confirm every file change.
    fn decide(&self, action: &Action<'_>) -> Decision {
        match decide(action) {
            Decision::Allow if self.ask_writes && matches!(action, Action::Write(_)) => {
                Decision::Ask("changing a file needs your confirmation")
            }
            other => other,
        }
    }

    /// Whether commands may be run at all right now: by the mode or step, and by the person's role.
    pub(super) fn commands_forbidden(&self) -> Option<&'static str> {
        if let Some(reason) = self.role_forbids(false) {
            return Some(reason);
        }
        match &self.allowed {
            Some(allowed)
                if !allowed.iter().any(|tool| {
                    matches!(tool.as_str(), "shell_run" | "shell_exec" | "shell_type")
                }) =>
            {
                Some("running commands is not among the tools the current mode or step allows")
            }
            _ => None,
        }
    }
}
