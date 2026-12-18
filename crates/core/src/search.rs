//! Finding things in the project: lines that match a pattern, and files
//! whose path matches a glob. Both honour the project's ignore files, never
//! follow links out of the workspace, and pass over the same protected files
//! the reading tools refuse, so searching cannot be used to read what
//! reading cannot.

use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;

use ignore::overrides::OverrideBuilder;
use ignore::WalkBuilder;
use regex::RegexBuilder;

use crate::paths::Workspace;

const MAX_MATCHES: usize = 200;
const MAX_FILES: usize = 500;
const MAX_LINE: usize = 300;
/// Larger files are generated or data; searching them drowns the answer.
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;

fn relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .components()
        .map(|component| component.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

/// Every file under `base` that the project does not ignore, that `glob`
/// (if given) selects, and that is not protected; in path order. The glob is
/// anchored at the root `base` belongs to, so a linked directory's search
/// globs are relative to that directory (ADR 0091).
/// `cancel` is checked between walk entries and between files, so a stopped
/// search lets go promptly instead of finishing the whole tree first.
fn files(
    workspace: &Workspace,
    base: &Path,
    glob: Option<&str>,
    cancel: Option<&AtomicBool>,
) -> Result<Vec<std::path::PathBuf>, String> {
    let cancelled = || cancel.is_some_and(|flag| flag.load(Ordering::Relaxed));
    let anchor = workspace.owning(base);
    // Override globs are anchored at the canonical root `base` belongs to, so
    // the walk must see the same spelling (`\\?\…` on Windows) for prefixes to
    // strip; `resolve` output is canonical already, a caller's literal is not.
    let walked = base.canonicalize().unwrap_or_else(|_| base.to_path_buf());
    let mut walk = WalkBuilder::new(walked);
    // Hidden files are included: configuration lives there. `.git` itself is protected below.
    walk.hidden(false).follow_links(false).require_git(false);
    if let Some(glob) = glob {
        let mut overrides = OverrideBuilder::new(anchor);
        overrides
            .add(glob)
            .map_err(|error| format!("invalid glob: {error}"))?;
        walk.overrides(
            overrides
                .build()
                .map_err(|error| format!("invalid glob: {error}"))?,
        );
    }
    let mut found = Vec::new();
    for entry in walk.build().flatten() {
        if cancelled() {
            return Err(CANCELLED.to_owned());
        }
        if entry.file_type().is_some_and(|kind| kind.is_file()) {
            let path = entry.into_path();
            if !crate::rules::hidden(workspace.root(), &workspace.inside(&path)) {
                found.push(path);
            }
        }
    }
    found.sort();
    Ok(found)
}

/// Every workspace file `covered` selects, up to `limit`, for previewing a
/// protected path. Stays in the primary root: previews are about this project.
pub fn matching(root: &Path, covered: impl Fn(&str) -> bool, limit: usize) -> (Vec<String>, usize) {
    let mut walk = WalkBuilder::new(root);
    walk.hidden(false).follow_links(false).require_git(false);
    let mut found = Vec::new();
    let mut total = 0;
    for entry in walk.build().flatten() {
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        let path = relative(root, entry.path());
        if covered(&path) {
            total += 1;
            if found.len() < limit {
                found.push(path);
            }
        }
    }
    found.sort();
    (found, total)
}

/// Every file the reading tools could reach, relative and posix-style, in
/// path order: ignore files honoured, protected and hidden paths passed over.
/// The host's code index takes its file set from here, so indexing can never
/// reach what `file_search` cannot. `true` when more than `limit` were found.
pub fn readable(workspace: &Workspace, limit: usize) -> Result<(Vec<String>, bool), String> {
    let root = workspace.root();
    let found = files(workspace, root, None, None)?;
    let truncated = found.len() > limit;
    Ok((
        found
            .iter()
            .take(limit)
            .map(|path| relative(root, path))
            .collect(),
        truncated,
    ))
}

/// Lines matching `pattern` under `base`, as `path:line: text`, with
/// `context` lines either side. `base` may sit in a linked directory; names
/// are then the absolute paths the agent may send again (ADR 0091).
const CANCELLED: &str = "cancelled: the person stopped this search";

pub fn grep(
    workspace: &Workspace,
    base: &Path,
    pattern: &str,
    glob: Option<&str>,
    ignore_case: bool,
    context: usize,
    cancel: Option<&AtomicBool>,
) -> Result<String, String> {
    let cancelled = || cancel.is_some_and(|flag| flag.load(Ordering::Relaxed));
    let regex = RegexBuilder::new(pattern)
        .case_insensitive(ignore_case)
        .size_limit(1 << 20)
        .build()
        .map_err(|error| format!("invalid pattern: {error}"))?;
    let clip = |line: &str| -> String {
        if line.len() > MAX_LINE {
            let cut = (0..=MAX_LINE)
                .rev()
                .find(|at| line.is_char_boundary(*at))
                .unwrap_or(0);
            format!("{}…", &line[..cut])
        } else {
            line.to_owned()
        }
    };
    let mut output = String::new();
    let (mut matches, mut matched_files, mut truncated) = (0usize, 0usize, false);
    'files: for path in files(workspace, base, glob, cancel)? {
        if cancelled() {
            return Err(CANCELLED.to_owned());
        }
        if std::fs::metadata(&path).map_or(true, |metadata| metadata.len() > MAX_FILE_BYTES) {
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        // Not text: nothing in it is a line anyone asked about.
        if bytes.iter().take(8192).any(|byte| *byte == 0) {
            continue;
        }
        // GBK and other non-UTF-8 text is searched too, as the text it decodes to.
        let Some((text, _)) = crate::text::decode(&bytes) else {
            continue;
        };
        let lines: Vec<&str> = text.lines().collect();
        let name = workspace.relative(&path);
        let mut printed_to = 0usize;
        let mut any = false;
        for (index, line) in lines.iter().enumerate() {
            if !regex.is_match(line) {
                continue;
            }
            if matches == MAX_MATCHES {
                truncated = true;
                break 'files;
            }
            matches += 1;
            any = true;
            let from = index.saturating_sub(context).max(printed_to);
            let to = (index + context + 1).min(lines.len());
            if context > 0 && from > printed_to && printed_to > 0 {
                output.push_str("--\n");
            }
            for (at, shown) in lines.iter().enumerate().take(to).skip(from) {
                // A match is marked with ":", surrounding context with "-".
                let mark = if regex.is_match(shown) { ':' } else { '-' };
                output.push_str(&format!("{name}{mark}{}{mark} {}\n", at + 1, clip(shown)));
            }
            printed_to = to;
        }
        if any {
            matched_files += 1;
        }
    }
    if matches == 0 {
        return Ok("No matches.".to_owned());
    }
    output.push_str(&format!("\n{matches} match(es) in {matched_files} file(s)"));
    if truncated {
        output.push_str(&format!(
            "; stopped at {MAX_MATCHES}. Narrow the pattern, the path or the glob to see the rest"
        ));
    }
    Ok(output)
}

/// Paths under `base` that `glob` selects.
pub fn find(
    workspace: &Workspace,
    base: &Path,
    glob: &str,
    cancel: Option<&AtomicBool>,
) -> Result<String, String> {
    let found = files(workspace, base, Some(glob), cancel)?;
    if found.is_empty() {
        return Ok("No files match.".to_owned());
    }
    let mut output: Vec<String> = found
        .iter()
        .take(MAX_FILES)
        .map(|path| workspace.relative(path))
        .collect();
    if found.len() > MAX_FILES {
        output.push(format!(
            "… {} more; narrow the glob or the path",
            found.len() - MAX_FILES
        ));
    }
    Ok(output.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    fn project() -> TempDir {
        let dir = TempDir::new("search");
        let write = |path: &str, content: &str| {
            let full = dir.path().join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, content).unwrap();
        };
        write(
            "src/main.rs",
            "fn main() {\n    let total = add(1, 2);\n    println!(\"{total}\");\n}\n",
        );
        write(
            "src/math.rs",
            "pub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n\npub fn Add_all() {}\n",
        );
        write("docs/notes.md", "We add numbers.\n");
        write(".gitignore", "build/\n");
        write("build/out.rs", "fn add() {}\n");
        write(".env", "SECRET=add-me\n");
        write(".git/config", "add = here\n");
        write("blob.bin", "add\0binary");
        dir
    }

    fn workspace(dir: &TempDir) -> Workspace {
        Workspace::open(dir.path()).unwrap()
    }

    #[test]
    fn finds_matching_lines_with_their_place_skipping_ignored_protected_and_binary_files() {
        let dir = project();
        let ws = workspace(&dir);
        let found = grep(&ws, dir.path(), r"\badd\(", None, false, 0, None).unwrap();
        assert!(
            found.contains("src/main.rs:2:     let total = add(1, 2);"),
            "{found}"
        );
        assert!(
            found.contains("src/math.rs:1: pub fn add(a: i32, b: i32) -> i32 {"),
            "{found}"
        );
        assert!(found.ends_with("2 match(es) in 2 file(s)"), "{found}");
        // Not the ignored build output, the credentials, the repository's internals, or the binary.
        for hidden in ["build/", ".env", ".git/", "blob.bin"] {
            assert!(!found.contains(hidden), "{hidden} in {found}");
        }
        let anything = grep(&ws, dir.path(), "add", None, false, 0, None).unwrap();
        assert!(
            !anything.contains("SECRET") && !anything.contains(".git/config"),
            "{anything}"
        );
    }

    #[test]
    fn lists_the_readable_files_for_the_code_index() {
        let dir = project();
        let ws = workspace(&dir);
        let (files, truncated) = readable(&ws, 100).unwrap();
        assert!(!truncated);
        assert!(files.contains(&"src/main.rs".to_owned()), "{files:?}");
        assert!(files.contains(&"docs/notes.md".to_owned()), "{files:?}");
        for hidden in ["build/out.rs", ".env", ".git/config"] {
            assert!(!files.contains(&hidden.to_owned()), "{hidden} in {files:?}");
        }
        let (some, truncated) = readable(&ws, 1).unwrap();
        assert_eq!(some.len(), 1);
        assert!(truncated);
    }

    #[test]
    fn narrows_by_directory_glob_and_case_and_shows_context() {
        let dir = project();
        let ws = workspace(&dir);
        let docs = grep(&ws, &dir.path().join("docs"), "add", None, false, 0, None).unwrap();
        assert!(
            docs.starts_with("docs/notes.md:1: We add numbers."),
            "{docs}"
        );
        let rust = grep(&ws, dir.path(), "add", Some("*.md"), false, 0, None).unwrap();
        assert!(
            rust.contains("docs/notes.md") && !rust.contains(".rs"),
            "{rust}"
        );

        assert_eq!(
            grep(&ws, dir.path(), "add_all", None, false, 0, None).unwrap(),
            "No matches."
        );
        assert!(grep(&ws, dir.path(), "add_all", None, true, 0, None)
            .unwrap()
            .contains("src/math.rs:5:"));

        let around = grep(&ws, dir.path(), "a \\+ b", None, false, 1, None).unwrap();
        assert!(
            around.contains("src/math.rs-1- pub fn add")
                && around.contains("src/math.rs:2:     a + b")
                && around.contains("src/math.rs-3- }"),
            "{around}"
        );
        assert!(grep(&ws, dir.path(), "(unclosed", None, false, 0, None)
            .unwrap_err()
            .contains("invalid pattern"));
    }

    #[test]
    fn stops_at_a_limit_and_says_so() {
        let dir = TempDir::new("search-many");
        std::fs::write(
            dir.path().join("many.txt"),
            "hit\n".repeat(MAX_MATCHES + 50),
        )
        .unwrap();
        let ws = workspace(&dir);
        let found = grep(&ws, dir.path(), "hit", None, false, 0, None).unwrap();
        assert!(
            found.contains(&format!("stopped at {MAX_MATCHES}")),
            "{}",
            &found[found.len() - 120..]
        );
    }

    #[test]
    fn finds_files_by_glob() {
        let dir = project();
        let ws = workspace(&dir);
        assert_eq!(
            find(&ws, dir.path(), "*.rs", None).unwrap(),
            "src/main.rs\nsrc/math.rs"
        );
        assert_eq!(
            find(&ws, dir.path(), "docs/**", None).unwrap(),
            "docs/notes.md"
        );
        assert_eq!(
            find(&ws, dir.path(), "*.env*", None).unwrap(),
            "No files match."
        );
        assert_eq!(
            find(&ws, dir.path(), "*.py", None).unwrap(),
            "No files match."
        );
    }
}
