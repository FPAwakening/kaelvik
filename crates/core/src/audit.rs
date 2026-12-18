use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;

/// Append-only record of every authorization decision, one JSON object per line.
pub struct Audit {
    file: Option<File>,
    #[cfg(any(unix, windows))]
    lock: Option<crate::filelock::Lock>,
    /// The project the decisions concern: the workspace directory's name.
    project: String,
    /// Who is using the desktop, as the desktop reports it; empty when nobody is signed in.
    actor: String,
    /// The subagent this core works for, as the host names it; empty for the conversation's own agent.
    agent: String,
    /// The directory the log lives in: locks for files elsewhere (workspace
    /// writes, which must keep their own directory clean) are kept under it.
    dir: Option<std::path::PathBuf>,
}

impl Audit {
    pub fn disabled() -> Self {
        Self {
            file: None,
            #[cfg(any(unix, windows))]
            lock: None,
            project: String::new(),
            actor: String::new(),
            agent: String::new(),
            dir: None,
        }
    }

    pub fn to_file(path: &Path) -> std::io::Result<Self> {
        let file = OpenOptions::new().create(true).append(true).open(path)?;
        #[cfg(any(unix, windows))]
        let lock = crate::filelock::Lock::for_file(path);
        Ok(Self {
            file: Some(file),
            #[cfg(any(unix, windows))]
            lock,
            project: String::new(),
            actor: String::new(),
            agent: String::new(),
            dir: path.parent().map(std::path::Path::to_path_buf),
        })
    }

    /// The directory the log lives in, if this audit writes one.
    pub fn dir(&self) -> Option<&std::path::Path> {
        self.dir.as_deref()
    }

    pub fn for_project(mut self, project: &str) -> Self {
        project.clone_into(&mut self.project);
        self
    }

    pub fn set_actor(&mut self, actor: &str) {
        actor.clone_into(&mut self.actor);
    }

    /// Names the subagent every later record is made for. Kept apart from the
    /// actor, which the host resets whenever someone signs in or out.
    pub fn set_agent(&mut self, agent: &str) {
        self.agent = agent.chars().take(64).collect();
    }

    pub fn record(&mut self, tool: &str, target: &str, decision: &str, detail: &str) {
        let Some(file) = self.file.as_mut() else {
            return;
        };
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_millis() as u64);
        let mut entry = json!({ "ts": millis, "tool": tool, "target": target, "decision": decision, "detail": detail, "project": self.project, "actor": self.actor });
        // Only on a subagent's records, so the conversation's own stay as they were.
        if !self.agent.is_empty() {
            entry["agent"] = json!(self.agent);
        }
        // Format before writing: the writer never emits half of one record,
        // takes a breath, then emits the rest beside another core's line.
        let line = format!("{entry}\n");
        // Cores in parallel conversations and subagents share this file. The
        // lock is held only for this one line; if the platform cannot supply
        // it, the complete-line write above is still the best local record.
        #[cfg(any(unix, windows))]
        let _guard = self.lock.as_ref().and_then(|lock| lock.acquire());
        // A failed audit write must not be silent, but it also must not take
        // the session down; stderr reaches the host's log.
        if let Err(error) = file.write_all(line.as_bytes()) {
            eprintln!("audit write failed: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parallel_audit_writers_append_whole_json_lines() {
        let dir = crate::testing::TempDir::new("audit");
        let path = dir.path().join("audit.jsonl");
        let writers = (0..4)
            .map(|writer| {
                let path = path.clone();
                std::thread::spawn(move || {
                    let mut audit = Audit::to_file(&path).unwrap();
                    for index in 0..60 {
                        audit.record(
                            "tool",
                            &format!("target-{writer}-{index}"),
                            "allowed",
                            &"x".repeat(400),
                        );
                    }
                })
            })
            .collect::<Vec<_>>();
        for writer in writers {
            writer.join().unwrap();
        }

        let text = std::fs::read_to_string(path).unwrap();
        let lines = text.lines().collect::<Vec<_>>();
        assert_eq!(lines.len(), 240);
        for line in lines {
            let entry: serde_json::Value = serde_json::from_str(line).unwrap();
            assert!(
                entry["target"]
                    .as_str()
                    .is_some_and(|target| target.starts_with("target-")),
                "{line}"
            );
            assert_eq!(entry["detail"].as_str().unwrap().len(), 400);
        }
    }
}
