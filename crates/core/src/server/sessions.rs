use serde_json::{json, Value};

use crate::error::CoreError;
use crate::store::{Lineage, Store, WriteOptions};

use super::Server;

impl Server {
    /// Everything to do with stored conversations.
    pub(super) fn sessions(&mut self, method: &str, params: &Value) -> Result<Value, CoreError> {
        if method == "sessions.unlock" {
            let key = params
                .get("key")
                .and_then(Value::as_str)
                .and_then(crate::bundle::unhex::<32>)
                .ok_or_else(|| {
                    CoreError::InvalidArgs("the key must be 64 hexadecimal characters".into())
                })?;
            let dir = self.sessions_dir.clone().ok_or_else(|| {
                CoreError::Unavailable(
                    "this core was started without a place to keep conversations".into(),
                )
            })?;
            self.store = Some(
                Store::open(&dir, &key, &self.workspace.root().to_string_lossy())
                    .map_err(CoreError::Storage)?,
            );
            return Ok(json!({}));
        }
        let store = self.store.as_ref().ok_or_else(|| {
            CoreError::Locked("conversations are locked: no key has been provided".into())
        })?;
        let id = params.get("id").and_then(Value::as_str).unwrap_or_default();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_millis() as u64);
        match method {
            "sessions.list" => Ok(json!({ "sessions": store.list() })),
            "sessions.read" => store
                .read(
                    id,
                    params
                        .get("before")
                        .and_then(Value::as_u64)
                        .map(|before| before as usize),
                    params
                        .get("limit")
                        .and_then(Value::as_u64)
                        .unwrap_or(200)
                        .clamp(1, 1000) as usize,
                )
                .map_err(CoreError::Storage),
            "sessions.tail" => store
                .tail(
                    id,
                    params.get("from").and_then(Value::as_u64).unwrap_or(0),
                    params
                        .get("limit")
                        .and_then(Value::as_u64)
                        .unwrap_or(200)
                        .clamp(1, 500) as usize,
                )
                .map_err(CoreError::Storage),
            "sessions.append" => {
                let messages = params
                    .get("messages")
                    .and_then(Value::as_array)
                    .ok_or_else(|| CoreError::InvalidArgs("messages must be an array".into()))?;
                let title: String = params
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .chars()
                    .take(200)
                    .collect();
                let lineage = match (params.get("parent"), params.get("fork")) {
                    (None, None) => None,
                    (Some(parent), Some(fork)) => {
                        let parent = parent.as_str().ok_or_else(|| {
                            CoreError::InvalidArgs("parent must be a conversation id".into())
                        })?;
                        let fork = fork
                            .as_u64()
                            .and_then(|fork| usize::try_from(fork).ok())
                            .ok_or_else(|| {
                                CoreError::InvalidArgs("fork must be a message index".into())
                            })?;
                        Some(Lineage {
                            parent: parent.to_owned(),
                            fork,
                        })
                    }
                    _ => {
                        return Err(CoreError::InvalidArgs(
                            "parent and fork must be given together".into(),
                        ));
                    }
                };
                let offset = |value: &Value| {
                    value
                        .as_u64()
                        .and_then(|n| usize::try_from(n).ok())
                        .ok_or_else(|| CoreError::InvalidArgs("expected a message index".into()))
                };
                let from = offset(&params["from"])?;
                let truncate_from = params.get("truncateFrom").map(offset).transpose()?;
                let expected_revision = params
                    .get("expectedRevision")
                    .map(|value| {
                        value
                            .as_u64()
                            .ok_or_else(|| CoreError::InvalidArgs("invalid revision".into()))
                    })
                    .transpose()?;
                let write_id = params
                    .get("writeId")
                    .map(|value| {
                        value
                            .as_str()
                            .ok_or_else(|| CoreError::InvalidArgs("invalid write id".into()))
                    })
                    .transpose()?;
                if truncate_from.is_some() && (write_id.is_none() || expected_revision.is_none()) {
                    return Err(CoreError::InvalidArgs(
                        "withdrawal requires a write id and revision".into(),
                    ));
                }
                let checkpoint = params
                    .get("checkpoint")
                    .filter(|checkpoint| !checkpoint.is_null());
                let written = store
                    .write(
                        id,
                        &title,
                        from,
                        messages,
                        checkpoint,
                        now,
                        WriteOptions {
                            lineage,
                            write_id,
                            truncate_from,
                            expected_revision,
                        },
                    )
                    .map_err(CoreError::Storage)?;
                let receipt = json!({ "count": written.count, "revision": written.revision });
                if !written.applied {
                    return Ok(receipt);
                }
                // Each message the person wrote is a new turn's edge; outside
                // content keeps degrading high-risk calls for a bounded window
                // of them (FR-SE-03). Machine-written user messages — a cut-off
                // continuation, the verifier's feedback, a stop hook's follow-up —
                // are not the person coming back, so they never spend the window.
                let user_turns = messages
                    .iter()
                    .filter(|message| {
                        message.get("role").and_then(Value::as_str) == Some("user")
                            && message.get("continuation").and_then(Value::as_bool) != Some(true)
                    })
                    .count() as u64;
                self.turn += user_turns;
                if let Some((left, source)) = self.untrusted.take() {
                    let left = left.saturating_sub(user_turns);
                    if left > 0 {
                        self.untrusted = Some((left, source));
                    }
                }
                Ok(receipt)
            }
            "sessions.remove" => store
                .remove(id)
                .map(|()| json!({}))
                .map_err(CoreError::Storage),
            _ => Err(CoreError::UnknownMethod(method.to_owned())),
        }
    }
}
