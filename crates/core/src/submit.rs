//! Submitting the agent's work for review: the current branch is pushed
//! under its own name and a pull request is opened for it. Nothing here can
//! push to a protected branch, and the credential used is supplied for one
//! push by the host, never stored and never shown to the agent.

/// Branches that only change through a reviewed pull request.
const PROTECTED: [&str; 4] = ["main", "master", "release/*", "HEAD"];

/// Where pushes go and how repositories are named there.
#[derive(Clone)]
pub struct Remote {
    /// The host repositories live on, e.g. `github.com`.
    pub host: String,
    /// What a repository's address starts with, e.g. `https://github.com/`.
    pub base_url: String,
}

/// What is about to be, or has been, submitted.
#[derive(Clone)]
pub struct Submission {
    /// `owner/name`.
    pub repo: String,
    pub branch: String,
    /// The branch to merge into; empty for the repository's default branch.
    pub base: String,
    pub title: String,
    pub body: String,
    /// The commit that was checked and that the person is approving; that exact commit is what gets pushed.
    pub commit: String,
    /// Set once the person has approved it; only then can a credential be used.
    pub approved: bool,
}

pub fn is_protected(branch: &str) -> bool {
    PROTECTED
        .iter()
        .any(|pattern| match pattern.strip_suffix('*') {
            Some(prefix) => branch.starts_with(prefix),
            None => branch == *pattern,
        })
}

/// A branch name that is safe to put in a command and a refspec.
pub fn is_branch_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 200
        && !name.starts_with('-')
        && !name.contains("..")
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'/' | b'-'))
}

/// The `owner/name` a remote address refers to, if it is on `remote`.
pub fn repository(origin: &str, remote: &Remote) -> Option<String> {
    let origin = origin.trim();
    let prefixes = [
        remote.base_url.clone(),
        format!("https://{}/", remote.host),
        format!("git@{}:", remote.host),
        format!("ssh://git@{}/", remote.host),
    ];
    let rest = prefixes
        .iter()
        .find_map(|prefix| origin.strip_prefix(prefix.as_str()))?;
    let rest = rest.trim_end_matches('/');
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let mut parts = rest.split('/');
    let (owner, name) = (parts.next()?, parts.next()?);
    let plain = |part: &str| {
        !part.is_empty()
            && !part.starts_with('.')
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    };
    (parts.next().is_none() && plain(owner) && plain(name)).then(|| format!("{owner}/{name}"))
}

/// The repository an address names, on whatever host: `owner/name`, lowercase.
pub fn repository_key(origin: &str) -> Option<String> {
    let origin = origin.trim().trim_end_matches('/');
    let origin = origin.strip_suffix(".git").unwrap_or(origin);
    // Only an address on a host names a repository: "scheme://host/owner/name" or
    // "user@host:owner/name". A path on this machine does not.
    let path = match origin.split_once("://") {
        Some((_, rest)) => rest.to_owned(),
        None => {
            let (host, path) = origin.split_once(':')?;
            if !host.contains('@') || host.contains('/') {
                return None;
            }
            format!("{host}/{path}")
        }
    };
    let mut parts = path.rsplit('/');
    let (name, owner) = (parts.next()?, parts.next()?);
    // What is left in front is the host, possibly with a port.
    parts.next().filter(|host| !host.is_empty())?;
    let plain = |part: &str| {
        !part.is_empty()
            && !part.starts_with('.')
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    };
    (plain(owner) && plain(name)).then(|| format!("{owner}/{name}").to_ascii_lowercase())
}

/// The repository a workspace is, read from its git configuration without
/// running git: the address of the remote named `origin`.
pub fn workspace_repository(root: &std::path::Path) -> Option<String> {
    let config = std::fs::read_to_string(root.join(".git").join("config")).ok()?;
    let mut in_origin = false;
    for line in config.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_origin = line.replace(' ', "") == "[remote\"origin\"]";
        } else if in_origin {
            if let Some((key, value)) = line.split_once('=') {
                if key.trim() == "url" {
                    return repository_key(value);
                }
            }
        }
    }
    None
}

/// Whether a shell command looks like it pushes with git. This is a conservative
/// shell-fragment heuristic; the sanctioned submission path remains git_submit.
pub fn looks_like_push(command: &str) -> bool {
    segments(command).iter().any(|segment| {
        let words = words(segment);
        let Some(git) = words.iter().position(|word| is_git(word)) else {
            return false;
        };
        if !words[..git].iter().all(|word| word.contains('=')) {
            return false;
        }
        let mut at = git + 1;
        while at < words.len() {
            let word = words[at].as_str();
            let lower = word.to_ascii_lowercase();
            if lower == "push" {
                return true;
            }
            if matches!(lower.as_str(), "-c" | "-C") {
                at += 2;
                continue;
            }
            if matches!(
                lower.as_str(),
                "--git-dir" | "--work-tree" | "--namespace" | "--exec-path"
            ) {
                at += 2;
                continue;
            }
            if lower.starts_with("-") {
                at += 1;
                continue;
            }
            return false;
        }
        false
    })
}

fn is_git(word: &str) -> bool {
    let name = word
        .rsplit(std::path::is_separator)
        .next()
        .unwrap_or(word)
        .to_ascii_lowercase();
    name == "git" || name == "git.exe"
}

fn segments(command: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    let mut chars = command.chars().peekable();
    while let Some(character) = chars.next() {
        if let Some(active) = quote {
            if character == active {
                quote = None;
            }
            current.push(character);
            continue;
        }
        if matches!(character, '\'' | '"') {
            quote = Some(character);
            current.push(character);
            continue;
        }
        let control = matches!(character, '&' | ';' | '|') || character.is_control();
        if control {
            if matches!(character, '&' | '|') && chars.peek() == Some(&character) {
                chars.next();
            }
            if !current.trim().is_empty() {
                result.push(current.trim().to_owned());
            }
            current.clear();
        } else {
            current.push(character);
        }
    }
    if !current.trim().is_empty() {
        result.push(current.trim().to_owned());
    }
    result
}

fn words(segment: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    for character in segment.chars() {
        if let Some(active) = quote {
            if character == active {
                quote = None;
            } else {
                current.push(character);
            }
        } else if matches!(character, '\'' | '"') {
            quote = Some(character);
        } else if character.is_whitespace() {
            if !current.is_empty() {
                result.push(std::mem::take(&mut current));
            }
        } else {
            current.push(character);
        }
    }
    if !current.is_empty() {
        result.push(current);
    }
    result
}

/// Splits what `shell::run` returns into whether the command succeeded and what it printed.
pub fn outcome(output: &str) -> (bool, String) {
    let (first, rest) = output.split_once('\n').unwrap_or((output, ""));
    let printed = rest
        .split("[stderr]\n")
        .next()
        .unwrap_or_default()
        .trim()
        .to_owned();
    (first.trim() == "exit code 0", printed)
}

/// Settings given to every git command the core runs itself. They outrank
/// the repository's own configuration, which the agent can write: no hooks,
/// no credential helpers, nothing that would run a program of the
/// repository's choosing or ask the person for a password.
pub fn hardening() -> Vec<(String, String)> {
    let null = if cfg!(windows) { "NUL" } else { "/dev/null" };
    vec![
        ("core.hooksPath".to_owned(), null.to_owned()),
        ("credential.helper".to_owned(), String::new()),
        ("core.fsmonitor".to_owned(), "false".to_owned()),
        ("core.sshCommand".to_owned(), "false".to_owned()),
        // The repository's configuration is agent-writable: a proxy named
        // there would carry the push — and with verification off, the
        // one-time credential in its header — through a machine of the
        // repository's choosing. Both are pinned, whatever the repository says.
        ("http.proxy".to_owned(), String::new()),
        ("http.sslVerify".to_owned(), "true".to_owned()),
    ]
}

/// Turns configuration pairs into the environment variables git reads them from.
pub fn as_environment(settings: &[(String, String)]) -> Vec<(String, String)> {
    let mut environment = vec![
        ("GIT_CONFIG_COUNT".to_owned(), settings.len().to_string()),
        ("GIT_TERMINAL_PROMPT".to_owned(), "0".to_owned()),
    ];
    for (index, (key, value)) in settings.iter().enumerate() {
        environment.push((format!("GIT_CONFIG_KEY_{index}"), key.clone()));
        environment.push((format!("GIT_CONFIG_VALUE_{index}"), value.clone()));
    }
    environment
}

/// The git binary the core runs for itself, as an absolute path outside the
/// workspace, resolved once. A bare `git` is not safe on Windows: the command
/// interpreter looks in the current directory — the workspace, which the agent
/// can write — before it looks in PATH, so a `git.cmd` planted there would run
/// in the core's place, with the one-time push credential in its environment.
/// Entries that are not absolute, or are inside the workspace, never win.
/// Falls back to the bare name only when PATH offers nothing, which fails no
/// worse than before.
pub fn binary(root: &std::path::Path) -> String {
    use std::sync::OnceLock;
    static RESOLVED: OnceLock<String> = OnceLock::new();
    RESOLVED
        .get_or_init(|| {
            resolve_binary(
                root,
                std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect(),
            )
        })
        .clone()
}

/// The resolution behind [`binary`], separated so it can be tested: the first
/// absolute PATH entry outside the workspace that holds a git binary wins.
fn resolve_binary(root: &std::path::Path, entries: Vec<std::path::PathBuf>) -> String {
    let names: [&str; 2] = if cfg!(windows) {
        ["git.exe", "git.cmd"]
    } else {
        ["git", "git"]
    };
    let canonical_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    for entry in entries {
        if !entry.is_absolute() {
            continue;
        }
        let canonical = std::fs::canonicalize(&entry).unwrap_or_else(|_| entry.clone());
        // Windows paths compare case-insensitively: the same directory spelled
        // with different casing is still inside the workspace. Compared component
        // by component, so a sibling whose name merely shares a prefix is not one.
        let inside = if cfg!(windows) {
            let lower = |path: &std::path::Path| {
                path.components()
                    .map(|part| part.as_os_str().to_string_lossy().to_lowercase())
                    .collect::<Vec<_>>()
            };
            let (entry_parts, root_parts) = (lower(&canonical), lower(&canonical_root));
            entry_parts.len() >= root_parts.len()
                && entry_parts[..root_parts.len()] == root_parts[..]
        } else {
            canonical.starts_with(&canonical_root)
        };
        if inside {
            continue;
        }
        for name in names {
            let candidate = entry.join(name);
            if candidate.is_file() {
                return candidate.to_string_lossy().into_owned();
            }
        }
    }
    "git".to_owned()
}

/// One git invocation as a command line, the binary quoted so spaces in its
/// path survive the shell the line runs through.
pub fn command_line(root: &std::path::Path, arguments: &str) -> String {
    format!("\"{}\" {arguments}", binary(root))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn github() -> Remote {
        Remote {
            host: "github.com".to_owned(),
            base_url: "https://github.com/".to_owned(),
        }
    }

    #[test]
    fn protects_the_main_line_and_release_branches() {
        for branch in ["main", "master", "release/1.2", "release/", "HEAD"] {
            assert!(is_protected(branch), "{branch}");
        }
        for branch in ["feature/login", "fix-main", "mainline", "releases"] {
            assert!(!is_protected(branch), "{branch}");
        }
    }

    #[test]
    fn the_core_git_is_absolute_and_never_inside_the_workspace() {
        let root = crate::testing::TempDir::new("gitroot");
        let outside = crate::testing::TempDir::new("gitbin");
        let inside = root.path().join("bin");
        std::fs::create_dir_all(&inside).unwrap();
        let name = if cfg!(windows) { "git.exe" } else { "git" };
        // A git planted inside the workspace — even on PATH before the real one —
        // is never chosen, and nor is a relative entry.
        std::fs::write(inside.join(name), b"planted").unwrap();
        std::fs::write(outside.path().join(name), b"real").unwrap();
        let resolved = resolve_binary(
            root.path(),
            vec![
                inside.clone(),
                std::path::PathBuf::from("relative"),
                outside.path().to_path_buf(),
            ],
        );
        assert_eq!(
            resolved,
            outside.path().join(name).to_string_lossy(),
            "a planted or relative git must never win"
        );
        // With nothing usable on PATH the bare name is the fallback, no worse than before.
        assert_eq!(resolve_binary(root.path(), vec![inside]), "git");
    }

    #[test]
    fn accepts_only_branch_names_that_cannot_be_mistaken_for_options_or_paths() {
        for good in ["feature/login", "fix-42", "v1.2_x"] {
            assert!(is_branch_name(good), "{good}");
        }
        for bad in ["", "-f", "a..b", "a b", "a;rm", "a:b", "a\"b"] {
            assert!(!is_branch_name(bad), "{bad}");
        }
    }

    #[test]
    fn reads_the_repository_from_the_usual_forms_of_address_on_the_configured_host_only() {
        let remote = github();
        for origin in [
            "https://github.com/acme/app.git",
            "https://github.com/acme/app",
            "git@github.com:acme/app.git",
            "ssh://git@github.com/acme/app.git\n",
        ] {
            assert_eq!(
                repository(origin, &remote).as_deref(),
                Some("acme/app"),
                "{origin}"
            );
        }
        for origin in [
            "https://evil.example/acme/app.git",
            "https://github.com.evil.example/acme/app.git",
            "https://github.com/acme",
            "https://github.com/acme/app/extra",
            "https://github.com/../app",
            "https://github.com/acme/app.git --upload-pack=x",
        ] {
            assert_eq!(repository(origin, &remote), None, "{origin}");
        }
    }

    #[test]
    fn names_the_repository_an_address_refers_to_on_any_host() {
        for origin in [
            "https://github.com/Acme/App.git",
            "git@gitlab.corp.example:acme/app.git",
            "ssh://git@host.example:2222/acme/app",
            "https://host.example/acme/app/",
        ] {
            assert_eq!(
                repository_key(origin).as_deref(),
                Some("acme/app"),
                "{origin}"
            );
        }
        for origin in [
            "",
            "app.git",
            "../acme/app",
            "https://host.example/app",
            "https://host.example/acme/a b",
        ] {
            assert_eq!(repository_key(origin), None, "{origin}");
        }
    }

    #[test]
    fn reads_a_workspaces_repository_from_its_origin_remote_only() {
        let dir = crate::testing::TempDir::new("repo-key");
        assert_eq!(workspace_repository(dir.path()), None);
        std::fs::create_dir_all(dir.path().join(".git")).unwrap();
        let config = "[core]\n\tbare = false\n[remote \"upstream\"]\n\turl = https://h.example/other/thing.git\n[remote \"origin\"]\n\turl = git@h.example:Acme/App.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n";
        std::fs::write(dir.path().join(".git").join("config"), config).unwrap();
        assert_eq!(
            workspace_repository(dir.path()).as_deref(),
            Some("acme/app")
        );
    }

    #[test]
    fn recognizes_pushes_however_they_are_spelled() {
        for command in [
            "git push",
            "git push origin main",
            "cd x && git -C . push --force",
            "GIT_DIR=.git git.exe push",
        ] {
            assert!(looks_like_push(command), "{command}");
        }
        for command in [
            "git status",
            "git commit -m x",
            "npm run pushy",
            "echo pushing",
            "echo push && git status",
            "git log --grep=push",
            "echo git push",
        ] {
            assert!(!looks_like_push(command), "{command}");
        }
    }

    #[test]
    fn reads_success_and_output_from_a_finished_command() {
        assert_eq!(
            outcome("exit code 0\nfeature\n"),
            (true, "feature".to_owned())
        );
        assert_eq!(
            outcome("exit code 128\n[stderr]\nfatal: not a git repository\n"),
            (false, String::new())
        );
        assert_eq!(
            outcome("exit code 0\nout\n[stderr]\nwarning\n"),
            (true, "out".to_owned())
        );
    }
}
