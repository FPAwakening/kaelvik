use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde_json::Value;

/// The ordinary form of a path for a URI: Windows canonical paths carry `\\?\`.
pub(crate) fn ordinary(path: &Path) -> String {
    let text = path.to_string_lossy().into_owned();
    let text = if let Some(unc) = text.strip_prefix("\\\\?\\UNC\\") {
        format!("\\\\{unc}")
    } else {
        text.strip_prefix("\\\\?\\").unwrap_or(&text).to_owned()
    };
    text.replace('\\', "/")
}

pub fn path_to_uri(path: &Path) -> String {
    let text = ordinary(path);
    let mut uri = String::from("file://");
    if !text.starts_with('/') {
        // C:/x becomes file:///C:/x; //server/share becomes file://server/share.
        uri.push('/');
    } else if let Some(unc) = text.strip_prefix("//") {
        return format!("file://{}", encode(unc));
    }
    uri.push_str(&encode(&text));
    uri
}

/// The `workspaceFolders` a server is told about: the workspace root and any
/// directories linked beside it (ADR 0091), each with its directory name.
pub(crate) fn folder_list(roots: &[PathBuf]) -> Value {
    Value::Array(
        roots
            .iter()
            .map(|root| {
                serde_json::json!({
                    "uri": path_to_uri(root),
                    "name": root
                        .file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                })
            })
            .collect(),
    )
}

pub(crate) fn encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(byte as char);
            }
            b':' if out.len() <= 3 => out.push(':'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

pub fn uri_to_path(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let mut bytes = Vec::with_capacity(rest.len());
    let raw = rest.as_bytes();
    let mut index = 0;
    while index < raw.len() {
        if raw[index] == b'%' && index + 2 < raw.len() {
            let hex = std::str::from_utf8(&raw[index + 1..index + 3]).ok()?;
            bytes.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            bytes.push(raw[index]);
            index += 1;
        }
    }
    let text = String::from_utf8(bytes).ok()?;
    let (host, path) = match text.find('/') {
        Some(0) => ("", text.as_str()),
        Some(at) => (&text[..at], &text[at..]),
        None => return None,
    };
    if cfg!(windows) {
        let windows = if !host.is_empty() && host != "localhost" {
            format!("\\\\{host}{}", path.replace('/', "\\"))
        } else {
            // /c:/x or /C:/x
            path.trim_start_matches('/').replace('/', "\\")
        };
        Some(PathBuf::from(windows))
    } else {
        Some(PathBuf::from(path))
    }
}

/// LSP columns count UTF-16 code units; the tools count characters from 1.
pub fn utf16_of(line: &str, column: usize) -> usize {
    line.chars()
        .take(column.saturating_sub(1))
        .map(char::len_utf16)
        .sum()
}

pub fn column_of(line: &str, utf16: usize) -> usize {
    let mut units = 0;
    let mut column = 1;
    for c in line.chars() {
        if units >= utf16 {
            break;
        }
        units += c.len_utf16();
        column += 1;
    }
    column
}

/// Where `symbol` first appears as a whole word in `line`, as a 1-based character column.
pub(crate) fn word_in(line: &str, symbol: &str) -> Option<usize> {
    let is_word = |c: char| c.is_alphanumeric() || c == '_' || c == '$';
    let mut fallback = None;
    for (byte, _) in line.match_indices(symbol) {
        let before = line[..byte].chars().next_back();
        let after = line[byte + symbol.len()..].chars().next();
        let column = line[..byte].chars().count() + 1;
        if !before.is_some_and(is_word) && !after.is_some_and(is_word) {
            return Some(column);
        }
        fallback.get_or_insert(column);
    }
    fallback
}

/// With `KAELVIK_LSP_TRACE` naming a file, every message to and from language
/// servers is appended to it, for diagnosing a server that misbehaves.
pub(crate) fn trace(direction: &str, message: &Value) {
    if let Some(path) = std::env::var_os("KAELVIK_LSP_TRACE") {
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let _ = writeln!(file, "{direction} {message}");
        }
    }
}

/// Frames one message the way the protocol wants it.
pub fn frame(message: &Value) -> Vec<u8> {
    let body = message.to_string();
    let mut out = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
    out.extend_from_slice(body.as_bytes());
    out
}

/// Reads one framed message; `None` at the end of the stream.
pub fn read_message<R: BufRead>(reader: &mut R) -> Option<Value> {
    loop {
        let mut length: Option<usize> = None;
        loop {
            let mut header = String::new();
            if reader.read_line(&mut header).ok()? == 0 {
                return None;
            }
            let header = header.trim();
            if header.is_empty() {
                if length.is_some() {
                    break;
                }
                // Stray blank line before any header (some servers print one): keep looking.
                continue;
            }
            if let Some((name, value)) = header.split_once(':') {
                if name.trim().eq_ignore_ascii_case("content-length") {
                    length = value.trim().parse().ok();
                }
            }
        }
        let length = length?;
        if length > 256 * 1024 * 1024 {
            return None;
        }
        let mut body = vec![0u8; length];
        reader.read_exact(&mut body).ok()?;
        if let Ok(value) = serde_json::from_slice(&body) {
            return Some(value);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_list_names_every_workspace_root() {
        let roots = vec![PathBuf::from("/repo/app"), PathBuf::from("/repo/contracts")];
        let folders = folder_list(&roots);
        let list = folders.as_array().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["uri"], "file:///repo/app");
        assert_eq!(list[0]["name"], "app");
        assert_eq!(list[1]["uri"], "file:///repo/contracts");
        assert_eq!(list[1]["name"], "contracts");
    }
}
