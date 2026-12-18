use serde_json::{json, Value};

use crate::error::CoreError;
use crate::policy::{Action, Decision};
use crate::rules::Subject;

use super::Server;

impl Server {
    /// Puts a file back as it was before one recorded change, but only while
    /// the file still holds exactly what that change left, so later work is
    /// never overwritten.
    pub(super) fn rollback(&mut self, params: &Value) -> Result<Value, CoreError> {
        let id = params
            .get("snapshot")
            .and_then(Value::as_str)
            .ok_or_else(|| CoreError::InvalidArgs("missing snapshot".into()))?;
        let status = |status: &str| Ok(json!({ "status": status }));
        let Some(snapshot) = self.snapshots.load(id) else {
            return status("unknown");
        };
        let path = self
            .workspace
            .resolve(&snapshot.relative)
            .map_err(|error| CoreError::InvalidArgs(error.to_string()))?;
        let relative = snapshot.relative.clone();
        if !matches!(
            self.judge(
                "file_write",
                &Action::Write(&relative),
                &[Subject::Path {
                    path: &relative,
                    write: true
                }]
            )
            .0,
            Decision::Allow | Decision::Ask(_)
        ) {
            return status("denied");
        }
        // Serialize the check-and-write against the cores of parallel
        // conversations: the tag a rollback was approved on cannot go stale
        // between the check and the write itself.
        let lock = self
            .locks_dir
            .as_deref()
            .and_then(|dir| crate::filelock::Lock::for_file_in(&path, dir));
        let _guard = lock.as_ref().and_then(|lock| lock.acquire());
        let current = crate::text::read_text(&path).unwrap_or_default();
        if crate::edit::tag(&current) != snapshot.after_tag {
            self.audit.record(
                "review.rollback",
                &snapshot.relative,
                "conflict",
                "file changed since",
            );
            return status("conflict");
        }
        match &snapshot.before {
            // Put back in the encoding the file is in now, which the change kept.
            Some(content) => {
                crate::text::write_confined(
                    &self.workspace,
                    &path,
                    content,
                    crate::text::encoding_of(&path),
                )
                .map_err(CoreError::Io)?;
            }
            None => {
                crate::securefs::remove_confined(&self.workspace, &path).map_err(CoreError::Io)?
            }
        }
        self.snapshots.remove(id);
        self.failed_edits.remove(&snapshot.relative);
        self.audit
            .record("review.rollback", &snapshot.relative, "rolled_back", "ok");
        status("rolled_back")
    }
}
