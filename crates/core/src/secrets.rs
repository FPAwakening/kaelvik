//! Looks for credentials in what is about to be submitted. It reads the
//! lines a submission adds, and reports the kind of thing found and where,
//! never the value itself.
//!
//! This catches the well-known shapes of keys and tokens and the common
//! `password = "..."` pattern. It is a net for accidents, not proof that a
//! change holds no secret.

/// Something that looks like a credential, on a line being added.
#[derive(Debug, PartialEq, Eq)]
pub struct Finding {
    pub file: String,
    pub line: u32,
    /// What it looks like, e.g. "private key".
    pub kind: &'static str,
}

/// Scans a unified diff (as `git diff --unified=0` prints it) and reports
/// what the added lines contain.
pub fn scan_diff(diff: &str) -> Vec<Finding> {
    let mut findings = Vec::new();
    let mut file = String::new();
    let mut line = 0u32;
    // Hunk membership is counted, not guessed from prefixes: inside a hunk an
    // added line whose content itself starts with `+` prints as `++` or more,
    // and one shaped like `++ x` would otherwise be misread as the file header
    // `+++ ` and escape the scan entirely.
    let mut hunk_old = 0u32;
    let mut hunk_new = 0u32;
    let mut in_hunk = false;
    for text in diff.lines() {
        if in_hunk {
            let first = text.as_bytes().first().copied();
            match first {
                Some(b' ') => {
                    hunk_old = hunk_old.saturating_sub(1);
                    hunk_new = hunk_new.saturating_sub(1);
                    line += 1;
                }
                Some(b'-') => {
                    hunk_old = hunk_old.saturating_sub(1);
                }
                Some(b'+') => {
                    hunk_new = hunk_new.saturating_sub(1);
                    if let Some(kind) = kind_of(&text[1..]) {
                        findings.push(Finding {
                            file: file.clone(),
                            line,
                            kind,
                        });
                    }
                    line += 1;
                }
                // "\ No newline at end of file" consumes nothing.
                Some(b'\\') => {}
                _ => {
                    in_hunk = false;
                }
            }
            if in_hunk && hunk_old == 0 && hunk_new == 0 {
                in_hunk = false;
            }
            if in_hunk {
                continue;
            }
        }
        if let Some(path) = text.strip_prefix("+++ ") {
            path.strip_prefix("b/")
                .unwrap_or(path)
                .clone_into(&mut file);
        } else if let Some(hunk) = text.strip_prefix("@@ ") {
            // "@@ -a,b +c,d @@": the added lines start at c and run for d lines.
            let parse = |part: &str| -> (u32, u32) {
                let mut pieces = part.split(',');
                let start = pieces
                    .next()
                    .and_then(|start| start.parse().ok())
                    .unwrap_or(0);
                let count = pieces
                    .next()
                    .and_then(|count| count.parse().ok())
                    // No count means exactly one line.
                    .unwrap_or(1);
                (start, count)
            };
            let mut start = 0u32;
            for part in hunk.split(' ') {
                if let Some(range) = part.strip_prefix('-') {
                    let (_, count) = parse(range);
                    hunk_old = count;
                } else if let Some(range) = part.strip_prefix('+') {
                    let (at, count) = parse(range);
                    start = at;
                    hunk_new = count;
                }
            }
            line = start;
            in_hunk = true;
        }
    }
    findings
}

/// What kind of credential a line appears to hold, if any.
pub fn kind_of(line: &str) -> Option<&'static str> {
    if line.contains("-----BEGIN ") && line.contains("PRIVATE KEY-----") {
        return Some("private key");
    }
    let token_like = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-';
    // A known prefix followed by enough token characters. Each entry: what
    // it is, the prefix, how many characters must follow, and which characters count.
    type Shape = (&'static str, &'static str, usize, fn(u8) -> bool);
    let shapes: [Shape; 10] = [
        ("AWS access key", "AKIA", 16, |byte| {
            byte.is_ascii_uppercase() || byte.is_ascii_digit()
        }),
        ("GitHub token", "ghp_", 36, |byte| {
            byte.is_ascii_alphanumeric()
        }),
        ("GitHub token", "gho_", 36, |byte| {
            byte.is_ascii_alphanumeric()
        }),
        ("GitHub token", "ghs_", 36, |byte| {
            byte.is_ascii_alphanumeric()
        }),
        ("GitHub token", "github_pat_", 40, |byte| {
            byte.is_ascii_alphanumeric() || byte == b'_'
        }),
        ("GitLab token", "glpat-", 20, |byte| {
            byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
        }),
        ("Gitea token", "gitea_pat_", 40, |byte| {
            byte.is_ascii_hexdigit()
        }),
        ("Slack token", "xoxb-", 20, |byte| {
            byte.is_ascii_alphanumeric() || byte == b'-'
        }),
        ("API key", "sk-", 32, |byte| {
            byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
        }),
        ("Google API key", "AIza", 35, |byte| {
            byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
        }),
    ];
    let bytes = line.as_bytes();
    for (kind, prefix, needed, counts) in shapes {
        let mut from = 0;
        while let Some(at) = line[from..].find(prefix) {
            let start = from + at;
            // Not the tail of a longer word, e.g. "task-" does not start an "sk-" key.
            let fresh = start == 0 || !token_like(bytes[start - 1]);
            let run = bytes[start + prefix.len()..]
                .iter()
                .take_while(|byte| counts(**byte))
                .count();
            if fresh && run >= needed {
                return Some(kind);
            }
            from = start + prefix.len();
        }
    }
    assigned_secret(line).then_some("hard-coded password or secret")
}

/// `password = "longvalue"` and its relatives: a name that says secret, an
/// assignment, and a quoted literal long enough not to be a placeholder.
fn assigned_secret(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    const NAMES: [&str; 7] = [
        "password",
        "passwd",
        "secret",
        "api_key",
        "apikey",
        "api-key",
        "access_token",
    ];
    for name in NAMES {
        let mut from = 0;
        while let Some(at) = lower[from..].find(name) {
            let after = &line[from + at + name.len()..];
            from += at + name.len();
            // Allow the rest of the identifier and a closing quote, then an assignment.
            let rest = after.trim_start_matches(|character: char| {
                character.is_ascii_alphanumeric()
                    || character == '_'
                    || character == '"'
                    || character == '\''
            });
            let rest = rest.trim_start();
            let Some(value) = rest.strip_prefix('=').or_else(|| rest.strip_prefix(':')) else {
                continue;
            };
            let value = value.trim_start_matches(['=', ' ', '>']);
            let Some(quote) = value
                .chars()
                .next()
                .filter(|quote| matches!(quote, '"' | '\'' | '`'))
            else {
                continue;
            };
            let literal: String = value[1..]
                .chars()
                .take_while(|character| *character != quote)
                .collect();
            if literal.len() >= 12 && !is_placeholder(&literal) {
                return true;
            }
        }
    }
    false
}

/// Values that are obviously not real: templates, references, and words.
fn is_placeholder(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    value.contains("${")
        || value.contains("{{")
        || value.contains('<')
        || value.starts_with('$')
        || value.contains("process.env")
        || value.contains("os.environ")
        || [
            "example",
            "changeme",
            "placeholder",
            "your_",
            "your-",
            "xxxx",
            "****",
            "dummy",
            "test",
        ]
        .iter()
        .any(|word| lower.contains(word))
        || value
            .chars()
            .all(|character| character.is_ascii_lowercase() || character == ' ' || character == '_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_the_usual_shapes_of_credentials() {
        let found = [
            ("-----BEGIN RSA PRIVATE KEY-----", "private key"),
            ("-----BEGIN OPENSSH PRIVATE KEY-----", "private key"),
            ("aws_key = AKIAIOSFODNN7EXAMPLE", "AWS access key"),
            (
                "token: ghp_abcdefghijklmnopqrstuvwxyz0123456789",
                "GitHub token",
            ),
            ("token: glpat-abcdefghijklmnopqrstuvwxyz", "GitLab token"),
            (
                "token: gitea_pat_0123456789abcdef0123456789abcdef01234567",
                "Gitea token",
            ),
            (
                // Split so repository push protection does not mistake the
                // fixture for a live key; the scanner sees the joined string.
                concat!(
                    "const k = 'sk-abcdefghij",
                    "klmnopqrstuvwxyz0123456789ABCD'"
                ),
                "API key",
            ),
            (
                "password = \"Tr0ub4dor&3xyz!\"",
                "hard-coded password or secret",
            ),
            (
                "  \"apiKey\": \"9f8e7d6c5b4a39281706\",",
                "hard-coded password or secret",
            ),
            (
                "DB_PASSWORD: 'hunter2hunter2hunter2'",
                "hard-coded password or secret",
            ),
            (
                "client_secret => `aB3dE6gH9jK2mN5p`",
                "hard-coded password or secret",
            ),
        ];
        for (line, kind) in found {
            assert_eq!(kind_of(line), Some(kind), "{line}");
        }
    }

    #[test]
    fn leaves_ordinary_code_and_placeholders_alone() {
        for line in [
            "let password = read_password()?;",
            "password = \"\"",
            "password: \"changeme-please-now\"",
            "api_key = \"${API_KEY}\"",
            "apiKey: process.env.API_KEY,",
            "secret = \"<your secret here>\"",
            "const description = \"the password field is required\";",
            "task-runner --mask-secrets-in-output-of-all-commands",
            "see AKIA for the format",
            "token: ghp_short",
            "-----BEGIN PUBLIC KEY-----",
            "password = \"correct horse battery\"",
        ] {
            assert_eq!(kind_of(line), None, "{line}");
        }
    }

    #[test]
    fn reports_the_file_and_line_of_added_lines_only_and_never_the_value() {
        let diff = "\
diff --git a/config.js b/config.js
--- a/config.js
+++ b/config.js
@@ -3,2 +3,3 @@ module.exports = {
-  password: \"Tr0ub4dor&3xyz!\",
+  host: \"db.internal\",
+  password: \"N3wS3cretValue!!\",
+  port: 5432,
diff --git a/deploy/id b/deploy/id
--- /dev/null
+++ b/deploy/id
@@ -0,0 +1,2 @@
+-----BEGIN OPENSSH PRIVATE KEY-----
+b3BlbnNzaC1rZXktdjEAAAAA
";
        let findings = scan_diff(diff);
        assert_eq!(
            findings,
            [
                Finding {
                    file: "config.js".into(),
                    line: 4,
                    kind: "hard-coded password or secret"
                },
                Finding {
                    file: "deploy/id".into(),
                    line: 1,
                    kind: "private key"
                },
            ]
        );
        assert!(!format!("{findings:?}").contains("N3wS3cret"));
    }

    #[test]
    fn an_added_line_starting_with_pluses_is_still_content() {
        // Content "++ password = ..." prints as "+++ password = ...", which a
        // prefix-only reader mistakes for the file header and never scans.
        let diff = "\
diff --git a/notes b/notes
--- a/notes
+++ b/notes
@@ -1,1 +1,2 @@
 first
+++ password: \"N3wS3cretValue!!\"
";
        let findings = scan_diff(diff);
        assert_eq!(findings.len(), 1, "{findings:?}");
        assert_eq!(findings[0].line, 2);
    }

    #[test]
    fn hunks_end_by_their_counts_so_headers_of_the_next_file_are_read() {
        let diff = "\
diff --git a/a b/a
--- a/a
+++ b/a
@@ -1,1 +1,2 @@
 x
+ordinary line
diff --git a/b b/b
--- /dev/null
+++ b/b
@@ -0,0 +1 @@
+-----BEGIN OPENSSH PRIVATE KEY-----
";
        let findings = scan_diff(diff);
        assert_eq!(findings.len(), 1, "{findings:?}");
        assert_eq!(findings[0].file, "b");
    }
}
