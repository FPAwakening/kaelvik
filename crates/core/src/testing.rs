use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

static NEXT: AtomicU32 = AtomicU32::new(0);

/// A unique scratch directory that is removed when dropped.
pub struct TempDir(PathBuf);

impl TempDir {
    pub fn new(label: &str) -> Self {
        let unique = format!(
            "kaelvik-{label}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let path = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Source files must stay text: a raw control byte (a literal NUL above all)
/// makes git treat the file as binary, and its diffs stop being reviewable.
/// Write such characters as escapes (`\0`) instead.
#[test]
fn source_files_hold_no_raw_nul_bytes() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut offenders = Vec::new();
    for entry in std::fs::read_dir(&src).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|extension| extension == "rs")
            && std::fs::read(&path).unwrap().contains(&0)
        {
            offenders.push(path.display().to_string());
        }
    }
    assert!(offenders.is_empty(), "raw NUL bytes in {offenders:?}");
}
