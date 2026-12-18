use std::collections::HashMap;
use std::path::Path;

use serde_json::Value;

use super::wire::{column_of, ordinary, uri_to_path};
use super::MAX_HOVER_BYTES;

pub(crate) fn severity(item: &Value) -> u64 {
    item.get("severity").and_then(Value::as_u64).unwrap_or(1)
}

pub(crate) fn severity_name(level: u64) -> &'static str {
    match level {
        1 => "error",
        2 => "warning",
        3 => "info",
        _ => "hint",
    }
}

pub(crate) fn diagnostic_key(item: &Value) -> String {
    format!(
        "{}|{}|{}",
        severity(item),
        item.get("code").map(Value::to_string).unwrap_or_default(),
        item.get("message")
            .and_then(Value::as_str)
            .unwrap_or_default()
    )
}

/// The diagnostics in `after` that were not already in `before`, counting duplicates.
pub(crate) fn introduced(before: &[Value], after: &[Value]) -> Vec<Value> {
    let mut seen: HashMap<String, usize> = HashMap::new();
    for item in before {
        *seen.entry(diagnostic_key(item)).or_default() += 1;
    }
    let mut fresh = Vec::new();
    for item in after {
        let key = diagnostic_key(item);
        match seen.get_mut(&key) {
            Some(count) if *count > 0 => *count -= 1,
            _ => fresh.push(item.clone()),
        }
    }
    fresh
}

pub(crate) fn describe_diagnostic(relative: &str, item: &Value, text: Option<&str>) -> String {
    let line = item
        .pointer("/range/start/line")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let character = item
        .pointer("/range/start/character")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let column = text
        .and_then(|text| text.lines().nth(line))
        .map_or(character + 1, |content| column_of(content, character));
    let mut label = severity_name(severity(item)).to_owned();
    let code = item.get("code").map(|code| match code {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    });
    let source = item.get("source").and_then(Value::as_str);
    match (source, code) {
        (Some(source), Some(code)) => label.push_str(&format!(" [{source} {code}]")),
        (Some(source), None) => label.push_str(&format!(" [{source}]")),
        (None, Some(code)) => label.push_str(&format!(" [{code}]")),
        (None, None) => {}
    }
    let message: String = item
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .lines()
        .next()
        .unwrap_or_default()
        .chars()
        .take(300)
        .collect();
    format!("{relative}:{}:{column}: {label}: {message}", line + 1)
}

/// Whether the agent may be shown anything about this workspace path.
pub(crate) fn visible(root: &Path, relative: &str) -> bool {
    !crate::rules::hidden(root, relative)
}

/// A location the server named, as the agent should see it; `None` for one it may not see.
pub(crate) fn place(root: &Path, uri: &str, range: &Value, with_text: bool) -> Option<String> {
    let path = uri_to_path(uri)?;
    let real = path.canonicalize().unwrap_or_else(|_| path.clone());
    let line = range
        .pointer("/start/line")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let character = range
        .pointer("/start/character")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let Ok(inside) = real.strip_prefix(root) else {
        // Outside the workspace (a standard library, a dependency cache): the
        // location is named, its contents are not read.
        return Some(format!(
            "(outside the workspace) {}:{}",
            ordinary(&path),
            line + 1
        ));
    };
    let relative = inside
        .components()
        .map(|component| component.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/");
    if !visible(root, &relative) {
        return None;
    }
    let text = crate::text::read_text(&real);
    let content = text.as_deref().and_then(|text| text.lines().nth(line));
    let column = content.map_or(character + 1, |content| column_of(content, character));
    Some(match content {
        Some(content) if with_text => {
            let shown: String = content.trim().chars().take(200).collect();
            format!("{relative}:{}:{column}: {shown}", line + 1)
        }
        _ => format!("{relative}:{}:{column}", line + 1),
    })
}

/// Whether a location is an import (or re-export) statement rather than a declaration.
pub(crate) fn imports(uri: &str, range: &Value) -> bool {
    let line = range
        .pointer("/start/line")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let Some(text) = uri_to_path(uri).and_then(|path| crate::text::read_text(&path)) else {
        return false;
    };
    let Some(content) = text.lines().nth(line) else {
        return false;
    };
    let content = content.trim_start();
    content.starts_with("import ")
        || content.starts_with("import{")
        || content.starts_with("from ")
        || content.starts_with("export {")
        || content.starts_with("export *")
        || content.contains("require(")
}

/// Locations from a definition or references answer: Location, Location[] or LocationLink[].
pub(crate) fn locations(answer: &Value) -> Vec<(String, Value)> {
    let items = match answer {
        Value::Array(items) => items.clone(),
        Value::Null => Vec::new(),
        other => vec![other.clone()],
    };
    items
        .iter()
        .filter_map(|item| {
            if let Some(uri) = item.get("targetUri").and_then(Value::as_str) {
                let range = item
                    .get("targetSelectionRange")
                    .or_else(|| item.get("targetRange"))
                    .cloned()
                    .unwrap_or(Value::Null);
                Some((uri.to_owned(), range))
            } else {
                let uri = item.get("uri").and_then(Value::as_str)?;
                Some((
                    uri.to_owned(),
                    item.get("range").cloned().unwrap_or(Value::Null),
                ))
            }
        })
        .collect()
}

pub(crate) fn hover_text(answer: &Value) -> String {
    pub(crate) fn part(value: &Value) -> String {
        match value {
            Value::String(text) => text.clone(),
            Value::Array(items) => items.iter().map(part).collect::<Vec<_>>().join("\n\n"),
            Value::Object(map) => match (map.get("language"), map.get("value")) {
                (Some(Value::String(language)), Some(Value::String(value))) => {
                    format!("```{language}\n{value}\n```")
                }
                (_, Some(Value::String(value))) => value.clone(),
                _ => String::new(),
            },
            _ => String::new(),
        }
    }
    let mut text = part(answer.get("contents").unwrap_or(&Value::Null))
        .trim()
        .to_owned();
    if text.len() > MAX_HOVER_BYTES {
        let mut cut = MAX_HOVER_BYTES;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        text.push_str("\n…");
    }
    text
}

pub(crate) const SYMBOL_KINDS: [&str; 26] = [
    "symbol",
    "file",
    "module",
    "namespace",
    "package",
    "class",
    "method",
    "property",
    "field",
    "constructor",
    "enum",
    "interface",
    "function",
    "variable",
    "constant",
    "string",
    "number",
    "boolean",
    "array",
    "object",
    "key",
    "null",
    "enum member",
    "struct",
    "event",
    "operator",
];
