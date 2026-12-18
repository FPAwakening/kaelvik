use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

use super::client::{normal_uri, Client};
use super::edit;
use super::fmt::{
    describe_diagnostic, hover_text, imports, locations, place, severity, SYMBOL_KINDS,
};
use super::spec::Spec;
use super::wire::{column_of, path_to_uri, utf16_of, word_in};
use super::{MAX_LISTED, READY_TIMEOUT, REQUEST_TIMEOUT};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tool {
    Definition,
    References,
    Hover,
    Symbols,
    Diagnostics,
    Rename,
    CodeAction,
}

/// One validated call of a language-server tool; the path is already confined to the workspace.
#[derive(Clone, Debug)]
pub struct Query {
    pub tool: Tool,
    pub path: Option<PathBuf>,
    pub relative: String,
    pub line: Option<usize>,
    pub column: Option<usize>,
    pub symbol: Option<String>,
    pub query: String,
    pub language: Option<String>,
    /// For diagnostics: also list information and hints.
    pub everything: bool,
    /// rename_symbol: the name to give the symbol.
    pub new_name: Option<String>,
    /// code_action: the last line of the range (1-based), for an action on a block.
    pub end_line: Option<usize>,
    /// code_action: only actions of this kind (quickfix, refactor, source.organizeImports…).
    pub only: Option<String>,
    /// code_action: which offered action to apply, by number or exact title.
    pub apply: Option<String>,
}

impl Query {
    pub fn parse(
        name: &str,
        arguments: &Value,
        resolve: impl Fn(&str) -> Result<(PathBuf, String), String>,
    ) -> Result<Self, String> {
        let tool = match name {
            "go_to_definition" => Tool::Definition,
            "find_references" => Tool::References,
            "hover" => Tool::Hover,
            "workspace_symbols" => Tool::Symbols,
            "diagnostics" => Tool::Diagnostics,
            "rename_symbol" => Tool::Rename,
            "code_action" => Tool::CodeAction,
            other => return Err(format!("unknown tool \"{other}\"")),
        };
        let text = |key: &str| {
            arguments
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        };
        let number = |key: &str| {
            arguments
                .get(key)
                .and_then(Value::as_u64)
                .filter(|value| *value >= 1)
                .map(|value| value as usize)
        };
        let (path, relative) = match text("path") {
            Some(raw) => {
                let (path, relative) = resolve(&raw)?;
                (Some(path), relative)
            }
            None => (None, String::new()),
        };
        let query = Self {
            tool,
            path,
            relative,
            line: number("line"),
            column: number("column"),
            symbol: text("symbol"),
            query: text("query").unwrap_or_default(),
            language: text("language").map(|language| language.to_ascii_lowercase()),
            everything: arguments
                .get("all")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            new_name: text("new_name"),
            end_line: number("end_line"),
            only: text("only"),
            apply: arguments.get("apply").and_then(|apply| match apply {
                Value::Number(number) => Some(number.to_string()),
                Value::String(text) if !text.trim().is_empty() => Some(text.trim().to_owned()),
                _ => None,
            }),
        };
        match tool {
            Tool::Rename => {
                if query.path.is_none() || (query.line.is_none() && query.symbol.is_none()) {
                    return Err("rename_symbol needs \"path\", a position (\"line\" with \"column\" or \"symbol\", or just \"symbol\") and \"new_name\"".into());
                }
                let Some(new_name) = &query.new_name else {
                    return Err("rename_symbol needs \"new_name\": what to call the symbol".into());
                };
                if new_name.chars().count() > 200
                    || new_name
                        .chars()
                        .any(|c| c.is_whitespace() || c.is_control())
                {
                    return Err("new_name must be one identifier: no spaces or line breaks, at most 200 characters".into());
                }
            }
            Tool::CodeAction => {
                if query.path.is_none() || (query.line.is_none() && query.symbol.is_none()) {
                    return Err("code_action needs \"path\" and a position (\"line\", optionally with \"column\" or \"end_line\", or \"symbol\")".into());
                }
            }
            Tool::Definition | Tool::References | Tool::Hover => {
                if query.path.is_none() {
                    return Err(format!("{name} needs \"path\" and a position (\"line\" with \"column\" or \"symbol\")"));
                }
                if query.line.is_none() && query.symbol.is_none() {
                    return Err(format!("{name} needs \"line\" (with \"column\" or \"symbol\"), or at least \"symbol\""));
                }
            }
            Tool::Symbols if query.query.is_empty() => {
                return Err(
                    "workspace_symbols needs a \"query\": part of the name to look for".into(),
                );
            }
            _ => {}
        }
        Ok(query)
    }

    /// Whether the call would change files (and so goes through write checks and approval).
    pub fn changes_files(&self) -> bool {
        match self.tool {
            Tool::Rename => true,
            Tool::CodeAction => self.apply.is_some(),
            _ => false,
        }
    }

    /// What the call is about, for approval prompts and the audit log.
    pub fn target(&self) -> &str {
        if self.relative.is_empty() {
            &self.query
        } else {
            &self.relative
        }
    }
}

pub fn definitions() -> Value {
    let path = json!({ "type": "string", "description": "Path relative to the workspace root." });
    let line = json!({ "type": "integer", "minimum": 1, "description": "1-based line number, as file_read shows it." });
    let column = json!({ "type": "integer", "minimum": 1, "description": "1-based character column on that line. Optional when symbol is given." });
    let symbol = json!({ "type": "string", "description": "The identifier to look up. With line, it is found on that line; alone, its first whole-word occurrence in the file is used." });
    let position = json!({ "path": path, "line": line, "column": column, "symbol": symbol });
    json!([
        {
            "name": "go_to_definition",
            "description": "Find where the symbol at a position is defined, using the project's language server (TypeScript/JavaScript, Python, Rust, Go, Java). Precise where file_search would guess: it follows imports, re-exports, methods and types. Returns path:line:column with the defining line.",
            "parameters": { "type": "object", "properties": position, "required": ["path"] }
        },
        {
            "name": "find_references",
            "description": "List every place the symbol at a position is used, including its definition, using the project's language server. Use it before renaming or changing a function's signature to see what else must change.",
            "parameters": { "type": "object", "properties": position, "required": ["path"] }
        },
        {
            "name": "hover",
            "description": "Show the type, signature and documentation of the symbol at a position, as the language server sees it: inferred types, parameter types, return types.",
            "parameters": { "type": "object", "properties": position, "required": ["path"] }
        },
        {
            "name": "workspace_symbols",
            "description": "Search the project's classes, functions, methods, types and constants by name through the language server. Returns kind, name and path:line.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "All or part of the name." },
                    "language": { "type": "string", "description": "typescript, python, rust, go or java. Omit to use the project's main language." }
                },
                "required": ["query"]
            }
        },
        {
            "name": "diagnostics",
            "description": "Compiler and type-checker problems (errors and warnings) from the language server. With path: that file as it is now. Without: every problem the running language servers currently report. File edits already attach the problems they introduce; use this to check a file you did not edit or to see the whole list.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": path,
                    "language": { "type": "string", "description": "Only this language's server, when no path is given." },
                    "all": { "type": "boolean", "description": "Include information and hints too, not only errors and warnings." }
                }
            }
        },
        {
            "name": "rename_symbol",
            "description": "Rename a symbol (variable, function, method, class, type, field) everywhere it is used, through the project's language server, which follows imports and scopes where a text replace would not. Give the position like go_to_definition and the new name. Nothing is written until the whole change (every file it touches) passes the same checks and approval as file_edit; the result lists each file with its new tag and the diff.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": path, "line": line, "column": column, "symbol": symbol,
                    "new_name": { "type": "string", "description": "The new identifier." }
                },
                "required": ["path", "new_name"]
            }
        },
        {
            "name": "code_action",
            "description": "The language server's quick fixes and refactorings at a position: add a missing import, fix a reported problem, organize imports, extract a function, and so on. Without apply, lists what is on offer, numbered. With apply (the number or exact title from that list, at the same position), works out the change and puts it through the same checks and approval as file_edit; the result lists each changed file with its new tag and the diff. Actions that only run a command inside the server are never applied.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": path, "line": line, "column": column, "symbol": symbol,
                    "end_line": { "type": "integer", "minimum": 1, "description": "Last line of a block to act on (an extract refactoring). Omit for one line." },
                    "only": { "type": "string", "description": "Only actions of this kind: quickfix, refactor, refactor.extract, source.organizeImports, source.fixAll…" },
                    "apply": { "type": "string", "description": "Which listed action to apply: its number (\"2\") or exact title." }
                },
                "required": ["path"]
            }
        }
    ])
}

/// Where the symbol a query names is, as a 0-based line and a UTF-16 column.
pub(crate) fn position(text: &str, query: &Query) -> Result<(usize, usize), String> {
    let lines: Vec<&str> = text
        .split('\n')
        .map(|line| line.trim_end_matches('\r'))
        .collect();
    let found = |index: usize, content: &str| -> Result<(usize, usize), String> {
        let column = match (&query.symbol, query.column) {
            (Some(symbol), _) => word_in(content, symbol).ok_or_else(|| {
                let shown: String = content.trim().chars().take(200).collect();
                format!(
                    "`{symbol}` is not on line {} of {}; that line reads: {shown}",
                    index + 1,
                    query.relative
                )
            })?,
            (None, Some(column)) => column,
            (None, None) => content.chars().take_while(|c| c.is_whitespace()).count() + 1,
        };
        Ok((index, utf16_of(content, column)))
    };
    match (query.line, &query.symbol) {
        (Some(line), _) => {
            let content = lines.get(line - 1).ok_or_else(|| {
                format!(
                    "{} has {} lines; there is no line {line}",
                    query.relative,
                    lines.len()
                )
            })?;
            found(line - 1, content)
        }
        (None, Some(symbol)) => lines
            .iter()
            .enumerate()
            .filter(|(_, content)| word_in(content, symbol).is_some())
            // A mention in a comment is not the symbol; prefer a line of code.
            .min_by_key(|(_, content)| commented(content))
            .map_or_else(
                || Err(format!("`{symbol}` does not appear in {}", query.relative)),
                |(index, content)| found(index, content),
            ),
        (None, None) => Err("give a line or a symbol".into()),
    }
}

/// Whether a line is (most likely) a comment rather than code.
pub(crate) fn commented(line: &str) -> bool {
    let line = line.trim_start();
    ["//", "#", "/*", "*", "--", "\"\"\"", "'''"]
        .iter()
        .any(|start| line.starts_with(start))
}

/// Some file of the language, so servers that only answer for open projects have one.
pub(crate) fn sample_file(root: &Path, spec: &Spec) -> Option<PathBuf> {
    let walker = ignore::WalkBuilder::new(root).max_depth(Some(6)).build();
    for entry in walker.flatten().take(20_000) {
        let path = entry.path();
        if path.is_file()
            && path
                .extension()
                .map(|extension| extension.to_string_lossy().to_ascii_lowercase())
                .is_some_and(|extension| spec.extensions.contains(&extension))
        {
            return Some(path.to_path_buf());
        }
    }
    None
}

pub(crate) fn answer(
    client: &mut Client,
    query: &Query,
    spec: &Spec,
    root: &Path,
) -> Result<String, String> {
    client.refresh_open()?;
    let positioned = |client: &mut Client| -> Result<(Value, String), String> {
        let path = query.path.as_deref().ok_or("this needs a path")?;
        let (uri, text, _) = client.sync(path, spec)?;
        // Servers load the project when the first file is opened; answers before that are partial.
        client.settle(READY_TIMEOUT)?;
        let (line, character) = position(&text, query)?;
        let lines: Vec<&str> = text.split('\n').collect();
        let content = lines
            .get(line)
            .copied()
            .unwrap_or_default()
            .trim_end_matches('\r');
        let at = format!(
            "{}:{}:{}",
            query.relative,
            line + 1,
            column_of(content, character)
        );
        Ok((
            json!({ "textDocument": { "uri": uri }, "position": { "line": line, "character": character } }),
            at,
        ))
    };
    let listing = |found: Vec<(String, Value)>, with_text: bool| -> (Vec<String>, usize) {
        let mut shown = Vec::new();
        let mut hidden = 0;
        let mut seen = BTreeSet::new();
        for (uri, range) in found {
            match place(root, &uri, &range, with_text) {
                Some(line) => {
                    if seen.insert(line.clone()) {
                        shown.push(line);
                    }
                }
                None => hidden += 1,
            }
        }
        (shown, hidden)
    };
    let hidden_note = |hidden: usize| {
        if hidden > 0 {
            format!("\n({hidden} more in protected paths, not shown)")
        } else {
            String::new()
        }
    };
    match query.tool {
        Tool::Definition => {
            let (params, at) = positioned(client)?;
            let answer =
                client.request("textDocument/definition", params.clone(), REQUEST_TIMEOUT)?;
            let mut found = locations(&answer);
            // Some servers (typescript-language-server) stop at the import that brought a
            // name in; the declaration itself is what the agent wants, so follow it once.
            if !found.is_empty()
                && found.iter().all(|(uri, range)| imports(uri, range))
                && client
                    .capabilities
                    .get("implementationProvider")
                    .is_some_and(|provider| provider != &Value::Bool(false))
            {
                if let Ok(answer) =
                    client.request("textDocument/implementation", params, REQUEST_TIMEOUT)
                {
                    let declared = locations(&answer);
                    if !declared.iter().all(|(uri, range)| imports(uri, range)) {
                        found = declared.into_iter().chain(found).collect();
                    }
                }
            }
            // Otherwise ask again from the name in the import, which servers
            // resolve to the module's declaration.
            if !found.is_empty() && found.iter().all(|(uri, range)| imports(uri, range)) {
                let (uri, range) = found[0].clone();
                if let Some(start) = range.get("start") {
                    let again = json!({ "textDocument": { "uri": uri }, "position": start });
                    if let Ok(answer) =
                        client.request("textDocument/definition", again, REQUEST_TIMEOUT)
                    {
                        let declared: Vec<_> = locations(&answer)
                            .into_iter()
                            .filter(|(uri, range)| !imports(uri, range))
                            .collect();
                        if !declared.is_empty() {
                            found = declared.into_iter().chain(found).collect();
                        }
                    }
                }
            }
            let (shown, hidden) = listing(found, true);
            if shown.is_empty() {
                return Ok(format!(
                    "No definition found for the symbol at {at}{}. The position may not be on an identifier, or the server may still be loading the project; check the line with file_read, or use file_search.{}",
                    query.symbol.as_deref().map(|symbol| format!(" (`{symbol}`)")).unwrap_or_default(),
                    hidden_note(hidden)
                ));
            }
            Ok(format!(
                "Definition of the symbol at {at}:\n{}{}",
                shown.join("\n"),
                hidden_note(hidden)
            ))
        }
        Tool::References => {
            let (mut params, at) = positioned(client)?;
            params["context"] = json!({ "includeDeclaration": true });
            let answer = client.request("textDocument/references", params, REQUEST_TIMEOUT)?;
            let (mut shown, hidden) = listing(locations(&answer), true);
            if shown.is_empty() {
                return Ok(format!(
                    "No references found for the symbol at {at}.{}",
                    hidden_note(hidden)
                ));
            }
            let total = shown.len();
            shown.sort();
            shown.truncate(MAX_LISTED);
            let more = if total > MAX_LISTED {
                format!("\n… {} more not shown", total - MAX_LISTED)
            } else {
                String::new()
            };
            Ok(format!(
                "{total} reference(s) to the symbol at {at}:\n{}{more}{}",
                shown.join("\n"),
                hidden_note(hidden)
            ))
        }
        Tool::Hover => {
            let (params, at) = positioned(client)?;
            let answer = client.request("textDocument/hover", params, REQUEST_TIMEOUT)?;
            let text = hover_text(&answer);
            if text.is_empty() {
                Ok(format!(
                    "The language server has nothing to say about the symbol at {at}."
                ))
            } else {
                Ok(format!("{at}\n{text}"))
            }
        }
        Tool::Symbols => {
            if client.documents.is_empty() {
                if let Some(sample) = sample_file(root, spec) {
                    client.sync(&sample, spec)?;
                }
            }
            client.settle(READY_TIMEOUT)?;
            let answer = client.request(
                "workspace/symbol",
                json!({ "query": query.query }),
                REQUEST_TIMEOUT,
            )?;
            let mut shown = Vec::new();
            let mut hidden = 0;
            for item in answer.as_array().into_iter().flatten() {
                let name = item.get("name").and_then(Value::as_str).unwrap_or_default();
                let kind = item
                    .get("kind")
                    .and_then(Value::as_u64)
                    .and_then(|kind| SYMBOL_KINDS.get(kind as usize))
                    .copied()
                    .unwrap_or("symbol");
                let container = item
                    .get("containerName")
                    .and_then(Value::as_str)
                    .filter(|text| !text.is_empty())
                    .map(|text| format!(" (in {text})"))
                    .unwrap_or_default();
                let uri = item
                    .pointer("/location/uri")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let range = item
                    .pointer("/location/range")
                    .cloned()
                    .unwrap_or(Value::Null);
                match place(root, uri, &range, false) {
                    Some(at) if !at.starts_with("(outside") => {
                        shown.push(format!("{kind} {name}{container} — {at}"))
                    }
                    Some(_) => {}
                    None => hidden += 1,
                }
            }
            if shown.is_empty() {
                return Ok(format!(
                    "No symbols in the workspace match \"{}\".{}",
                    query.query,
                    hidden_note(hidden)
                ));
            }
            let total = shown.len();
            shown.truncate(MAX_LISTED / 2);
            let more = if total > MAX_LISTED / 2 {
                format!("\n… {} more; narrow the query", total - MAX_LISTED / 2)
            } else {
                String::new()
            };
            Ok(format!("{}{more}{}", shown.join("\n"), hidden_note(hidden)))
        }
        Tool::Diagnostics => {
            let path = query
                .path
                .as_deref()
                .ok_or("diagnostics for one file needs its path")?;
            let uri = normal_uri(&path_to_uri(path));
            let before = client
                .diagnostics
                .get(&uri)
                .map_or(0, |published| published.seq);
            let had = client.diagnostics.contains_key(&uri);
            let (uri, text, changed) = client.sync(path, spec)?;
            client.settle(READY_TIMEOUT)?;
            let mut late = false;
            if changed || !had {
                client.save(&uri, &text)?;
                late = !client.await_diagnostics(&uri, before, Duration::from_secs(15))?;
            }
            let items: Vec<Value> = client
                .current(&uri)
                .into_iter()
                .filter(|item| query.everything || severity(item) <= 2)
                .collect();
            if items.is_empty() {
                return Ok(if late {
                    format!("{}: the language server has not reported on this file yet (it may still be loading the project); try again shortly.", query.relative)
                } else {
                    format!("{}: no problems reported.", query.relative)
                });
            }
            let mut sorted = items;
            sorted.sort_by_key(|item| {
                (
                    severity(item),
                    item.pointer("/range/start/line").and_then(Value::as_u64),
                )
            });
            let total = sorted.len();
            let lines: Vec<String> = sorted
                .iter()
                .take(MAX_LISTED / 2)
                .map(|item| describe_diagnostic(&query.relative, item, Some(&text)))
                .collect();
            Ok(format!(
                "{total} problem(s) in {}:\n{}{}",
                query.relative,
                lines.join("\n"),
                if total > MAX_LISTED / 2 {
                    format!("\n… {} more", total - MAX_LISTED / 2)
                } else {
                    String::new()
                }
            ))
        }
        // Only listing code actions answers here; changes go through `Manager::plan`.
        Tool::Rename | Tool::CodeAction => match edit::plan(client, query, spec, root)? {
            edit::Plan::Listing(text) => Ok(text),
            edit::Plan::Edit(_) => {
                Err("changes are worked out with Manager::plan, not answered".into())
            }
        },
    }
}
