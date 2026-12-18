use serde_json::{json, Value};

use crate::bundle::Bundle;
use crate::error::CoreError;
use crate::tools::definitions;

use super::Server;

impl Server {
    /// Switches between acting freely, planning, and one step of a procedure.
    /// A step's tools come from the policy in force, never from the caller.
    pub(super) fn set_mode(&mut self, params: &Value) -> Result<Value, CoreError> {
        match params
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("agent")
        {
            "plan" => {
                // Planning looks: at the project, and at documentation. It changes nothing.
                self.allowed = Some(
                    crate::bundle::READING
                        .iter()
                        // Looking at documentation or at a page the app serves is still looking.
                        .chain(&[
                            "explore",
                            "web_fetch",
                            "browser",
                            "symbol_search",
                            "repo_outline",
                            "codebase_search",
                        ])
                        .map(|name| (*name).to_owned())
                        .collect(),
                );
                Ok(json!({ "restricted": true }))
            }
            "step" => {
                let id = params
                    .get("procedure")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let index = params.get("step").and_then(Value::as_u64).unwrap_or(0) as usize;
                let procedure = self.policy.procedure(id).ok_or_else(|| {
                    CoreError::NotFound(format!("no procedure \"{id}\" in the policy in force"))
                })?;
                let step = procedure
                    .steps
                    .get(index)
                    .ok_or_else(|| CoreError::NotFound("the procedure has no such step".into()))?;
                self.allowed = Some(step.tools.clone());
                Ok(json!({
                    "restricted": true,
                    "step": { "index": index, "total": procedure.steps.len(), "title": step.title, "prompt": step.prompt },
                    "procedure": procedure.title,
                }))
            }
            _ => {
                self.allowed = None;
                Ok(json!({ "restricted": false }))
            }
        }
    }

    /// Replaces the policy in force with a signed bundle, or keeps the current one and says why not.
    pub(super) fn load_policy(&mut self, params: &Value) -> Result<Value, CoreError> {
        let text = params
            .get("bundle")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let signature = params
            .get("signature")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_millis() as u64);
        let known: Vec<String> = definitions()
            .as_array()
            .map(|tools| {
                tools
                    .iter()
                    .filter_map(|tool| tool["name"].as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        // A step may also name the tools the host provides; whether they are offered is decided here too.
        let known: Vec<String> = known
            .into_iter()
            .chain(crate::bundle::HOST_TOOLS.map(str::to_owned))
            .collect();
        let checked: Result<(Bundle, bool), CoreError> = match &self.policy_key {
            None => Err(CoreError::Unavailable(
                "this installation has no policy key, so no bundle can be trusted".to_owned(),
            )),
            Some(key) => Bundle::verify(key, text, signature, now, &known)
                .map(|verified| match verified {
                    crate::bundle::Verified::Current(bundle) => (bundle, false),
                    crate::bundle::Verified::Expired(bundle) => (bundle, true),
                })
                .map_err(CoreError::PolicyRejected),
        }
        .and_then(|(bundle, expired)| {
            // A bundle says what one person may do in one repository; one issued for
            // somewhere else, or for nowhere in particular, says nothing about this one.
            if bundle.repository != self.repository {
                return Err(CoreError::PolicyRejected(format!(
                    "the bundle was issued for {}, and this workspace is {}",
                    bundle.repository.as_deref().unwrap_or("no repository"),
                    self.repository.as_deref().unwrap_or("not a repository")
                )));
            }
            // An older bundle replayed later must not undo a newer one.
            if bundle.version < self.policy.version {
                Err(CoreError::PolicyRejected(format!(
                    "version {} is older than version {} already in force",
                    bundle.version, self.policy.version
                )))
            } else {
                Ok((bundle, expired))
            }
        });
        match checked {
            Ok((bundle, expired)) => {
                // An authentic bundle past its expiry still loads, degraded to
                // read-only: the organization's rules stay in force while a
                // fresh bundle cannot be fetched, rather than lapsing to the
                // unrestricted built-in policy (FR-AC-13).
                self.audit.record(
                    "policy",
                    &format!("version {}", bundle.version),
                    if expired { "degraded" } else { "loaded" },
                    if expired {
                        "signature verified but expired; read-only until a fresh bundle arrives"
                    } else {
                        "signature verified"
                    },
                );
                self.policy = bundle;
                self.refresh_rules();
                // Whatever step was in force belonged to the old policy.
                self.allowed = None;
                self.refresh_network_proxies();
                let mut summary = self.policy.describe();
                if expired {
                    summary["degraded"] = json!(true);
                }
                Ok(summary)
            }
            Err(error) => {
                self.audit
                    .record("policy", "bundle", "rejected", &error.to_string());
                Err(error)
            }
        }
    }

    /// The tools on offer: all of them, or only the reading ones while planning.
    pub(super) fn offered(&self) -> Value {
        let mut tools = definitions();
        if self.remote.is_none() || self.deferred_submission {
            if let Some(list) = tools.as_array_mut() {
                list.retain(|tool| tool["name"] != "git_submit");
            }
        }
        // Tools the person's role rules out are not offered either.
        if let Some(list) = tools.as_array_mut() {
            list.retain(|tool| {
                self.role_forbids(
                    tool["name"]
                        .as_str()
                        .is_some_and(|name| crate::bundle::READING.contains(&name)),
                )
                .is_none()
            });
        }
        // A language server is a program: whoever may not have commands run may not have one started.
        if self.role_forbids(false).is_some() {
            if let Some(list) = tools.as_array_mut() {
                list.retain(|tool| !tool["name"].as_str().is_some_and(crate::lsp::is_tool));
            }
        }
        if let (Some(allowed), Some(list)) = (&self.allowed, tools.as_array_mut()) {
            list.retain(|tool| {
                // Following and stopping a background command go wherever running commands goes.
                let name = match tool["name"].as_str() {
                    Some("shell_output" | "shell_stop") => Some("shell_run"),
                    other => other,
                };
                allowed.iter().any(|allowed| Some(allowed.as_str()) == name)
            });
        }
        tools
    }
}
