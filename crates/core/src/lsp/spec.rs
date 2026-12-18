use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

/// What a language is, how its files are recognised, and which programs can serve it.
#[derive(Clone, Debug)]
pub struct Spec {
    pub language: String,
    pub label: String,
    pub extensions: Vec<String>,
    /// Command lines to try in order; the first whose program is installed is used.
    pub commands: Vec<String>,
    /// Files whose presence at the workspace root says the project uses this language.
    pub markers: Vec<String>,
    pub enabled: bool,
}

pub(crate) fn spec(
    language: &str,
    label: &str,
    extensions: &[&str],
    commands: &[&str],
    markers: &[&str],
) -> Spec {
    let owned = |items: &[&str]| items.iter().map(|item| (*item).to_owned()).collect();
    Spec {
        language: language.to_owned(),
        label: label.to_owned(),
        extensions: owned(extensions),
        commands: owned(commands),
        markers: owned(markers),
        enabled: true,
    }
}

/// The languages served out of the box.
pub fn default_specs() -> Vec<Spec> {
    vec![
        spec(
            "typescript",
            "TypeScript / JavaScript",
            &["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"],
            &["typescript-language-server --stdio"],
            &["tsconfig.json", "jsconfig.json", "package.json"],
        ),
        spec(
            "python",
            "Python",
            &["py", "pyi"],
            &[
                "pyright-langserver --stdio",
                "basedpyright-langserver --stdio",
                "pylsp",
            ],
            &[
                "pyproject.toml",
                "setup.py",
                "setup.cfg",
                "requirements.txt",
            ],
        ),
        spec("rust", "Rust", &["rs"], &["rust-analyzer"], &["Cargo.toml"]),
        spec("go", "Go", &["go"], &["gopls"], &["go.mod"]),
        spec(
            "java",
            "Java",
            &["java"],
            &["jdtls"],
            &["pom.xml", "build.gradle", "build.gradle.kts"],
        ),
    ]
}

/// The person's choices, as the host hands them over from the settings page.
#[derive(Clone, Debug)]
pub struct Config {
    pub enabled: bool,
    /// Attach the problems an edit introduced to the edit's result.
    pub diagnostics_on_edit: bool,
    /// How long an edit waits for the language server's verdict.
    pub diagnostics_wait: Duration,
    /// A server unused this long is stopped; it starts again when next needed.
    pub idle: Duration,
    pub specs: Vec<Spec>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: true,
            diagnostics_on_edit: true,
            diagnostics_wait: Duration::from_millis(4000),
            idle: Duration::from_secs(600),
            specs: default_specs(),
        }
    }
}

impl Config {
    /// Reads `{ enabled, diagnosticsOnEdit, diagnosticsWaitMs, idleSeconds, servers: [{ language, command, extensions, enabled }] }`.
    /// A server entry for a known language replaces its command or switches it off; one for a new language adds it.
    pub fn parse(value: &Value) -> Result<Self, String> {
        let mut config = Self::default();
        if let Some(enabled) = value.get("enabled").and_then(Value::as_bool) {
            config.enabled = enabled;
        }
        if let Some(on) = value.get("diagnosticsOnEdit").and_then(Value::as_bool) {
            config.diagnostics_on_edit = on;
        }
        if let Some(ms) = value.get("diagnosticsWaitMs").and_then(Value::as_u64) {
            config.diagnostics_wait = Duration::from_millis(ms.clamp(200, 30_000));
        }
        if let Some(seconds) = value.get("idleSeconds").and_then(Value::as_u64) {
            config.idle = Duration::from_secs(seconds.clamp(1, 24 * 3600));
        }
        for entry in value
            .get("servers")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let language = entry
                .get("language")
                .and_then(Value::as_str)
                .map(|text| text.trim().to_ascii_lowercase())
                .filter(|text| {
                    !text.is_empty()
                        && text.len() <= 40
                        && text
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                })
                .ok_or("each language server needs a short \"language\" name")?;
            let command = entry
                .get("command")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned);
            if command
                .as_ref()
                .is_some_and(|command| command.len() > 1000 || command.contains('\n'))
            {
                return Err(format!("the command for {language} must be one line"));
            }
            let extensions: Option<Vec<String>> = entry
                .get("extensions")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(|text| text.trim().trim_start_matches('.').to_ascii_lowercase())
                        .filter(|text| !text.is_empty())
                        .collect()
                });
            let enabled = entry
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            match config
                .specs
                .iter_mut()
                .find(|spec| spec.language == language)
            {
                Some(existing) => {
                    if let Some(command) = command {
                        existing.commands = vec![command];
                    }
                    if let Some(extensions) = extensions.filter(|list| !list.is_empty()) {
                        existing.extensions = extensions;
                    }
                    existing.enabled = enabled;
                }
                None => {
                    let command = command
                        .ok_or_else(|| format!("the {language} language server needs a command"))?;
                    let extensions =
                        extensions.filter(|list| !list.is_empty()).ok_or_else(|| {
                            format!("the {language} language server needs file extensions")
                        })?;
                    config.specs.push(Spec {
                        label: language.clone(),
                        language,
                        extensions,
                        commands: vec![command],
                        markers: Vec::new(),
                        enabled,
                    });
                }
            }
        }
        Ok(config)
    }

    pub fn spec_for_path(&self, path: &Path) -> Option<&Spec> {
        let extension = path.extension()?.to_string_lossy().to_ascii_lowercase();
        self.specs
            .iter()
            .find(|spec| spec.extensions.contains(&extension))
    }

    pub fn spec(&self, language: &str) -> Option<&Spec> {
        self.specs.iter().find(|spec| spec.language == language)
    }
}

/// The program a command line starts: its first word, unquoted.
pub(crate) fn program_of(command: &str) -> String {
    let command = command.trim();
    if let Some(rest) = command.strip_prefix('"') {
        return rest.split('"').next().unwrap_or_default().to_owned();
    }
    command
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_owned()
}

/// The command line with its program replaced by the exact absolute path
/// `locate` verified. Anything less re-runs the shell's own resolution at
/// start time — in the workspace directory — and the verification would
/// stand for a program other than the one that runs. Paths that cannot be
/// quoted safely are refused rather than passed through unquoted.
pub fn pinned(command: &str, root: &Path) -> Result<String, String> {
    let resolved = locate(command, root)?;
    // Canonical where the filesystem answers: the pinned command names the
    // binary itself, not a link that could be repointed later.
    let resolved = resolved.canonicalize().unwrap_or(resolved);
    let text = resolved.to_string_lossy().into_owned();
    // Canonical Windows paths carry the \\?\ verbatim prefix, which cmd.exe
    // cannot parse back into a program.
    let program = if let Some(unc) = text.strip_prefix("\\\\?\\UNC\\") {
        format!("\\\\{unc}")
    } else {
        text.strip_prefix("\\\\?\\").unwrap_or(&text).to_owned()
    };
    // cmd expands %VAR% even inside quotes; sh expands $ and backticks the
    // same way. A program path carrying any of them cannot be quoted into a
    // shell command line without changing what it names.
    let hostile = ['"', '\'', '%', '$', '`'];
    if program.chars().any(|ch| hostile.contains(&ch)) {
        return Err(format!(
            "{program}: characters in the program path cannot be carried safely"
        ));
    }
    let trimmed = command.trim();
    let rest = if let Some(quoted) = trimmed.strip_prefix('"') {
        match quoted.find('"') {
            Some(at) => quoted[at + 1..].trim_start(),
            None => "",
        }
    } else {
        match trimmed.find(char::is_whitespace) {
            Some(at) => trimmed[at..].trim_start(),
            None => "",
        }
    };
    Ok(if rest.is_empty() {
        format!("\"{program}\"")
    } else {
        format!("\"{program}\" {rest}")
    })
}

/// Where the program of `command` is installed, or why it cannot be used.
/// Programs inside the workspace are refused: the agent can write there, and
/// a language server is started without the person typing its command.
pub fn locate(command: &str, root: &Path) -> Result<PathBuf, String> {
    let program = program_of(command);
    if program.is_empty() {
        return Err("empty command".into());
    }
    let inside = |path: &Path| {
        path.canonicalize()
            .map(|real| real.starts_with(root))
            .unwrap_or(false)
    };
    let candidates = |base: PathBuf| -> Vec<PathBuf> {
        let mut list = vec![base.clone()];
        if cfg!(windows) && base.extension().is_none() {
            let extensions =
                std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
            for extension in extensions.split(';').filter(|text| !text.is_empty()) {
                let mut name = base.clone().into_os_string();
                name.push(extension.to_ascii_lowercase());
                list.push(PathBuf::from(name));
            }
        }
        list
    };
    let usable = |path: &Path| path.is_file();
    if program.contains('/') || program.contains('\\') {
        let path = PathBuf::from(&program);
        if !path.is_absolute() {
            return Err(format!(
                "{program}: give the full path or just the program name"
            ));
        }
        for candidate in candidates(path) {
            if usable(&candidate) {
                if inside(&candidate) {
                    return Err(format!("{program} is inside the workspace; language servers are only started from outside it"));
                }
                return Ok(candidate);
            }
        }
        return Err(format!("{program} was not found"));
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut refused = false;
    for dir in std::env::split_paths(&path) {
        // A relative entry resolves against wherever the core happens to be; skip it.
        if !dir.is_absolute() {
            continue;
        }
        for candidate in candidates(dir.join(&program)) {
            if usable(&candidate) {
                if inside(&candidate) {
                    refused = true;
                    continue;
                }
                return Ok(candidate);
            }
        }
    }
    Err(if refused {
        format!("{program} is only installed inside the workspace; install it globally to use it")
    } else {
        format!("{program} is not installed (not found on PATH)")
    })
}

pub(crate) fn install_hint(language: &str) -> &'static str {
    match language {
        "typescript" => "npm install -g typescript-language-server typescript",
        "python" => "npm install -g pyright (or pip install pyright / python-lsp-server)",
        "rust" => "rustup component add rust-analyzer",
        "go" => "go install golang.org/x/tools/gopls@latest",
        "java" => "install Eclipse JDT Language Server and put its jdtls launcher on PATH (needs JDK 21+)",
        _ => "install it and make sure it is on PATH, or set its full path in Settings → Language servers",
    }
}
