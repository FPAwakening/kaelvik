//! Changes worked out by a language server: renaming a symbol across the
//! project and applying a code action (a quick fix, organising imports, an
//! extract-function refactoring).
//!
//! The server only proposes. Its answer (a `WorkspaceEdit`) is turned here
//! into the full new text of every file it touches, and nothing is written:
//! the core then puts each file through the same path checks, rules and
//! confirmation as `file_edit`, shows the person the diff of all of them, and
//! writes them itself. A server is never allowed to change files on its own
//! (`workspace/applyEdit` is refused), so an action that only runs a server
//! command is listed but cannot be applied.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::{
    column_of, normal_uri, position, uri_to_path, Client, Query, Spec, Tool, READY_TIMEOUT,
    REQUEST_TIMEOUT,
};

/// At most this many actions are listed for one position.
const MAX_ACTIONS: usize = 40;
/// A rename or action touching more files than this is refused as unreviewable.
pub const MAX_FILES: usize = 200;

/// One file as the change would leave it.
#[derive(Debug, Clone)]
pub struct PlannedFile {
    /// The real path, inside the workspace.
    pub path: PathBuf,
    pub before: String,
    pub after: String,
}

/// Everything one rename or code action would change.
#[derive(Debug, Clone)]
pub struct PlannedEdit {
    /// What it is, in a line: "rename `add` to `sum`", "code action “Add import”".
    pub summary: String,
    pub files: Vec<PlannedFile>,
    /// Said alongside the result: what was left out (a server command not run).
    pub note: Option<String>,
}

pub enum Plan {
    /// code_action without "apply": the actions on offer, as text.
    Listing(String),
    Edit(PlannedEdit),
}

/// What the client tells servers it can take, so their edits come in a form this module applies.
pub fn capabilities() -> (Value, Value) {
    let workspace = json!({
        "documentChanges": true,
        // Creating, renaming or deleting files is not something these tools do.
        "resourceOperations": [],
        "failureHandling": "abort"
    });
    let text_document = json!({
        "rename": { "prepareSupport": false },
        "codeAction": {
            "codeActionLiteralSupport": {
                "codeActionKind": {
                    "valueSet": [
                        "", "quickfix", "refactor", "refactor.extract", "refactor.inline",
                        "refactor.rewrite", "source", "source.organizeImports", "source.fixAll"
                    ]
                }
            },
            "isPreferredSupport": true,
            "disabledSupport": true,
            "dataSupport": true,
            "resolveSupport": { "properties": ["edit"] }
        }
    });
    (workspace, text_document)
}

fn provides(client: &Client, capability: &str) -> bool {
    client
        .capabilities
        .get(capability)
        .is_some_and(|provider| !provider.is_null() && provider != &Value::Bool(false))
}

/// The identifier at a 0-based UTF-16 position, for saying what is renamed.
fn identifier_at(text: &str, line: usize, character: usize) -> Option<String> {
    let content = text.split('\n').nth(line)?.trim_end_matches('\r');
    let column = column_of(content, character);
    let chars: Vec<char> = content.chars().collect();
    let is_word = |c: char| c.is_alphanumeric() || c == '_' || c == '$';
    let at = column.saturating_sub(1).min(chars.len());
    let mut start = at;
    while start > 0 && is_word(chars[start - 1]) {
        start -= 1;
    }
    let mut end = at;
    while end < chars.len() && is_word(chars[end]) {
        end += 1;
    }
    (start < end).then(|| chars[start..end].iter().collect())
}

pub(super) fn plan(
    client: &mut Client,
    query: &Query,
    spec: &Spec,
    root: &Path,
) -> Result<Plan, String> {
    client.refresh_open()?;
    let path = query.path.as_deref().ok_or("this needs a path")?;
    let (uri, text, _) = client.sync(path, spec)?;
    client.settle(READY_TIMEOUT)?;
    match query.tool {
        Tool::Rename => rename(client, query, &uri, &text, root).map(Plan::Edit),
        Tool::CodeAction => code_action(client, query, &uri, &text, root),
        _ => Err("not a change a language server works out".into()),
    }
}

fn rename(
    client: &mut Client,
    query: &Query,
    uri: &str,
    text: &str,
    root: &Path,
) -> Result<PlannedEdit, String> {
    if !provides(client, "renameProvider") {
        return Err("This language server does not offer renaming. Use find_references and file_edit instead.".into());
    }
    let new_name = query
        .new_name
        .as_deref()
        .ok_or("rename_symbol needs \"new_name\"")?;
    let (line, character) = position(text, query)?;
    let old = query
        .symbol
        .clone()
        .or_else(|| identifier_at(text, line, character))
        .unwrap_or_else(|| "the symbol".into());
    let at = format!("{}:{}", query.relative, line + 1);
    let answer = client.request(
        "textDocument/rename",
        json!({
            "textDocument": { "uri": uri },
            "position": { "line": line, "character": character },
            "newName": new_name
        }),
        REQUEST_TIMEOUT,
    )?;
    if answer.is_null() {
        return Err(format!(
            "The language server found nothing it can rename at {at} (`{old}`). Check the position with file_read."
        ));
    }
    let files = workspace_edit(client, &answer, root)?;
    if files.is_empty() {
        return Err(format!(
            "Renaming `{old}` at {at} to `{new_name}` changes nothing."
        ));
    }
    Ok(PlannedEdit {
        summary: format!("rename `{old}` ({at}) to `{new_name}`"),
        files,
        note: None,
    })
}

/// The range a code action is asked for: the symbol, the given column, or whole lines.
fn action_range(text: &str, query: &Query) -> Result<Value, String> {
    let lines: Vec<&str> = text
        .split('\n')
        .map(|line| line.trim_end_matches('\r'))
        .collect();
    let (line, character) = position(text, query)?;
    let last = query
        .end_line
        .map_or(line, |end| end.saturating_sub(1))
        .max(line);
    if last >= lines.len() {
        return Err(format!(
            "{} has {} lines; there is no line {}",
            query.relative,
            lines.len(),
            last + 1
        ));
    }
    let (start, end) = match (&query.symbol, query.column, query.end_line) {
        // A symbol: just that name, where quick fixes for it are offered.
        (Some(symbol), _, None) => (
            character,
            character + symbol.chars().map(char::len_utf16).sum::<usize>(),
        ),
        (None, Some(_), None) => (character, character),
        // Whole lines, for refactorings of a block and fixes anywhere on the line.
        _ => (0, lines[last].chars().map(char::len_utf16).sum()),
    };
    Ok(json!({
        "start": { "line": line, "character": start },
        "end": { "line": last, "character": end }
    }))
}

fn overlaps(range: &Value, item: &Value) -> bool {
    let at = |value: &Value, pointer: &str| {
        (
            value
                .pointer(&format!("{pointer}/line"))
                .and_then(Value::as_u64)
                .unwrap_or(0),
            value
                .pointer(&format!("{pointer}/character"))
                .and_then(Value::as_u64)
                .unwrap_or(0),
        )
    };
    let (start, end) = (at(range, "/start"), at(range, "/end"));
    let (from, to) = (at(item, "/range/start"), at(item, "/range/end"));
    // Line-level: a fix for a problem on the same lines is what the agent wants.
    from.0 <= end.0 && to.0 >= start.0
}

fn title_of(action: &Value) -> String {
    action
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("(untitled)")
        .lines()
        .next()
        .unwrap_or_default()
        .chars()
        .take(200)
        .collect()
}

/// A bare `Command` (the older form) rather than a `CodeAction`.
fn is_command(action: &Value) -> bool {
    action.get("command").is_some_and(Value::is_string)
}

/// The edit carried by a command that only asks the client to apply it
/// (typescript-language-server sends its quick fixes as
/// `_typescript.applyWorkspaceEdit` with the edit as the argument). Nothing
/// runs in the server for these, so the edit is taken as the action's own.
fn edit_in_command(command: &Value) -> Option<Value> {
    let name = command.get("command")?.as_str()?;
    if !name.ends_with("applyWorkspaceEdit") {
        return None;
    }
    let edit = command.get("arguments")?.as_array()?.first()?;
    (edit.get("changes").is_some() || edit.get("documentChanges").is_some()).then(|| edit.clone())
}

/// The action's edit, wherever the server put it.
fn edit_of(action: &Value) -> Option<Value> {
    if let Some(edit) = action.get("edit").filter(|edit| !edit.is_null()) {
        return Some(edit.clone());
    }
    if is_command(action) {
        return edit_in_command(action);
    }
    action.get("command").and_then(edit_in_command)
}

/// Whether applying the action would need a server command to run.
fn command_only(action: &Value) -> bool {
    edit_of(action).is_none() && action.get("data").is_none() && action.get("command").is_some()
}

fn code_action(
    client: &mut Client,
    query: &Query,
    uri: &str,
    text: &str,
    root: &Path,
) -> Result<Plan, String> {
    if !provides(client, "codeActionProvider") {
        return Err("This language server does not offer code actions.".into());
    }
    let range = action_range(text, query)?;
    // Quick fixes are offered for the problems the server reported; give it a moment to report them.
    if !client.diagnostics.contains_key(uri) {
        let _ = client.await_diagnostics(uri, 0, std::time::Duration::from_secs(3));
    }
    let diagnostics: Vec<Value> = client
        .current(uri)
        .into_iter()
        .filter(|item| overlaps(&range, item))
        .collect();
    let mut context = json!({ "diagnostics": diagnostics, "triggerKind": 1 });
    if let Some(only) = &query.only {
        context["only"] = json!([only]);
    }
    let answer = client.request(
        "textDocument/codeAction",
        json!({ "textDocument": { "uri": uri }, "range": range, "context": context }),
        REQUEST_TIMEOUT,
    )?;
    let offered = answer.as_array().cloned().unwrap_or_default();
    // Actions the server says are not available here only clutter the list.
    let unavailable = offered
        .iter()
        .filter(|action| action.get("disabled").is_some())
        .count();
    let actions: Vec<Value> = offered
        .into_iter()
        .filter(|action| action.get("disabled").is_none())
        .take(MAX_ACTIONS)
        .collect();
    let line = range
        .pointer("/start/line")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        + 1;
    let at = format!("{}:{line}", query.relative);
    if actions.is_empty() {
        return Err(format!(
            "The language server offers no code actions at {at}{}.",
            query
                .only
                .as_deref()
                .map(|only| format!(" of kind {only}"))
                .unwrap_or_default()
        ));
    }
    let Some(choice) = &query.apply else {
        let listed: Vec<String> = actions
            .iter()
            .enumerate()
            .map(|(index, action)| {
                let mut line = format!("{}. {}", index + 1, title_of(action));
                if let Some(kind) = action.get("kind").and_then(Value::as_str) {
                    line.push_str(&format!(" [{kind}]"));
                }
                if action.get("isPreferred") == Some(&Value::Bool(true)) {
                    line.push_str(" (preferred)");
                }
                if command_only(action) {
                    line.push_str(" — only runs a server command; cannot be applied");
                }
                line
            })
            .collect();
        return Ok(Plan::Listing(format!(
            "Code actions at {at}:\n{}{}\nTo apply one, call code_action again with the same position and \"apply\": its number or exact title. The change is shown for approval like any file edit.",
            listed.join("\n"),
            if unavailable > 0 {
                format!("\n({unavailable} more the server says are not available here)")
            } else {
                String::new()
            }
        )));
    };
    let picked = match choice.parse::<usize>() {
        Ok(number) if number >= 1 && number <= actions.len() => Some(actions[number - 1].clone()),
        _ => actions
            .iter()
            .find(|action| title_of(action).eq_ignore_ascii_case(choice.trim()))
            .cloned(),
    };
    let Some(mut action) = picked else {
        let titles: Vec<String> = actions
            .iter()
            .enumerate()
            .map(|(index, action)| format!("{}. {}", index + 1, title_of(action)))
            .collect();
        return Err(format!(
            "No code action \"{choice}\" at {at}. On offer:\n{}",
            titles.join("\n")
        ));
    };
    let title = title_of(&action);
    let resolvable = client
        .capabilities
        .pointer("/codeActionProvider/resolveProvider")
        == Some(&Value::Bool(true));
    if edit_of(&action).is_none() && !is_command(&action) && resolvable {
        action = client.request("codeAction/resolve", action, REQUEST_TIMEOUT)?;
    }
    let Some(edit) = edit_of(&action) else {
        return Err(format!(
            "“{title}” only runs a command inside the language server, which would change files without kaelvik's checks; it is not applied. Make the change with file_edit instead."
        ));
    };
    let files = workspace_edit(client, &edit, root)?;
    if files.is_empty() {
        return Err(format!("“{title}” changes nothing."));
    }
    // A command beside a real edit is a follow-up step, which is not run.
    let has_edit = action.get("edit").is_some_and(|edit| !edit.is_null());
    let follow_up = action
        .get("command")
        .is_some_and(|command| !command.is_null() && edit_in_command(command).is_none());
    let note = (has_edit && follow_up).then(|| {
        "Its follow-up language-server command was not run; only its edit was applied.".to_owned()
    });
    Ok(Plan::Edit(PlannedEdit {
        summary: format!("code action “{title}” at {at}"),
        files,
        note,
    }))
}

/// Per document URI: the version the edits were made against (when the server says) and the edits.
type DocumentEdits = BTreeMap<String, (Option<i64>, Vec<Value>)>;

/// The edits a `WorkspaceEdit` makes, per document, with the version it was made against.
fn text_edits(edit: &Value) -> Result<DocumentEdits, String> {
    let mut by_uri = DocumentEdits::new();
    if let Some(changes) = edit.get("documentChanges").and_then(Value::as_array) {
        for change in changes {
            if change.get("kind").is_some() {
                return Err("The change would also create, rename or delete files, which these tools do not do. Make it with file_write and file_delete instead.".into());
            }
            let uri = change
                .pointer("/textDocument/uri")
                .and_then(Value::as_str)
                .ok_or("the language server sent a malformed edit")?;
            let version = change
                .pointer("/textDocument/version")
                .and_then(Value::as_i64);
            let entry = by_uri
                .entry(normal_uri(uri))
                .or_insert((version, Vec::new()));
            entry.1.extend(
                change
                    .get("edits")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default(),
            );
        }
    } else if let Some(changes) = edit.get("changes").and_then(Value::as_object) {
        for (uri, edits) in changes {
            by_uri
                .entry(normal_uri(uri))
                .or_insert((None, Vec::new()))
                .1
                .extend(edits.as_array().cloned().unwrap_or_default());
        }
    }
    Ok(by_uri)
}

/// Every file the edit changes, as it would read afterwards. Files outside
/// the workspace, or that changed since the server looked, refuse the lot.
fn workspace_edit(
    client: &mut Client,
    edit: &Value,
    root: &Path,
) -> Result<Vec<PlannedFile>, String> {
    let by_uri = text_edits(edit)?;
    if by_uri.len() > MAX_FILES {
        return Err(format!(
            "The change touches {} files, more than the {MAX_FILES} that can be reviewed at once; narrow it.",
            by_uri.len()
        ));
    }
    let mut files = Vec::new();
    for (uri, (version, edits)) in by_uri {
        let path =
            uri_to_path(&uri).ok_or("the language server named a file that is not on disk")?;
        let real = path.canonicalize().map_err(|_| {
            format!(
                "the language server named {}, which does not exist",
                path.display()
            )
        })?;
        if !real.starts_with(root) {
            return Err(format!(
                "The change reaches outside the workspace ({}); it is not applied.",
                path.display()
            ));
        }
        let (before, _) = crate::text::read(&real)?;
        if let (Some(theirs), Some(document)) = (version, client.documents.get(&uri)) {
            if document.version != theirs || document.text != before {
                return Err("A file changed while the language server worked out the change; call the tool again.".into());
            }
        }
        let after = apply_text_edits(&before, &edits)?;
        if after != before {
            files.push(PlannedFile {
                path: real,
                before,
                after,
            });
        }
    }
    Ok(files)
}

/// Byte offset of a 0-based line and UTF-16 character; a character past the
/// end of the line means its end, as the protocol says.
fn offset_of(text: &str, line: usize, character: usize) -> Result<usize, String> {
    let mut start = 0;
    for _ in 0..line {
        match text[start..].find('\n') {
            Some(at) => start += at + 1,
            None => {
                return Err(format!(
                    "the language server's edit names line {}, past the end of the file",
                    line + 1
                ))
            }
        }
    }
    let rest = &text[start..];
    let end = rest.find('\n').unwrap_or(rest.len());
    let content = rest[..end].strip_suffix('\r').unwrap_or(&rest[..end]);
    let mut units = 0;
    for (byte, c) in content.char_indices() {
        if units >= character {
            return Ok(start + byte);
        }
        units += c.len_utf16();
    }
    Ok(start + content.len())
}

/// Applies LSP `TextEdit`s, all addressed to the original text, as the protocol requires.
pub fn apply_text_edits(text: &str, edits: &[Value]) -> Result<String, String> {
    let ending = crate::edit::ending_of(text).to_owned();
    let mut spans = Vec::new();
    for (index, edit) in edits.iter().enumerate() {
        let number = |pointer: &str| {
            edit.pointer(pointer)
                .and_then(Value::as_u64)
                .map(|value| value as usize)
                .ok_or("the language server sent a malformed edit")
        };
        let start = offset_of(
            text,
            number("/range/start/line")?,
            number("/range/start/character")?,
        )?;
        let end = offset_of(
            text,
            number("/range/end/line")?,
            number("/range/end/character")?,
        )?;
        if end < start {
            return Err("the language server sent an edit that ends before it starts".into());
        }
        let new_text = edit
            .get("newText")
            .and_then(Value::as_str)
            .ok_or("the language server sent a malformed edit")?;
        // Inserted lines take the file's own line endings.
        let new_text = if new_text.contains('\n') {
            crate::edit::in_ending(new_text, &ending)
        } else {
            new_text.to_owned()
        };
        spans.push((start, end, index, new_text));
    }
    // Same start: the order given (insertions at one point keep their order).
    spans.sort_by_key(|(start, end, index, _)| (*start, *end, *index));
    for pair in spans.windows(2) {
        if pair[1].0 < pair[0].1 {
            return Err(
                "the language server sent overlapping edits; the change is not applied".into(),
            );
        }
    }
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for (start, end, _, new_text) in &spans {
        out.push_str(&text[at..*start]);
        out.push_str(new_text);
        at = *end;
    }
    out.push_str(&text[at..]);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edit(start: (u64, u64), end: (u64, u64), text: &str) -> Value {
        json!({
            "range": {
                "start": { "line": start.0, "character": start.1 },
                "end": { "line": end.0, "character": end.1 }
            },
            "newText": text
        })
    }

    #[test]
    fn applies_edits_against_the_original_text_in_any_order() {
        let text = "let add = 1;\nconsole.log(add, add);\n";
        let edits = [
            edit((1, 17), (1, 20), "sum"),
            edit((0, 4), (0, 7), "sum"),
            edit((1, 12), (1, 15), "sum"),
        ];
        assert_eq!(
            apply_text_edits(text, &edits).unwrap(),
            "let sum = 1;\nconsole.log(sum, sum);\n"
        );
    }

    #[test]
    fn counts_columns_in_utf16_and_keeps_crlf() {
        // "你" is one UTF-16 unit, "😀" two.
        let text = "a😀你 = x;\r\nb\r\n";
        let edits = [edit((0, 3), (0, 4), "y"), edit((1, 1), (1, 1), "\nc")];
        assert_eq!(
            apply_text_edits(text, &edits).unwrap(),
            "a😀y = x;\r\nb\r\nc\r\n"
        );
    }

    #[test]
    fn a_character_past_the_line_end_means_the_end_and_insertions_keep_order() {
        let text = "one\ntwo\n";
        let edits = [
            edit((0, 99), (0, 99), "!"),
            edit((2, 0), (2, 0), "three\n"),
            edit((2, 0), (2, 0), "four\n"),
        ];
        assert_eq!(
            apply_text_edits(text, &edits).unwrap(),
            "one!\ntwo\nthree\nfour\n"
        );
    }

    #[test]
    fn refuses_overlapping_or_out_of_range_edits() {
        let text = "abcdef\n";
        let overlapping = [edit((0, 1), (0, 4), "x"), edit((0, 3), (0, 5), "y")];
        assert!(apply_text_edits(text, &overlapping)
            .unwrap_err()
            .contains("overlapping"));
        let past = [edit((5, 0), (5, 1), "x")];
        assert!(apply_text_edits(text, &past)
            .unwrap_err()
            .contains("past the end"));
    }

    #[test]
    fn reads_both_edit_shapes_and_refuses_file_operations() {
        let changes = json!({ "changes": { "file:///tmp/a.ts": [edit((0, 0), (0, 1), "x")] } });
        let parsed = text_edits(&changes).unwrap();
        assert_eq!(parsed.len(), 1);
        let versioned = json!({ "documentChanges": [
            { "textDocument": { "uri": "file:///tmp/a.ts", "version": 3 }, "edits": [edit((0, 0), (0, 1), "x")] }
        ] });
        let parsed = text_edits(&versioned).unwrap();
        assert_eq!(parsed.values().next().unwrap().0, Some(3));
        let creates =
            json!({ "documentChanges": [ { "kind": "create", "uri": "file:///tmp/b.ts" } ] });
        assert!(text_edits(&creates)
            .unwrap_err()
            .contains("create, rename or delete"));
    }

    #[test]
    fn names_the_identifier_under_a_position() {
        assert_eq!(
            identifier_at("const total = add(1);", 0, 15).as_deref(),
            Some("add")
        );
        assert_eq!(identifier_at("  x", 0, 0), None);
    }
}

#[cfg(test)]
mod command_tests {
    use super::*;

    #[test]
    fn an_edit_wrapped_in_an_apply_command_is_the_actions_edit() {
        let edit = json!({ "documentChanges": [] });
        let typescript = json!({
            "title": "Add import",
            "kind": "quickfix",
            "command": { "title": "Add import", "command": "_typescript.applyWorkspaceEdit", "arguments": [edit] }
        });
        assert_eq!(edit_of(&typescript), Some(json!({ "documentChanges": [] })));
        assert!(!command_only(&typescript));
        let refactor = json!({
            "title": "Move to a new file",
            "command": { "title": "Move", "command": "_typescript.applyRefactoring", "arguments": [{}] }
        });
        assert_eq!(edit_of(&refactor), None);
        assert!(command_only(&refactor));
        let bare = json!({ "title": "Run", "command": "fake.run" });
        assert!(command_only(&bare));
    }
}
