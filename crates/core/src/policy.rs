//! Built-in authorization rules. This is the stand-in for the signed policy
//! bundle: the same three outcomes, decided from a fixed table.

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Allow,
    /// Needs the user's confirmation; carries the reason shown to them.
    Ask(&'static str),
    Deny(&'static str),
}

#[derive(Debug)]
pub enum Action<'a> {
    /// Paths are workspace-relative with forward slashes.
    Read(&'a str),
    List(&'a str),
    Write(&'a str),
    Shell,
    /// The agent asking the person a question (ADR 0084): changes nothing,
    /// but only the person can answer it.
    Ask,
}

pub fn decide(action: &Action<'_>) -> Decision {
    match action {
        Action::Read(path) | Action::List(path) | Action::Write(path) if is_protected(path) => {
            Decision::Deny("protected path: credentials and repository internals are off limits")
        }
        Action::Read(_) | Action::List(_) | Action::Write(_) => Decision::Allow,
        Action::Shell => Decision::Ask("running a command needs your confirmation"),
        Action::Ask => Decision::Ask("the agent wants to ask you something"),
    }
}

pub fn is_protected(path: &str) -> bool {
    path.split('/').any(|component| {
        let name = component.to_ascii_lowercase();
        let extension = name.rsplit_once('.').map(|(_, extension)| extension);
        name == ".git"
            || name == ".ssh"
            || (name == ".env" || (name.starts_with(".env.") && name != ".env.example"))
            || matches!(
                name.as_str(),
                ".npmrc" | ".netrc" | ".pypirc" | "credentials" | "id_rsa" | "id_ed25519"
            )
            || matches!(extension, Some("pem" | "key" | "pfx" | "p12"))
    })
}

/// Credential material a command must never read, as directories and files
/// under the user's home. `is_protected` guards the file tools; these paths
/// are what the sandboxes deny the shell outright, because a command cannot
/// be pattern-matched into revealing what it reads.
pub fn credential_paths(home: &str) -> Vec<String> {
    let mut paths = Vec::new();
    // Directories that exist only to hold credentials or sessions. `~/.kaelvik`
    // carries the sign-in token and the policy cache; a command has no business
    // in either. Browser profile roots hold cookies and saved sessions behind,
    // at best, a key in the same tree, so the whole root hides. The cloud and
    // platform CLI configuration directories exist on one platform each and
    // simply do not exist elsewhere, which the sandboxes treat as nothing to
    // protect.
    for dir in [
        ".ssh",
        ".aws",
        ".kube",
        ".gnupg",
        ".docker",
        ".azure",
        ".kaelvik",
        ".mozilla",
        ".config/gh",
        ".config/gcloud",
        ".config/google-chrome",
        ".config/chromium",
        "Library/Application Support/Google/Chrome",
        "Library/Application Support/Chromium",
        "Library/Application Support/Microsoft Edge",
        "Library/Application Support/Firefox",
        "Library/Application Support/BraveSoftware",
        "AppData/Roaming/GitHub CLI",
        "AppData/Roaming/gh",
        "AppData/Roaming/gcloud",
        "AppData/Roaming/Mozilla",
        "AppData/Local/Google/Chrome/User Data",
        "AppData/Local/Microsoft/Edge/User Data",
        "AppData/Local/Chromium/User Data",
        "AppData/Local/BraveSoftware/Brave-Browser/User Data",
    ] {
        paths.push(format!("{home}/{dir}"));
    }
    for file in [".git-credentials", ".netrc", ".npmrc", ".pypirc"] {
        paths.push(format!("{home}/{file}"));
    }
    paths
}

/// Paths the host forbids every command to read, one per line in
/// `KAELVIK_DENY_READ`: the control plane uses this to keep its own state —
/// the signing key, the embedded database, the environment file — out of an
/// unattended task's reach, however the command is shaped. Only absolute
/// paths count; anything else would be a mistake the caller never sees.
pub fn extra_denied_reads() -> Vec<String> {
    parse_denied_reads(&std::env::var("KAELVIK_DENY_READ").unwrap_or_default())
}

/// The parsing behind [`extra_denied_reads`], apart from the environment so it can be tested.
fn parse_denied_reads(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|line| {
            !line.is_empty()
                && (line.starts_with('/')
                    || line.as_bytes().get(1).is_some_and(|byte| *byte == b':'))
        })
        .map(|line| line.replace('\\', "/"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_denied_reads_keep_only_absolute_paths() {
        let lines = [
            "/srv/kaelvik/data",
            r"  C:\kaelvik\data  ",
            "",
            "relative/path",
            "../up",
            "D:/env/.env",
        ];
        assert_eq!(
            parse_denied_reads(&lines.join("\r\n")),
            vec!["/srv/kaelvik/data", "C:/kaelvik/data", "D:/env/.env"]
        );
        assert!(parse_denied_reads("").is_empty());
        assert!(parse_denied_reads("\n \n").is_empty());
    }

    #[test]
    fn ordinary_files_are_readable_and_writable() {
        assert_eq!(decide(&Action::Read("src/main.rs")), Decision::Allow);
        assert_eq!(decide(&Action::Write("docs/notes.md")), Decision::Allow);
        assert_eq!(decide(&Action::List("")), Decision::Allow);
        assert_eq!(decide(&Action::Read(".env.example")), Decision::Allow);
        assert_eq!(decide(&Action::Read("src/environment.ts")), Decision::Allow);
    }

    #[test]
    fn credentials_and_repository_internals_are_denied() {
        for path in [
            ".env",
            ".ENV",
            "apps/web/.env.production",
            ".git/config",
            "sub/.git/hooks/pre-commit",
            "deploy/server.pem",
            "keys/prod.KEY",
            ".ssh/id_ed25519",
            ".npmrc",
        ] {
            assert!(
                matches!(decide(&Action::Read(path)), Decision::Deny(_)),
                "read {path}"
            );
            assert!(
                matches!(decide(&Action::Write(path)), Decision::Deny(_)),
                "write {path}"
            );
        }
    }

    #[test]
    fn commands_always_need_confirmation() {
        assert!(matches!(decide(&Action::Shell), Decision::Ask(_)));
    }
}
