//! Evidence for every file change: what the file was before, a line diff,
//! and enough to put it back. Snapshots live outside the workspace, so the
//! agent can neither read nor alter them.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::edit;

const CONTEXT: usize = 3;
const MAX_DIFF_LINES: usize = 400;
/// Above this many line pairs an exact diff is not worth its memory; the change is shown as a replacement.
const MAX_CELLS: usize = 4_000_000;

pub struct Diff {
    pub added: usize,
    pub removed: usize,
    pub text: String,
}

/// Line diff in unified style: one hunk spanning the changed region with a little context.
pub fn diff(before: &str, after: &str) -> Diff {
    let a: Vec<&str> = before.lines().collect();
    let b: Vec<&str> = after.lines().collect();
    let prefix = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let suffix = a[prefix..]
        .iter()
        .rev()
        .zip(b[prefix..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let (old, new) = (&a[prefix..a.len() - suffix], &b[prefix..b.len() - suffix]);

    let mut lines: Vec<(char, &str)> = Vec::new();
    let lead = prefix.min(CONTEXT);
    lines.extend(a[prefix - lead..prefix].iter().map(|line| (' ', *line)));
    lines.extend(changes(old, new));
    let trail = suffix.min(CONTEXT);
    lines.extend(
        a[a.len() - suffix..a.len() - suffix + trail]
            .iter()
            .map(|line| (' ', *line)),
    );

    let added = lines.iter().filter(|(kind, _)| *kind == '+').count();
    let removed = lines.iter().filter(|(kind, _)| *kind == '-').count();
    let mut text = format!(
        "@@ -{},{} +{},{} @@\n",
        prefix - lead + 1,
        lead + old.len() + trail,
        prefix - lead + 1,
        lead + new.len() + trail
    );
    for (kind, line) in lines.iter().take(MAX_DIFF_LINES) {
        text.push(*kind);
        text.push_str(line);
        text.push('\n');
    }
    if lines.len() > MAX_DIFF_LINES {
        text.push_str(&format!(
            "… {} more lines not shown\n",
            lines.len() - MAX_DIFF_LINES
        ));
    }
    Diff {
        added,
        removed,
        text,
    }
}

fn changes<'a>(old: &[&'a str], new: &[&'a str]) -> Vec<(char, &'a str)> {
    let (n, m) = (old.len(), new.len());
    if n.saturating_mul(m) > MAX_CELLS {
        return old
            .iter()
            .map(|line| ('-', *line))
            .chain(new.iter().map(|line| ('+', *line)))
            .collect();
    }
    // Longest common subsequence, filled from the end so the walk below runs forwards.
    let width = m + 1;
    let mut table = vec![0u32; (n + 1) * width];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            table[i * width + j] = if old[i] == new[j] {
                table[(i + 1) * width + j + 1] + 1
            } else {
                table[(i + 1) * width + j].max(table[i * width + j + 1])
            };
        }
    }
    let mut result = Vec::with_capacity(n + m);
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if old[i] == new[j] {
            result.push((' ', old[i]));
            i += 1;
            j += 1;
        } else if table[(i + 1) * width + j] >= table[i * width + j + 1] {
            result.push(('-', old[i]));
            i += 1;
        } else {
            result.push(('+', new[j]));
            j += 1;
        }
    }
    result.extend(old[i..].iter().map(|line| ('-', *line)));
    result.extend(new[j..].iter().map(|line| ('+', *line)));
    result
}

pub struct Snapshot {
    pub relative: String,
    /// `None` when the change created the file.
    pub before: Option<String>,
    /// Tag of the content the change left behind; a rollback applies only while the file still has it.
    pub after_tag: String,
}

/// Stores what each change replaced. Disabled when no directory was given.
pub struct Snapshots {
    dir: Option<PathBuf>,
}

impl Snapshots {
    pub fn new(dir: Option<PathBuf>) -> Self {
        Self { dir }
    }

    /// Records a change and returns the evidence to attach to the tool result.
    pub fn record(
        &self,
        id: &str,
        relative: &str,
        before: Option<&str>,
        after: &str,
    ) -> Option<Value> {
        let dir = self.dir.as_ref()?;
        let change = diff(before.unwrap_or(""), after);
        let stored = json!({ "path": relative, "before": before, "afterTag": edit::tag(after) });
        std::fs::create_dir_all(dir).ok()?;
        std::fs::write(file(dir, id)?, stored.to_string()).ok()?;
        Some(json!({
            "snapshot": id,
            "path": relative,
            "created": before.is_none(),
            "added": change.added,
            "removed": change.removed,
            "diff": change.text,
        }))
    }

    pub fn load(&self, id: &str) -> Option<Snapshot> {
        let stored: Value =
            serde_json::from_str(&std::fs::read_to_string(file(self.dir.as_ref()?, id)?).ok()?)
                .ok()?;
        Some(Snapshot {
            relative: stored.get("path")?.as_str()?.to_owned(),
            before: stored.get("before")?.as_str().map(str::to_owned),
            after_tag: stored.get("afterTag")?.as_str()?.to_owned(),
        })
    }

    /// Keeps what the user approved, word for word, as a file that is written once and never replaced.
    pub fn store_approval(&self, id: &str, title: &str, text: &str) -> bool {
        let Some(dir) = self.dir.as_ref() else {
            return false;
        };
        if !id.bytes().all(|byte| byte.is_ascii_hexdigit()) || std::fs::create_dir_all(dir).is_err()
        {
            return false;
        }
        let path = dir.join(format!("approval-{id}.md"));
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .and_then(|mut file| {
                std::io::Write::write_all(&mut file, format!("# {title}\n\n{text}\n").as_bytes())
            })
            .is_ok()
    }

    pub fn remove(&self, id: &str) {
        if let Some(path) = self.dir.as_ref().and_then(|dir| file(dir, id)) {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// An id is only ever hexadecimal, so it can never name a path outside the directory.
fn file(dir: &Path, id: &str) -> Option<PathBuf> {
    let valid = !id.is_empty() && id.len() <= 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit());
    valid.then(|| dir.join(format!("{id}.json")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shows_only_the_changed_region_with_context() {
        let before = "a\nb\nc\nd\ne\nf\ng\nh\n";
        let after = "a\nb\nc\nd\nE\nf\ng\nh\n";
        let change = diff(before, after);
        assert_eq!((change.added, change.removed), (1, 1));
        assert_eq!(
            change.text,
            "@@ -2,7 +2,7 @@\n b\n c\n d\n-e\n+E\n f\n g\n h\n"
        );
    }

    #[test]
    fn keeps_unchanged_lines_between_two_changes() {
        let change = diff("1\n2\n3\n4\n5\n", "one\n2\n3\n4\nfive\n");
        assert_eq!(
            change.text,
            "@@ -1,5 +1,5 @@\n-1\n+one\n 2\n 3\n 4\n-5\n+five\n"
        );
    }

    #[test]
    fn a_new_file_is_all_additions_and_an_emptied_one_all_removals() {
        let created = diff("", "x\ny\n");
        assert_eq!((created.added, created.removed), (2, 0));
        let emptied = diff("x\ny\n", "");
        assert_eq!((emptied.added, emptied.removed), (0, 2));
    }

    #[test]
    fn rejects_ids_that_are_not_plain_hex() {
        let dir = Path::new("snapshots");
        assert!(file(dir, "0af3").is_some());
        assert!(file(dir, "../escape").is_none());
        assert!(file(dir, "").is_none());
    }
}
