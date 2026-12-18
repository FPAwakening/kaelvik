use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

use super::fmt::{hover_text, introduced};
use super::query::position;
use super::spec::Config;
use super::wire::{column_of, uri_to_path, utf16_of, word_in};
use super::*;

#[test]
fn uris_round_trip_with_spaces_and_non_ascii_names() {
    let path = if cfg!(windows) {
        PathBuf::from(r"C:\work\my project\数据.ts")
    } else {
        PathBuf::from("/work/my project/数据.ts")
    };
    let uri = path_to_uri(&path);
    assert!(uri.starts_with("file:///"), "{uri}");
    assert!(uri.contains("my%20project"), "{uri}");
    assert_eq!(uri_to_path(&uri).unwrap(), path);
    if cfg!(windows) {
        assert_eq!(uri, "file:///C:/work/my%20project/%E6%95%B0%E6%8D%AE.ts");
        // Servers lower-case and escape the drive; it is still the same file.
        assert_eq!(
            uri_to_path("file:///c%3A/work/x.ts").unwrap(),
            PathBuf::from(r"c:\work\x.ts")
        );
        assert_eq!(
            path_to_uri(Path::new(r"\\?\C:\work\x.ts")),
            "file:///C:/work/x.ts"
        );
    }
}

#[test]
fn columns_are_characters_for_the_agent_and_utf16_for_the_server() {
    let line = "let 名字 = \"😀\" + name;";
    let column = line.chars().position(|c| c == 'n').unwrap() + 1;
    let units = utf16_of(line, column);
    // 😀 is two UTF-16 units but one character.
    assert_eq!(units, column);
    assert_eq!(column_of(line, units), column);
    assert_eq!(utf16_of("abc", 1), 0);
    assert_eq!(column_of("abc", 0), 1);
}

#[test]
fn a_symbol_is_found_as_a_whole_word_and_code_beats_comments() {
    assert_eq!(word_in("add(addend, add)", "add"), Some(1));
    assert_eq!(word_in("let addend = add;", "add"), Some(14));
    assert_eq!(
        word_in("padding", "add"),
        Some(2),
        "falls back to a partial match"
    );
    assert_eq!(word_in("nothing here", "add"), None);
    let query = Query {
        tool: Tool::Definition,
        path: None,
        relative: "x.go".into(),
        line: None,
        column: None,
        symbol: Some("Double".into()),
        query: String::new(),
        language: None,
        everything: false,
        new_name: None,
        end_line: None,
        only: None,
        apply: None,
    };
    let text = "// Double returns twice n.\nfunc Double(n int) int {\n";
    assert_eq!(position(text, &query).unwrap(), (1, 5));
    let on_line = Query {
        line: Some(1),
        ..query
    };
    assert_eq!(position(text, &on_line).unwrap(), (0, 3));
    let missing = Query {
        line: Some(9),
        ..on_line
    };
    assert!(position(text, &missing)
        .unwrap_err()
        .contains("there is no line 9"));
}

#[test]
fn messages_are_framed_and_read_back_whatever_comes_between() {
    let first = json!({ "jsonrpc": "2.0", "id": 1, "result": { "text": "héllo" } });
    let second = json!({ "jsonrpc": "2.0", "method": "x" });
    let mut bytes = frame(&first);
    bytes.extend_from_slice(b"\r\n");
    bytes.extend_from_slice(b"Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n");
    bytes.extend(frame(&second));
    let mut reader = std::io::BufReader::new(bytes.as_slice());
    assert_eq!(read_message(&mut reader), Some(first));
    assert_eq!(read_message(&mut reader), Some(second));
    assert_eq!(read_message(&mut reader), None);
}

#[test]
fn settings_replace_commands_switch_servers_off_and_add_languages() {
    let config = Config::parse(&json!({
        "diagnosticsOnEdit": false,
        "diagnosticsWaitMs": 10,
        "idleSeconds": 120,
        "servers": [
            { "language": "python", "command": "pylsp" },
            { "language": "java", "enabled": false },
            { "language": "cpp", "command": "clangd", "extensions": [".cpp", "h"] }
        ]
    }))
    .unwrap();
    assert!(!config.diagnostics_on_edit);
    assert_eq!(
        config.diagnostics_wait,
        Duration::from_millis(200),
        "clamped"
    );
    assert_eq!(config.idle, Duration::from_secs(120));
    assert_eq!(config.spec("python").unwrap().commands, vec!["pylsp"]);
    assert!(!config.spec("java").unwrap().enabled);
    assert_eq!(
        config.spec_for_path(Path::new("a/b.h")).unwrap().language,
        "cpp"
    );
    assert_eq!(
        config.spec_for_path(Path::new("x.TSX")).unwrap().language,
        "typescript"
    );
    assert!(config.spec_for_path(Path::new("Makefile")).is_none());
    for bad in [
        json!({ "servers": [{ "language": "cpp", "command": "clangd" }] }),
        json!({ "servers": [{ "language": "cpp", "extensions": ["c"] }] }),
        json!({ "servers": [{ "language": "../x", "command": "a", "extensions": ["c"] }] }),
        json!({ "servers": [{ "language": "go", "command": "gopls\nrm -rf /" }] }),
    ] {
        assert!(Config::parse(&bad).is_err(), "{bad}");
    }
}

#[test]
fn only_problems_an_edit_added_count_as_new() {
    let problem = |message: &str, line: u64| json!({ "severity": 1, "message": message, "range": { "start": { "line": line, "character": 0 } } });
    let before = vec![problem("a", 1), problem("b", 2), problem("b", 3)];
    let after = vec![
        problem("a", 5),
        problem("b", 6),
        problem("b", 7),
        problem("b", 8),
        problem("c", 9),
    ];
    let fresh = introduced(&before, &after);
    let messages: Vec<&str> = fresh
        .iter()
        .map(|item| item["message"].as_str().unwrap())
        .collect();
    assert_eq!(messages, vec!["b", "c"]);
}

#[test]
fn programs_are_looked_up_outside_the_workspace_only() {
    let workspace = crate::testing::TempDir::new("lsp-locate");
    let root = workspace.path().canonicalize().unwrap();
    assert!(
        locate("node --version", &root).is_ok(),
        "node is on PATH for the tests"
    );
    assert!(locate("kaelvik-no-such-program", &root)
        .unwrap_err()
        .contains("not installed"));
    let planted = root.join(if cfg!(windows) { "srv.cmd" } else { "srv" });
    std::fs::write(&planted, "").unwrap();
    let error = locate(&format!("\"{}\" --stdio", planted.display()), &root).unwrap_err();
    assert!(error.contains("inside the workspace"), "{error}");
    assert!(locate("relative/srv", &root)
        .unwrap_err()
        .contains("full path"));
}

#[test]
fn the_started_command_is_the_pinned_absolute_path() {
    let workspace = crate::testing::TempDir::new("lsp-pinned");
    let root = workspace.path().canonicalize().unwrap();
    let pinned = super::spec::pinned("node --version", &root).unwrap();
    // The program position is a quoted absolute path outside the workspace,
    // never the bare name the shell would resolve again.
    assert!(pinned.starts_with('"'), "{pinned}");
    let program = pinned[1..pinned[1..].find('"').unwrap() + 1].replace('/', "\\");
    assert!(
        program.chars().nth(1) == Some(':') || pinned[1..].starts_with('/'),
        "absolute: {pinned}"
    );
    assert!(
        !pinned.starts_with("\"node\""),
        "not the bare name: {pinned}"
    );
    assert!(pinned.ends_with("--version"), "arguments kept: {pinned}");
    let planted = root.join(if cfg!(windows) { "srv.cmd" } else { "srv" });
    std::fs::write(&planted, "").unwrap();
    assert!(super::spec::pinned(&format!("\"{}\" --stdio", planted.display()), &root).is_err());
}

#[test]
fn hover_contents_of_every_shape_become_text() {
    assert_eq!(
        hover_text(&json!({ "contents": { "kind": "markdown", "value": "**x**" } })),
        "**x**"
    );
    assert_eq!(
        hover_text(&json!({ "contents": [{ "language": "rust", "value": "fn f()" }, "docs"] })),
        "```rust\nfn f()\n```\n\ndocs"
    );
    assert_eq!(hover_text(&Value::Null), "");
    let long = "x".repeat(MAX_HOVER_BYTES * 2);
    assert!(hover_text(&json!({ "contents": long })).len() <= MAX_HOVER_BYTES + 4);
}
