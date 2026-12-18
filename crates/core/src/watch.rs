//! Notices which files a command changed, by comparing what the workspace
//! held before and after it ran. Commands are opaque, so this is the only
//! view the core has of what one did to the project.
//!
//! It compares sizes and modification times, which catches ordinary edits
//! but not a change that deliberately restores both.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// Beyond this many files the scan stops and reports itself incomplete,
/// rather than making every command slow.
const MAX_FILES: usize = 50_000;

/// Directories that hold dependencies, build output or repository internals:
/// large, rewritten by ordinary builds, and not what "the command changed a
/// file" is meant to report.
const SKIPPED: [&str; 12] = [
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    ".next",
    ".turbo",
    ".cache",
    ".venv",
    "venv",
    "__pycache__",
];

pub struct Snapshot {
    files: BTreeMap<String, (u64, Option<SystemTime>)>,
    /// False when the workspace was too large to look at completely.
    pub complete: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Change {
    /// Relative to the workspace, with forward slashes.
    pub path: String,
    /// "added", "modified" or "deleted".
    pub kind: &'static str,
}

/// Records the size and modification time of every file under `root` and
/// every linked root: linked files are keyed by absolute path so their
/// changes are told apart from the workspace's own.
pub fn scan_with(root: &Path, extra: &[PathBuf]) -> Snapshot {
    let mut snapshot = Snapshot {
        files: BTreeMap::new(),
        complete: true,
    };
    scan_into(root, "", &mut snapshot);
    for dir in extra {
        if !snapshot.complete {
            break;
        }
        let key = crate::paths::without_verbatim(dir)
            .to_string_lossy()
            .replace('\\', "/");
        scan_into(dir, &key, &mut snapshot);
    }
    snapshot
}

fn scan_into(root: &Path, prefix: &str, snapshot: &mut Snapshot) {
    let mut pending = vec![(root.to_path_buf(), prefix.to_owned())];
    while let Some((dir, prefix)) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            // Not followed: a link is recorded as itself, so a link out of the workspace is never walked.
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            let path = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            if metadata.is_dir() {
                if !SKIPPED.contains(&name.as_str()) {
                    pending.push((entry.path(), path));
                }
                continue;
            }
            if snapshot.files.len() >= MAX_FILES {
                snapshot.complete = false;
                return;
            }
            snapshot
                .files
                .insert(path, (metadata.len(), metadata.modified().ok()));
        }
    }
}

/// What differs between two snapshots, in path order.
pub fn diff(before: &Snapshot, after: &Snapshot) -> Vec<Change> {
    let mut changes = Vec::new();
    for (path, state) in &after.files {
        match before.files.get(path) {
            None => changes.push(Change {
                path: path.clone(),
                kind: "added",
            }),
            Some(old) if old != state => changes.push(Change {
                path: path.clone(),
                kind: "modified",
            }),
            Some(_) => {}
        }
    }
    for path in before.files.keys() {
        if !after.files.contains_key(path) {
            changes.push(Change {
                path: path.clone(),
                kind: "deleted",
            });
        }
    }
    changes.sort_by(|a, b| a.path.cmp(&b.path));
    changes
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    fn scan(root: &std::path::Path) -> Snapshot {
        scan_with(root, &[])
    }

    fn change(path: &str, kind: &'static str) -> Change {
        Change {
            path: path.to_owned(),
            kind,
        }
    }

    #[test]
    fn a_linked_root_is_watched_by_absolute_path() {
        let dir = TempDir::new("watch-linked-main");
        let linked = TempDir::new("watch-linked-extra");
        std::fs::write(dir.path().join("own.txt"), "x").unwrap();
        std::fs::write(linked.path().join("far.txt"), "y").unwrap();
        let before = scan_with(dir.path(), &[linked.path().to_path_buf()]);

        std::fs::write(dir.path().join("own.txt"), "xx").unwrap();
        std::fs::write(linked.path().join("far.txt"), "yy").unwrap();
        std::fs::write(linked.path().join("new.txt"), "n").unwrap();
        let changes = diff(
            &before,
            &scan_with(dir.path(), &[linked.path().to_path_buf()]),
        );

        assert_eq!(changes.len(), 3, "{changes:?}");
        assert_eq!(
            changes
                .iter()
                .find(|change| change.path == "own.txt")
                .unwrap(),
            &change("own.txt", "modified")
        );
        let far = changes
            .iter()
            .find(|change| change.path.ends_with("/far.txt"))
            .unwrap();
        assert_eq!(far.kind, "modified");
        assert!(far.path.contains("watch-linked-extra"), "{far:?}");
        assert!(changes
            .iter()
            .any(|change| change.path.ends_with("/new.txt")));
    }

    #[test]
    fn reports_added_modified_and_deleted_files() {
        let dir = TempDir::new("watch");
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/keep.txt"), "same").unwrap();
        std::fs::write(dir.path().join("src/edit.txt"), "old").unwrap();
        std::fs::write(dir.path().join("gone.txt"), "x").unwrap();
        let before = scan(dir.path());

        std::fs::write(dir.path().join("src/edit.txt"), "longer than before").unwrap();
        std::fs::write(dir.path().join("new.txt"), "x").unwrap();
        std::fs::remove_file(dir.path().join("gone.txt")).unwrap();
        let after = scan(dir.path());

        assert!(before.complete && after.complete);
        assert_eq!(
            diff(&before, &after),
            [
                change("gone.txt", "deleted"),
                change("new.txt", "added"),
                change("src/edit.txt", "modified"),
            ]
        );
        assert!(diff(&after, &after).is_empty());
    }

    #[test]
    fn ignores_dependency_and_build_directories() {
        let dir = TempDir::new("watch-skip");
        let before = scan(dir.path());
        for skipped in ["node_modules/pkg", "target/debug", ".git"] {
            std::fs::create_dir_all(dir.path().join(skipped)).unwrap();
            std::fs::write(dir.path().join(skipped).join("file"), "x").unwrap();
        }
        assert!(diff(&before, &scan(dir.path())).is_empty());
    }
}
