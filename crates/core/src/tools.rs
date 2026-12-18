use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};

use crate::edit::{self, FileEdit, LineEdit};
use crate::paths::Workspace;
use crate::policy::Action;
use crate::shell;

/// The most a single `file_read` reply may carry.
const MAX_READ_BYTES: u64 = 256 * 1024;
/// The largest file the tools will touch at all; beyond this the model is
/// pointed at `file_search` and shell extraction instead.
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;

/// The largest picture `file_read` attaches, matching image attachments from the person.
const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;

const MAX_LIST_ENTRIES: usize = 500;
const MAX_READ_LINES: usize = 2000;

/// A picture a tool result carries, as base64.
pub struct ToolImage {
    pub media_type: &'static str,
    pub data: String,
}

/// What a call produced. Most calls are text only; a visual one can attach pictures.
pub struct ToolOutput {
    pub content: String,
    pub images: Vec<ToolImage>,
}

impl ToolOutput {
    fn text(content: String) -> Self {
        Self {
            content,
            images: Vec::new(),
        }
    }
}

/// One question of an `ask_question` call, as asked and answered together.
pub struct AskQuestion {
    pub question: String,
    pub options: Vec<String>,
    pub default: Option<String>,
}

/// The reply for answered questions: one line per question when several were
/// asked at once, so the model can tell which answer is which.
pub fn answered(
    questions: &[AskQuestion],
    mut answer: impl FnMut(&AskQuestion) -> String,
) -> String {
    if questions.len() == 1 {
        return answer(&questions[0]);
    }
    questions
        .iter()
        .map(|question| format!("{} → {}", question.question, answer(question)))
        .collect::<Vec<_>>()
        .join("\n")
}

/// A validated request: arguments are parsed and paths are already confined
/// to the workspace, so executing it cannot reach anything else.
pub enum Call {
    Read {
        path: std::path::PathBuf,
        relative: String,
        first: usize,
        count: usize,
        preview: bool,
    },
    List {
        path: std::path::PathBuf,
        relative: String,
    },
    Write {
        path: std::path::PathBuf,
        relative: String,
        content: String,
        /// The version the file was last read as; required when it exists.
        tag: Option<String>,
    },
    Delete {
        path: std::path::PathBuf,
        relative: String,
    },
    Edit {
        path: std::path::PathBuf,
        relative: String,
        tag: String,
        edits: Vec<FileEdit>,
    },
    Shell {
        command: String,
        shell: shell::ShellKind,
        timeout: Duration,
        /// Left running instead of waited for.
        background: bool,
    },
    /// A command in the conversation's persistent shell session (ADR 0083):
    /// its working directory and variables carry over between calls.
    Exec {
        command: String,
        shell: shell::ShellKind,
        timeout: Duration,
    },
    /// Raw input typed into the session's interpreter.
    Type { text: String },
    /// A question only the person can answer (ADR 0084).
    Ask { questions: Vec<AskQuestion> },
    Search {
        path: std::path::PathBuf,
        relative: String,
        pattern: String,
        glob: Option<String>,
        ignore_case: bool,
        context: usize,
    },
    Find {
        path: std::path::PathBuf,
        relative: String,
        glob: String,
    },
    /// A question for a language server; answered by the server, which owns them.
    Lsp(Box<crate::lsp::Query>),
}

/// Every tool the core offers: its own, then the language-server tools.
pub fn definitions() -> Value {
    let mut tools = own_definitions();
    if let (Some(list), Value::Array(more)) = (tools.as_array_mut(), crate::lsp::definitions()) {
        list.extend(more);
    }
    tools
}

fn own_definitions() -> Value {
    let path = json!({ "type": "string", "description": "Path relative to the workspace root." });
    let line = json!({ "type": "integer", "minimum": 1 });
    json!([
        {
            "name": "file_read",
            "description": "Read a text file; a PNG/JPEG/GIF/WebP image up to 5 MB; or a PDF, Jupyter notebook (.ipynb), or Word/Excel/PowerPoint document (.docx/.xlsx/.pptx and the legacy .doc/.xls/.ppt) as extracted text; a scanned PDF comes back as its page images for you to read. For text, the first output line is `[path#TAG]`; TAG names this exact version of the file and is required by file_edit. Every following line is prefixed with its line number. At most 2000 lines are returned per call; use start_line and line_count for the rest. For an image, the picture is attached to the tool result. For a document, the extracted text is returned the same way as a text file but carries no TAG — documents cannot be edited.",
            "parameters": {
                "type": "object",
                "properties": { "path": path, "start_line": line, "line_count": line },
                "required": ["path"]
            }
        },
        {
            "name": "file_list",
            "description": "List the entries of a workspace directory. Directories end with a slash.",
            "parameters": { "type": "object", "properties": { "path": path } }
        },
        {
            "name": "file_edit",
            "description": "Change specific parts of an existing file. Requires the TAG from the latest file_read or file_write of that file; if the file changed since, the edit is refused and the file must be read again. Each edit is either line-addressed ({start_line, end_line, content}; numbers refer to the file as it was read, so several in one call need no renumbering) or anchored ({search, replace}: the exact text to find and what to put in its place — it must appear exactly once unless all is true, so include enough surrounding lines to make it unique). Anchored edits work on files of any size and are usually the better choice for large files. Prefer this over file_write for anything but a new file or a full rewrite.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": path,
                    "tag": { "type": "string" },
                    "edits": {
                        "type": "array",
                        "minItems": 1,
                        "items": {
                            "type": "object",
                            "properties": {
                                "start_line": line,
                                "end_line": { "type": "integer", "minimum": 0, "description": "Last line replaced, inclusive. Use start_line - 1 to insert before start_line without replacing anything." },
                                "content": { "type": "string", "description": "Replacement text without line numbers. Empty deletes the range." },
                                "search": { "type": "string", "description": "The exact text to find. Must appear exactly once in the file unless all is set." },
                                "replace": { "type": "string", "description": "What to put in place of search." },
                                "all": { "type": "boolean", "description": "Replace every occurrence of search instead of requiring it to be unique." }
                            }
                        }
                    }
                },
                "required": ["path", "tag", "edits"]
            }
        },
        {
            "name": "file_delete",
            "description": "Delete a file inside the workspace. Use it to remove helper files you created once they have done their job; a deleted file can be restored from the change review. Directories are refused.",
            "parameters": {
                "type": "object",
                "properties": { "path": path },
                "required": ["path"]
            }
        },
        {
            "name": "file_write",
            "description": "Create a file or replace its whole content. Replacing an existing file requires its TAG from the latest file_read, file_edit or file_write of it — read the file first. Returns the new `[path#TAG]`.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": path,
                    "content": { "type": "string" },
                    "tag": { "type": "string", "description": "Required when the file already exists: the TAG from its latest file_read, file_edit or file_write." }
                },
                "required": ["path", "content"]
            }
        },
        {
            "name": "file_search",
            "description": "Search file contents with a regular expression. Returns matching lines as `path:line: text`. Honours the project's ignore files and skips binary files. Prefer this to reading files one by one when looking for where something is defined or used.",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Regular expression (Rust syntax: no look-around or backreferences)." },
                    "path": { "type": "string", "description": "Directory or file to search in, relative to the workspace root. Defaults to the whole workspace." },
                    "glob": { "type": "string", "description": "Only search files matching this glob, e.g. `*.ts` or `src/**/*.rs`." },
                    "ignore_case": { "type": "boolean" },
                    "context_lines": { "type": "integer", "minimum": 0, "maximum": 5, "description": "Lines to show before and after each match." }
                },
                "required": ["pattern"]
            }
        },
        {
            "name": "file_find",
            "description": "Find files by path with a glob, e.g. `*.test.ts`, `src/**/*.rs`, `**/Cargo.toml`. Returns paths relative to the workspace root. Honours the project's ignore files.",
            "parameters": {
                "type": "object",
                "properties": {
                    "glob": { "type": "string" },
                    "path": { "type": "string", "description": "Directory to look in. Defaults to the whole workspace." }
                },
                "required": ["glob"]
            }
        },
        {
            "name": "shell_run",
            "description": "Run a shell command in the workspace root and return its exit code and output. On Windows commands run through cmd.exe unless shell names pwsh or sh; elsewhere through sh. It is stopped after timeout_seconds (default 120, at most 3600); give builds, installs and test suites a larger value. For something that keeps running (a development server, a watcher), set background: it returns at once with a job number; read its output with shell_output and stop it with shell_stop.",
            "parameters": {
                "type": "object",
                "properties": { "command": { "type": "string" }, "shell": { "type": "string", "enum": ["cmd", "pwsh", "sh"], "description": "Windows only; omitted means cmd." }, "timeout_seconds": { "type": "integer", "minimum": 1, "maximum": 3600 }, "background": { "type": "boolean", "description": "Leave it running and return immediately." } },
                "required": ["command"]
            }
        },
        {
            "name": "shell_output",
            "description": "Read what a background command has printed since you last looked, and whether it is still running. With wait_seconds it waits up to that long for the command to finish first.",
            "parameters": {
                "type": "object",
                "properties": { "job": { "type": "integer" }, "wait_seconds": { "type": "integer", "minimum": 0, "maximum": 60 } },
                "required": ["job"]
            }
        },
        {
            "name": "shell_stop",
            "description": "Stop a background command and everything it started.",
            "parameters": {
                "type": "object",
                "properties": { "job": { "type": "integer" } },
                "required": ["job"]
            }
        },
        {
            "name": "shell_exec",
            "description": "Run a command in this conversation's persistent shell session: its working directory and variables carry over between calls, so cd, exported variables and activated environments stick. The session starts on first use (cmd on Windows, sh elsewhere; pass shell: 'pwsh' for a PowerShell session). Same approval and confinement as shell_run. Being stopped or timing out ends the whole session; the next call starts a fresh one. To answer a running program's prompt, use shell_type.",
            "parameters": {
                "type": "object",
                "properties": { "command": { "type": "string" }, "shell": { "type": "string", "enum": ["cmd", "pwsh", "sh"], "description": "Windows only; omitted means cmd." }, "timeout_seconds": { "type": "integer", "minimum": 1, "maximum": 3600 } },
                "required": ["command"]
            }
        },
        {
            "name": "shell_type",
            "description": "Send text to the persistent shell session's input without waiting for a command to finish: answers a running program's question or feeds the interpreter a line. Returns the session's newest output after a short wait. Start the session with shell_exec first.",
            "parameters": {
                "type": "object",
                "properties": { "text": { "type": "string", "description": "Exactly what goes to the session's standard input; end it with a newline to submit a line." } },
                "required": ["text"]
            }
        },
        {
            "name": "ask_question",
            "description": "Ask the person a question and wait for the answer. Use only when their choice genuinely changes what you do next — picking between approaches, confirming something irreversible, or getting information only they have. Prefer acting over asking. With options the person picks one; without, they write a short answer. An unattended run gets 'default' as the answer, so provide one when the tool might run unattended. To ask several questions at once, pass 'questions': each is {question, options?, default?} and the answer comes back as one line per question.",
            "parameters": {
                "type": "object",
                "properties": {
                    "question": { "type": "string" },
                    "options": { "type": "array", "items": { "type": "string" }, "description": "Choices to offer; at most 4. The person may always write their own answer instead." },
                    "default": { "type": "string", "description": "What counts as the answer when nobody is there to respond; name one of the options." },
                    "questions": { "type": "array", "maxItems": 4, "description": "Several questions asked as one card; use instead of the flat fields.", "items": { "type": "object", "properties": { "question": { "type": "string" }, "options": { "type": "array", "items": { "type": "string" }, "description": "Choices to offer; at most 4." }, "default": { "type": "string", "description": "The unattended answer; name one of the options." } }, "required": ["question"] } }
                }
            }
        },
        {
            "name": "git_submit",
            "description": "Submit the committed work on the current branch for review: pushes the branch under its own name and opens a pull request. Commit first, on a branch other than main, master or release/*; create one with `git switch -c <name>` if needed. This is the only way to push. The user approves each submission.",
            "parameters": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "Pull request title." },
                    "body": { "type": "string", "description": "What changed and why, and how it was verified." },
                    "base": { "type": "string", "description": "Branch to merge into. Omit for the repository's default branch." }
                },
                "required": ["title", "body"]
            }
        }
    ])
}

impl Call {
    pub fn parse(workspace: &Workspace, name: &str, arguments: &Value) -> Result<Self, String> {
        let text = |key: &str| {
            arguments
                .get(key)
                .and_then(Value::as_str)
                .ok_or_else(|| format!("missing string argument \"{key}\""))
        };
        let resolve = |raw: &str| {
            let path = workspace.resolve(raw).map_err(|error| error.to_string())?;
            let relative = workspace.relative(&path);
            Ok::<_, String>((path, relative))
        };
        // A `path` that may be omitted — or left blank by a model that means
        // the workspace root.
        let opt_path = || {
            arguments
                .get("path")
                .and_then(Value::as_str)
                .filter(|raw| !raw.trim().is_empty())
                .unwrap_or(".")
        };
        match name {
            "file_read" => {
                let (path, relative) = resolve(text("path")?)?;
                let number = |key: &str, default: usize| {
                    arguments
                        .get(key)
                        .and_then(Value::as_u64)
                        .map_or(default, |value| value as usize)
                };
                let first = number("start_line", 1).max(1);
                let count = number("line_count", MAX_READ_LINES).clamp(1, MAX_READ_LINES);
                Ok(Self::Read {
                    path,
                    relative,
                    first,
                    count,
                    preview: arguments.get("format").and_then(Value::as_str) == Some("preview"),
                })
            }
            "file_edit" => {
                let (path, relative) = resolve(text("path")?)?;
                let tag = text("tag")?.to_owned();
                let items = arguments
                    .get("edits")
                    .and_then(Value::as_array)
                    .ok_or("missing array argument \"edits\"")?;
                let mut edits = Vec::with_capacity(items.len());
                for item in items {
                    if item.get("search").is_some() || item.get("replace").is_some() {
                        let search = item
                            .get("search")
                            .and_then(Value::as_str)
                            .ok_or("a search/replace edit needs a string \"search\"")?;
                        let replace = item
                            .get("replace")
                            .and_then(Value::as_str)
                            .ok_or("a search/replace edit needs a string \"replace\"")?;
                        edits.push(FileEdit::Match {
                            search: search.to_owned(),
                            replace: replace.to_owned(),
                            all: item.get("all").and_then(Value::as_bool).unwrap_or(false),
                        });
                        continue;
                    }
                    let line = |key: &str| {
                        item.get(key)
                            .and_then(Value::as_u64)
                            .map(|value| value as usize)
                            .ok_or_else(|| format!("each edit needs an integer \"{key}\""))
                    };
                    let content = item
                        .get("content")
                        .and_then(Value::as_str)
                        .ok_or("each edit needs a string \"content\"")?;
                    edits.push(FileEdit::Lines(LineEdit {
                        start: line("start_line")?,
                        end: line("end_line")?,
                        content: content.to_owned(),
                    }));
                }
                Ok(Self::Edit {
                    path,
                    relative,
                    tag,
                    edits,
                })
            }
            "file_list" => {
                let (path, relative) = resolve(opt_path())?;
                Ok(Self::List { path, relative })
            }
            "file_delete" => {
                let (path, relative) = resolve(text("path")?)?;
                Ok(Self::Delete { path, relative })
            }
            "file_write" => {
                let (path, relative) = resolve(text("path")?)?;
                Ok(Self::Write {
                    path,
                    relative,
                    content: text("content")?.to_owned(),
                    tag: arguments
                        .get("tag")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                })
            }
            "shell_run" => {
                let seconds = arguments
                    .get("timeout_seconds")
                    .and_then(Value::as_u64)
                    .unwrap_or(shell::DEFAULT_TIMEOUT_SECS);
                let timeout = Duration::from_secs(seconds.clamp(1, shell::MAX_TIMEOUT_SECS));
                let kind = shell::ShellKind::parse(arguments.get("shell").and_then(Value::as_str))?;
                #[cfg(not(windows))]
                if kind != shell::ShellKind::Cmd {
                    return Err("the shell field is only supported on Windows".into());
                }
                Ok(Self::Shell {
                    command: text("command")?.to_owned(),
                    shell: kind,
                    timeout,
                    background: arguments
                        .get("background")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                })
            }
            "shell_exec" => {
                let seconds = arguments
                    .get("timeout_seconds")
                    .and_then(Value::as_u64)
                    .unwrap_or(shell::DEFAULT_TIMEOUT_SECS);
                let timeout = Duration::from_secs(seconds.clamp(1, shell::MAX_TIMEOUT_SECS));
                let kind = shell::ShellKind::parse(arguments.get("shell").and_then(Value::as_str))?;
                #[cfg(not(windows))]
                if kind != shell::ShellKind::Cmd {
                    return Err("the shell field is only supported on Windows".into());
                }
                Ok(Self::Exec {
                    command: text("command")?.to_owned(),
                    shell: kind,
                    timeout,
                })
            }
            "shell_type" => Ok(Self::Type {
                text: text("text")?.to_owned(),
            }),
            "ask_question" => {
                let one = |item: &Value| -> Result<AskQuestion, String> {
                    Ok(AskQuestion {
                        question: item
                            .get("question")
                            .and_then(Value::as_str)
                            .ok_or("ask_question needs a question")?
                            .to_owned(),
                        options: item
                            .get("options")
                            .and_then(Value::as_array)
                            .map(|items| {
                                items
                                    .iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_owned)
                                    .take(4)
                                    .collect()
                            })
                            .unwrap_or_default(),
                        default: item
                            .get("default")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    })
                };
                let questions: Vec<AskQuestion> = match arguments.get("questions") {
                    Some(Value::Array(items)) if !items.is_empty() => {
                        items.iter().take(4).map(one).collect::<Result<_, _>>()?
                    }
                    _ => vec![one(arguments)?],
                };
                Ok(Self::Ask { questions })
            }
            "file_search" => {
                let (path, relative) = resolve(opt_path())?;
                Ok(Self::Search {
                    path,
                    relative,
                    pattern: text("pattern")?.to_owned(),
                    glob: arguments
                        .get("glob")
                        .and_then(Value::as_str)
                        .filter(|glob| !glob.is_empty())
                        .map(str::to_owned),
                    ignore_case: arguments
                        .get("ignore_case")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    context: arguments
                        .get("context_lines")
                        .and_then(Value::as_u64)
                        .unwrap_or(0)
                        .min(5) as usize,
                })
            }
            "file_find" => {
                let (path, relative) = resolve(opt_path())?;
                Ok(Self::Find {
                    path,
                    relative,
                    glob: text("glob")?.to_owned(),
                })
            }
            name if crate::lsp::is_tool(name) => Ok(Self::Lsp(Box::new(crate::lsp::Query::parse(
                name,
                arguments,
                |raw| resolve(raw),
            )?))),
            other => Err(format!("unknown tool \"{other}\"")),
        }
    }

    pub fn action(&self) -> Action<'_> {
        match self {
            Self::Read { relative, .. } => Action::Read(relative),
            Self::List { relative, .. }
            | Self::Search { relative, .. }
            | Self::Find { relative, .. } => Action::List(relative),
            Self::Write { relative, .. }
            | Self::Edit { relative, .. }
            | Self::Delete { relative, .. } => Action::Write(relative),
            Self::Shell { .. } | Self::Exec { .. } | Self::Type { .. } => Action::Shell,
            Self::Ask { .. } => Action::Ask,
            // A rename or an applied code action changes files: the one it starts
            // from here; every file it touches is judged again once known.
            Self::Lsp(query) if query.changes_files() => Action::Write(&query.relative),
            // Asking about code looks at it; a question about the whole project looks at the root.
            Self::Lsp(query) if query.relative.is_empty() => Action::List(""),
            Self::Lsp(query) => Action::Read(&query.relative),
        }
    }

    /// What the call touches, for the confirmation prompt and the audit log.
    pub fn target(&self) -> &str {
        match self {
            Self::Read { relative, .. }
            | Self::List { relative, .. }
            | Self::Write { relative, .. }
            | Self::Edit { relative, .. }
            | Self::Delete { relative, .. } => relative,
            Self::Shell { command, .. } | Self::Exec { command, .. } => command,
            Self::Type { text } => text,
            Self::Ask { questions } => &questions[0].question,
            Self::Search { pattern, .. } => pattern,
            Self::Find { glob, .. } => glob,
            Self::Lsp(query) => query.target(),
        }
    }

    /// The change a call would make to a file, for the person asked to approve it. `None` for calls that change no file.
    pub fn preview(&self) -> Option<Result<crate::review::Diff, String>> {
        match self {
            Self::Write { path, content, .. } => Some(Ok(crate::review::diff(
                &crate::text::read_text(path).unwrap_or_default(),
                content,
            ))),
            Self::Delete { path, .. } => Some(Ok(crate::review::diff(
                &crate::text::read_text(path).unwrap_or_default(),
                "",
            ))),
            Self::Edit { path, edits, .. } => {
                let before = crate::text::read_text(path)?;
                Some(
                    crate::edit::apply_ordered(&before, edits)
                        .map(|after| crate::review::diff(&before, &after)),
                )
            }
            _ => None,
        }
    }

    /// The file a call changes, if it changes one.
    pub fn mutation(&self) -> Option<(&Path, &str)> {
        match self {
            Self::Write { path, relative, .. }
            | Self::Edit { path, relative, .. }
            | Self::Delete { path, relative, .. } => Some((path, relative)),
            _ => None,
        }
    }

    /// `cancel` is watched between walked entries and between searched files,
    /// so a stopped search or find returns promptly instead of finishing the
    /// whole tree; other calls ignore it and run to completion.
    pub fn execute(
        &self,
        workspace: &Workspace,
        proxy: Option<std::net::SocketAddr>,
        locks_dir: Option<&Path>,
        cancel: Option<&std::sync::atomic::AtomicBool>,
    ) -> Result<ToolOutput, String> {
        // Serialize a mutation's read-check-write against the cores of parallel
        // conversations: the version tag a write was approved on cannot go
        // stale between the check and the write itself.
        let lock = self
            .mutation()
            .and_then(|(path, _)| locks_dir.map(|dir| (path, dir)))
            .and_then(|(path, dir)| crate::filelock::Lock::for_file_in(path, dir));
        let _guard = lock.as_ref().and_then(|lock| lock.acquire());
        match self {
            Self::Read {
                path,
                relative,
                first,
                count,
                preview,
            } => read(path, relative, *first, *count, *preview),
            Self::List { path, .. } => list(workspace, path).map(ToolOutput::text),
            Self::Write {
                path,
                relative,
                content,
                tag,
            } => write(workspace, path, relative, content, tag.as_deref()).map(ToolOutput::text),
            Self::Edit {
                path,
                relative,
                tag,
                edits,
            } => edit_file(workspace, path, relative, tag, edits).map(ToolOutput::text),
            Self::Delete { path, relative } => {
                delete_file(workspace, path, relative).map(ToolOutput::text)
            }
            Self::Search {
                path,
                pattern,
                glob,
                ignore_case,
                context,
                ..
            } => crate::search::grep(
                workspace,
                path,
                pattern,
                glob.as_deref(),
                *ignore_case,
                *context,
                cancel,
            )
            .map(ToolOutput::text),
            Self::Find { path, glob, .. } => {
                crate::search::find(workspace, path, glob, cancel).map(ToolOutput::text)
            }
            Self::Shell {
                command,
                shell: kind,
                timeout,
                ..
            } => shell::run_in(workspace.root(), command, *kind, *timeout, proxy, &[])
                .map(ToolOutput::text),
            Self::Lsp(_) => {
                Err("language-server questions are answered by the core's server".into())
            }
            Self::Exec { .. } | Self::Type { .. } => {
                Err("shell-session calls are answered by the core's server".into())
            }
            Self::Ask { questions } => {
                // Reaching execution means a rule allowed it without asking:
                // each question's answer is its default, else its first option.
                Ok(ToolOutput::text(answered(questions, |question| {
                    question
                        .default
                        .clone()
                        .or_else(|| question.options.first().cloned())
                        .unwrap_or_else(|| "allowed".to_owned())
                })))
            }
        }
    }
}

fn load(path: &Path) -> Result<String, String> {
    let size = std::fs::metadata(path).map_err(describe)?.len();
    if size > MAX_FILE_BYTES {
        return Err(format!(
            "file is {size} bytes, over the {MAX_FILE_BYTES}-byte limit; locate what you need with file_search or extract it with a shell command"
        ));
    }
    crate::text::read(path).map(|(text, _)| text)
}

/// Says so when a file is not plain UTF-8, so the model knows edits keep its encoding.
fn encoding_note(path: &Path) -> String {
    match crate::text::encoding_of(path) {
        crate::text::TextEncoding::Utf8 => String::new(),
        other => format!(
            "… encoding: {} (decoded for you; changes are written back in the same encoding)\n",
            other.label()
        ),
    }
}

/// Only a complete, losslessly editable file may authorize a whole-file save.
fn preview_text(text: &str, count: usize, source_file: bool) -> ToolOutput {
    let mut end = text
        .split_inclusive('\n')
        .take(count)
        .map(str::len)
        .sum::<usize>()
        .min(MAX_READ_BYTES as usize);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let shown = &text[..end];
    let complete = shown.len() == text.len();
    let normalized = shown.replace("\r\n", "\n");
    let mut preview = json!({
        "text": normalized,
        "complete": complete,
        "totalLines": text.lines().count(),
    });
    // A textarea normalizes newlines. A mixed or bare-CR file cannot round-trip there.
    if source_file
        && complete
        && !normalized.contains(['\0', '\r'])
        && (!text.contains('\r') || normalized.replace('\n', "\r\n") == text)
    {
        preview["tag"] = json!(edit::tag(text));
    }
    ToolOutput::text(preview.to_string())
}

fn read(
    path: &Path,
    relative: &str,
    first: usize,
    count: usize,
    preview: bool,
) -> Result<ToolOutput, String> {
    if preview && first != 1 {
        return Err("a preview must start at the first line".into());
    }
    if let Some(image) = read_image(path, relative)? {
        return Ok(image);
    }
    if let Some(extracted) = crate::documents::extract(path)? {
        if preview {
            return Ok(preview_text(&extracted.text, count, false));
        }
        // Extracted text is not the file: no version tag, so the result cannot
        // anchor a file_edit that would write text into the binary.
        let total = extracted.text.lines().count();
        let last = (first + count - 1).min(total.max(first));
        let mut output = format!("{relative} — {}, extracted text\n", extracted.kind);
        output.push_str(&edit::numbered(&extracted.text, first, count));
        if total > last {
            output.push_str(&format!("… showing lines {first}-{last} of {total}\n"));
        }
        let images = extracted
            .images
            .into_iter()
            .map(|image| ToolImage {
                media_type: image.media_type,
                data: crate::base64::encode(&image.bytes),
            })
            .collect();
        return Ok(ToolOutput {
            content: output,
            images,
        });
    }
    // A file of any size may be read; only the window asked for is returned,
    // and a window of overlong lines is cut where it would overflow a reply.
    let content = load(path)?;
    if preview {
        return Ok(preview_text(&content, count, true));
    }
    let total = content.lines().count();
    let last = (first + count - 1).min(total);
    let header = format!(
        "{}
",
        edit::header(relative, &content)
    );
    let window = edit::numbered(&content, first, count);
    let mut output = header.clone();
    if header.len() + window.len() <= MAX_READ_BYTES as usize {
        output.push_str(&window);
    } else {
        let mut bytes = header.len();
        for (index, line) in content
            .lines()
            .enumerate()
            .skip(first.saturating_sub(1))
            .take(count)
        {
            let next = bytes + line.len() + 16;
            if next as u64 > MAX_READ_BYTES {
                output.push_str(&format!(
                    "… window stopped at line {}: the reply would exceed {MAX_READ_BYTES} bytes; ask for fewer lines or search instead
",
                    index + 1
                ));
                break;
            }
            output.push_str(&format!(
                "{}: {line}
",
                index + 1
            ));
            bytes = next;
        }
    }
    output.push_str(&encoding_note(path));
    if first > 1 || last < total {
        output.push_str(&format!(
            "… showing lines {first}-{last} of {total}
"
        ));
    }
    Ok(ToolOutput::text(output))
}

/// The image media type a path's extension claims, limited to what both model protocols accept.
fn claimed_image_type(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

/// The bytes each claimed format must start with. A renamed arbitrary binary is left to the text reader's refusal.
fn image_type_matches(media_type: &str, bytes: &[u8]) -> bool {
    match media_type {
        "image/png" => bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]),
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

/// Reads a supported image whole when it really is one; `None` leaves the path to the text reader.
fn read_image(path: &Path, relative: &str) -> Result<Option<ToolOutput>, String> {
    let Some(media_type) = claimed_image_type(path) else {
        return Ok(None);
    };
    let size = std::fs::metadata(path).map_err(describe)?.len();
    if size > MAX_IMAGE_BYTES {
        return Err(format!(
            "image is {size} bytes, over the {MAX_IMAGE_BYTES}-byte image input limit; resize or convert it with a shell command first"
        ));
    }
    let bytes = std::fs::read(path).map_err(describe)?;
    if !image_type_matches(media_type, &bytes) {
        return Ok(None);
    }
    let data = crate::base64::encode(&bytes);
    Ok(Some(ToolOutput {
        content: format!(
            "{relative} — {media_type}, {size} bytes. The image is attached to this tool result."
        ),
        images: vec![ToolImage { media_type, data }],
    }))
}

fn edit_file(
    workspace: &Workspace,
    path: &Path,
    relative: &str,
    tag: &str,
    edits: &[FileEdit],
) -> Result<String, String> {
    let original = load(path)?;
    let current = edit::tag(&original);
    if tag != current {
        return Err(format!(
            "the file is not the version you read (it is now #{current}); read it again and redo the edit against the new line numbers"
        ));
    }
    let updated = if edits.iter().all(|one| matches!(one, FileEdit::Lines(_))) {
        let lines = edits
            .iter()
            .map(|one| match one {
                FileEdit::Lines(lines) => lines.clone(),
                FileEdit::Match { .. } => unreachable!(),
            })
            .collect::<Vec<_>>();
        edit::apply(&original, &lines)?
    } else {
        edit::apply_ordered(&original, edits)?
    };
    crate::text::write_confined(workspace, path, &updated, crate::text::encoding_of(path))?;
    Ok(format!(
        "{} — {} edit(s) applied, {} lines now",
        edit::header(relative, &updated),
        edits.len(),
        updated.lines().count()
    ))
}

fn list(workspace: &Workspace, path: &Path) -> Result<String, String> {
    let mut names = Vec::new();
    for entry in std::fs::read_dir(path).map_err(describe)? {
        let entry = entry.map_err(describe)?;
        let mut name = entry.file_name().to_string_lossy().into_owned();
        // A path configured as hidden is not there as far as the agent can tell.
        // `inside` names the entry relative to its own root, so the hidden set
        // applies by shape under linked directories too (ADR 0091).
        if crate::rules::hidden(workspace.root(), &workspace.inside(&entry.path())) {
            continue;
        }
        if entry.file_type().map_err(describe)?.is_dir() {
            name.push('/');
        }
        names.push(name);
    }
    names.sort();
    let total = names.len();
    names.truncate(MAX_LIST_ENTRIES);
    let mut output = names.join("\n");
    if total > MAX_LIST_ENTRIES {
        output.push_str(&format!("\n… {} more entries", total - MAX_LIST_ENTRIES));
    }
    Ok(output)
}

fn write(
    workspace: &Workspace,
    path: &Path,
    relative: &str,
    content: &str,
    tag: Option<&str>,
) -> Result<String, String> {
    // Overwriting what exists is only allowed against the version it was read
    // as, so a blind write cannot clobber a file nobody looked at; a file that
    // is not readable text at all is never overwritten.
    let existing = match crate::text::read(path) {
        Ok(existing) => Some(existing),
        Err(error) => {
            if path.exists() {
                return Err(format!(
                    "{relative} exists but is not readable text ({error}); refusing to overwrite it"
                ));
            }
            if tag.is_some() {
                return Err(format!(
                    "{relative} no longer exists; refusing to recreate it"
                ));
            }
            if let Some(parent) = path.parent() {
                crate::securefs::create_dirs_confined(workspace, parent)?;
            }
            None
        }
    };
    if let Some((text, _)) = &existing {
        let current = edit::tag(text);
        if tag != Some(current.as_str()) {
            return Err(if tag.is_none() {
                format!(
                    "{relative} already exists; read it first and pass its #{current} as \"tag\" to overwrite it"
                )
            } else {
                format!(
                    "the file is not the version you read (it is now #{current}); read it again before overwriting"
                )
            });
        }
    }
    // Replacing an existing file keeps its line-ending style so the result is
    // not a mix; a new file gets exactly what was asked for.
    // An existing file keeps its encoding too: a GBK file stays GBK.
    let content = match &existing {
        Some((text, _)) if text.contains("\r\n") && !content.contains("\r\n") => {
            content.replace('\n', "\r\n")
        }
        _ => content.to_owned(),
    };
    let encoding = existing.map_or(crate::text::TextEncoding::Utf8, |(_, encoding)| encoding);
    crate::text::write_confined(workspace, path, &content, encoding)?;
    Ok(format!(
        "{} — wrote {} bytes",
        edit::header(relative, &content),
        content.len()
    ))
}

fn delete_file(workspace: &Workspace, path: &Path, relative: &str) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(describe)?;
    if meta.is_dir() {
        return Err(format!(
            "{relative} is a directory; file_delete only removes files"
        ));
    }
    crate::securefs::remove_confined(workspace, path)?;
    Ok(format!("{relative} — deleted"))
}

fn describe(error: std::io::Error) -> String {
    error.to_string()
}
