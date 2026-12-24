use super::*;
use crate::testing::TempDir;

fn server() -> (TempDir, Server) {
    let dir = TempDir::new("server");
    std::fs::write(dir.path().join("note.txt"), "hello").unwrap();
    std::fs::write(dir.path().join(".env"), "SECRET=1").unwrap();
    let workspace = Workspace::open(dir.path()).unwrap();
    let audit = Audit::to_file(&dir.path().join("audit.jsonl")).unwrap();
    (
        dir,
        Server::new(
            workspace,
            audit,
            Snapshots::new(Some(
                std::env::temp_dir().join(format!("kaelvik-snap-{}", new_ticket())),
            )),
            None,
        ),
    )
}

fn call(server: &mut Server, method: &str, params: Value) -> Value {
    let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let response: Value = serde_json::from_str(&server.handle_line(&request.to_string())).unwrap();
    response["result"].clone()
}

fn invoke(server: &mut Server, name: &str, arguments: Value) -> Value {
    call(
        server,
        "tools.invoke",
        json!({ "name": name, "arguments": arguments }),
    )
}

#[test]
fn paths_reads_mirrors_what_file_read_would_refuse() {
    let (dir, mut server) = server();
    std::fs::write(dir.path().join("notes.txt"), "x").unwrap();
    std::fs::write(dir.path().join(".env"), "SECRET=1").unwrap();
    std::fs::write(dir.path().join("key.pem"), "KEY").unwrap();
    let answers = call(
        &mut server,
        "paths.reads",
        json!({ "paths": ["notes.txt", ".env", "key.pem", "../outside.txt", "missing.txt"] }),
    );
    assert_eq!(
        answers["paths"]["notes.txt"]["ok"],
        json!(true),
        "{answers}"
    );
    // Missing files are still answerable: the question is the path, not the file.
    assert_eq!(
        answers["paths"]["missing.txt"]["ok"],
        json!(true),
        "{answers}"
    );
    for protected in [".env", "key.pem", "../outside.txt"] {
        assert_eq!(
            answers["paths"][protected]["ok"],
            json!(false),
            "{protected}: {answers}"
        );
        assert!(
            answers["paths"][protected]["reason"].as_str().is_some(),
            "{protected}: {answers}"
        );
    }
    // A configured hidden protected path refuses as well.
    call(
        &mut server,
        "rules.set",
        json!({ "project": { "protected": [{ "pattern": "conf/**", "mode": "hidden" }] } }),
    );
    std::fs::create_dir_all(dir.path().join("conf")).unwrap();
    std::fs::write(dir.path().join("conf/db.txt"), "x").unwrap();
    let answers = call(
        &mut server,
        "paths.reads",
        json!({ "paths": ["conf/db.txt"] }),
    );
    assert_eq!(
        answers["paths"]["conf/db.txt"]["ok"],
        json!(false),
        "{answers}"
    );
}

#[test]
fn index_files_lists_only_what_searching_could_reach() {
    let (dir, mut server) = server();
    std::fs::create_dir_all(dir.path().join("conf/prod")).unwrap();
    std::fs::create_dir_all(dir.path().join("src")).unwrap();
    std::fs::write(dir.path().join("conf/prod/db.ts"), "x").unwrap();
    std::fs::write(dir.path().join("src/a.ts"), "x").unwrap();
    std::fs::write(dir.path().join(".env"), "SECRET=1").unwrap();
    let before = call(&mut server, "index.files", json!({}));
    let names = |value: &Value| -> Vec<String> {
        value["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|name| name.as_str().unwrap().to_owned())
            .collect()
    };
    assert!(
        names(&before).contains(&"conf/prod/db.ts".to_owned()),
        "{before}"
    );
    assert!(!names(&before).contains(&".env".to_owned()), "{before}");
    call(
        &mut server,
        "rules.set",
        json!({ "project": { "protected": [{ "pattern": "conf/prod/", "mode": "hidden" }] } }),
    );
    let after = call(&mut server, "index.files", json!({ "limit": 10 }));
    assert!(names(&after).contains(&"src/a.ts".to_owned()), "{after}");
    assert!(
        !names(&after).contains(&"conf/prod/db.ts".to_owned()),
        "{after}"
    );
    assert_eq!(after["truncated"], false);
}

#[test]
fn index_read_returns_text_once_then_only_says_unchanged() {
    let (dir, mut server) = server();
    std::fs::create_dir_all(dir.path().join("src")).unwrap();
    std::fs::write(
        dir.path().join("src/a.ts"),
        "export class Thing {}
",
    )
    .unwrap();
    let read = call(&mut server, "index.read", json!({ "path": "src/a.ts" }));
    assert_eq!(
        read["text"],
        "export class Thing {}
"
    );
    assert!(read["size"].as_u64().unwrap() > 0, "{read}");
    assert!(read["mtimeMs"].as_f64().unwrap() > 0.0, "{read}");

    let again = call(
        &mut server,
        "index.read",
        json!({ "path": "src/a.ts", "size": read["size"], "mtimeMs": read["mtimeMs"] }),
    );
    assert_eq!(again["unchanged"], true, "{again}");
    assert!(again.get("text").is_none(), "{again}");

    // The reading boundary is applied to the real path, not to whether the host's index wants it.
    assert!(call(&mut server, "index.read", json!({ "path": ".env" })).is_null());
    std::fs::write(dir.path().join("src/binary.ts"), [b'a', 0, b'b']).unwrap();
    assert!(call(
        &mut server,
        "index.read",
        json!({ "path": "src/binary.ts" })
    )
    .is_null());
    assert!(call(
        &mut server,
        "index.read",
        json!({ "path": "src/a.ts", "maxBytes": 2 })
    )
    .is_null());
}

#[test]
fn reads_a_small_image_as_an_image_not_text() {
    let (dir, mut server) = server();
    let pixel = [
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6,
        0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 218, 99, 252, 207, 192, 80,
        15, 0, 4, 133, 1, 128, 132, 169, 140, 33, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ];
    std::fs::write(dir.path().join("pixel.png"), pixel).unwrap();
    let read = invoke(&mut server, "file_read", json!({ "path": "pixel.png" }));
    assert_eq!(read["isError"], false, "{read}");
    assert!(
        read["content"]
            .as_str()
            .unwrap()
            .contains("image/png, 70 bytes"),
        "{read}"
    );
    assert_eq!(read["images"].as_array().unwrap().len(), 1, "{read}");
    assert_eq!(read["images"][0]["mediaType"], "image/png");
    assert_eq!(
        read["images"][0]["data"],
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
    );
    let audit = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    assert!(
        !audit.contains("iVBORw0KGgo"),
        "the picture itself is not audit content"
    );
}

#[test]
fn a_renamed_binary_is_not_read_as_an_image() {
    let (dir, mut server) = server();
    std::fs::write(dir.path().join("fake.png"), [0xff, 0, 1, 2]).unwrap();
    let read = invoke(&mut server, "file_read", json!({ "path": "fake.png" }));
    assert_eq!(read["isError"], true, "{read}");
    assert!(read.get("images").is_none(), "{read}");
}

#[test]
fn configured_protected_paths_hide_and_freeze_files() {
    let (dir, mut server) = server();
    std::fs::create_dir_all(dir.path().join("conf/prod")).unwrap();
    std::fs::write(dir.path().join("conf/prod/db.json"), "{}").unwrap();
    std::fs::write(dir.path().join("Cargo.lock"), "lock").unwrap();
    let set = call(
        &mut server,
        "rules.set",
        json!({ "project": { "protected": [
            { "pattern": "conf/prod/", "mode": "hidden" },
            { "pattern": "*.lock", "mode": "readonly" },
        ] } }),
    );
    assert_eq!(set["protected"].as_array().unwrap().len(), 2);
    let read = invoke(
        &mut server,
        "file_read",
        json!({ "path": "conf/prod/db.json" }),
    );
    assert_eq!(read["isError"], true, "{read}");
    assert!(read["content"].as_str().unwrap().contains("hidden"));
    let listed = invoke(&mut server, "file_list", json!({ "path": "conf" }));
    assert!(
        !listed["content"].as_str().unwrap().contains("prod"),
        "{listed}"
    );
    let found = invoke(&mut server, "file_find", json!({ "glob": "**/*.json" }));
    assert!(
        !found["content"].as_str().unwrap().contains("db.json"),
        "{found}"
    );
    let lock = invoke(&mut server, "file_read", json!({ "path": "Cargo.lock" }));
    assert_eq!(lock["isError"], false, "{lock}");
    let written = invoke(
        &mut server,
        "file_write",
        json!({ "path": "Cargo.lock", "content": "changed" }),
    );
    assert_eq!(written["isError"], true, "{written}");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("Cargo.lock")).unwrap(),
        "lock"
    );
    let preview = call(
        &mut server,
        "protected.preview",
        json!({ "pattern": "*.json" }),
    );
    assert_eq!(preview["files"][0], "conf/prod/db.json");
    let audit = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    assert!(
        audit.contains("\"permissions\""),
        "the change is on the record"
    );
}

#[test]
fn rules_only_ever_tighten_and_say_which_rule_decided() {
    let (_dir, mut server) = server();
    call(
        &mut server,
        "rules.set",
        json!({
            "project": { "rules": [{ "effect": "deny", "kind": "command", "pattern": "rm" }] },
            "user": { "rules": [
                { "effect": "allow", "kind": "command", "pattern": "npm test" },
                { "effect": "ask", "kind": "path", "pattern": "migrations/" },
                { "effect": "allow", "kind": "path", "pattern": ".env" },
            ] },
        }),
    );
    let denied = invoke(
        &mut server,
        "shell_run",
        json!({ "command": "ls; rm -rf x" }),
    );
    assert_eq!(denied["isError"], true, "{denied}");
    let asked = invoke(&mut server, "shell_run", json!({ "command": "npm test" }));
    assert_eq!(asked["status"], "approval_required");
    assert_eq!(asked["preapproved"]["pattern"], "npm test");
    assert_eq!(asked["suggestedRule"]["pattern"], "npm test");
    let write = invoke(
        &mut server,
        "file_write",
        json!({ "path": "migrations/001.sql", "content": "x" }),
    );
    assert_eq!(write["status"], "approval_required", "{write}");
    assert_eq!(write["forced"], true);
    // An allow rule cannot open a path the built-in rules protect.
    let env = invoke(&mut server, "file_read", json!({ "path": ".env" }));
    assert_eq!(env["isError"], true, "{env}");
    let explained = call(
        &mut server,
        "rules.explain",
        json!({ "kind": "command", "value": "rm -rf build" }),
    );
    assert_eq!(explained["run"]["decision"], "deny");
    assert_eq!(explained["run"]["chain"][0]["layer"], "project");
    let path = call(
        &mut server,
        "rules.explain",
        json!({ "kind": "path", "value": "migrations/002.sql" }),
    );
    assert_eq!(path["read"]["decision"], "allow");
    assert_eq!(path["write"]["decision"], "ask");
    let tool = call(
        &mut server,
        "rules.explain",
        json!({ "kind": "tool", "value": "web_fetch" }),
    );
    assert_eq!(tool["use"]["decision"], "allow");
    let refused = call(
        &mut server,
        "rules.set",
        json!({ "user": { "rules": [{ "effect": "sometimes", "kind": "tool", "pattern": "x" }] } }),
    );
    assert!(refused.is_null(), "a bad rule is refused as an error");
}

#[test]
fn a_refusal_carries_its_reason_and_an_edited_command_runs_as_edited() {
    let (dir, mut server) = server();
    call(
        &mut server,
        "rules.set",
        json!({ "user": { "rules": [{ "effect": "deny", "kind": "command", "pattern": "rm" }] } }),
    );
    let asked = invoke(&mut server, "shell_run", json!({ "command": "echo one" }));
    let refused = call(
        &mut server,
        "tools.reject",
        json!({ "ticket": asked["ticket"], "reason": "先别跑，等我确认" }),
    );
    assert!(refused["content"].as_str().unwrap().contains("先别跑"));
    let asked = invoke(&mut server, "shell_run", json!({ "command": "echo one" }));
    let ran = call(
        &mut server,
        "tools.approve",
        json!({ "ticket": asked["ticket"], "command": "echo two" }),
    );
    let text = ran["content"].as_str().unwrap();
    assert!(text.contains("edited") && text.contains("two"), "{ran}");
    let asked = invoke(&mut server, "shell_run", json!({ "command": "echo three" }));
    let denied = call(
        &mut server,
        "tools.approve",
        json!({ "ticket": asked["ticket"], "command": "rm -rf src" }),
    );
    assert_eq!(denied["isError"], true, "{denied}");
    let audit = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    assert!(audit.contains("先别跑") && audit.contains("\"edited\""));
}

#[test]
fn deny_rules_switch_off_host_tools() {
    let (_dir, mut server) = server();
    call(
        &mut server,
        "rules.set",
        json!({ "user": { "rules": [
            { "effect": "deny", "kind": "tool", "pattern": "browser" },
            { "effect": "deny", "kind": "mcp", "pattern": "jira/*" },
        ] } }),
    );
    let allowed = call(
        &mut server,
        "tools.host",
        json!({ "names": ["browser_open", "web_fetch", "mcp__jira__create", "mcp__wiki__find"] }),
    );
    assert_eq!(allowed["allowed"], json!(["web_fetch", "mcp__wiki__find"]));
}

#[test]
fn visual_checks_look_and_baselines_edit() {
    let (_dir, mut server) = server();
    let names = json!({ "names": ["visual_check", "visual_baseline", "browser_viewport"] });
    call(&mut server, "mode.set", json!({ "mode": "plan" }));
    // Planning may look at pages, compare them too, but not accept a new baseline.
    let planning = call(&mut server, "tools.host", names.clone());
    assert_eq!(
        planning["allowed"],
        json!(["visual_check", "browser_viewport"])
    );
    call(&mut server, "mode.set", json!({ "mode": "agent" }));
    let acting = call(&mut server, "tools.host", names.clone());
    assert_eq!(
        acting["allowed"],
        json!(["visual_check", "visual_baseline", "browser_viewport"])
    );
    // Switching the browser off switches the visual check off with it.
    call(
        &mut server,
        "rules.set",
        json!({ "user": { "rules": [{ "effect": "deny", "kind": "tool", "pattern": "browser" }] } }),
    );
    let denied = call(&mut server, "tools.host", names);
    assert_eq!(denied["allowed"], json!(["visual_baseline"]));
}

#[test]
fn lists_the_tools() {
    let (_dir, mut server) = server();
    let names: Vec<_> = call(&mut server, "tools.list", Value::Null)["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        names,
        [
            "file_read",
            "file_list",
            "file_edit",
            "file_delete",
            "file_write",
            "file_search",
            "file_find",
            "shell_run",
            "shell_output",
            "shell_stop",
            "shell_exec",
            "shell_type",
            "ask_question",
            "go_to_definition",
            "find_references",
            "hover",
            "workspace_symbols",
            "diagnostics",
            "rename_symbol",
            "code_action"
        ]
    );
}

#[test]
fn reads_and_writes_inside_the_workspace() {
    let (dir, mut server) = server();
    let read = invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    assert_eq!(read["isError"], false);
    let shown = read["content"].as_str().unwrap();
    assert!(shown.starts_with("[note.txt#"), "{shown}");
    assert!(shown.ends_with("]\n1: hello\n"), "{shown}");

    let written = invoke(
        &mut server,
        "file_write",
        json!({ "path": "out/new.txt", "content": "x" }),
    );
    assert_eq!(written["isError"], false);
    assert_eq!(
        std::fs::read_to_string(dir.path().join("out/new.txt")).unwrap(),
        "x"
    );

    let listed = invoke(&mut server, "file_list", json!({}));
    assert!(listed["content"].as_str().unwrap().contains("out/"));
}

#[test]
fn refuses_protected_and_outside_paths_without_touching_them() {
    let (dir, mut server) = server();
    let secret = invoke(&mut server, "file_read", json!({ "path": ".env" }));
    assert_eq!(secret["isError"], true);
    assert!(!secret["content"].as_str().unwrap().contains("SECRET"));

    let overwrite = invoke(
        &mut server,
        "file_write",
        json!({ "path": ".env", "content": "" }),
    );
    assert_eq!(overwrite["isError"], true);
    assert_eq!(
        std::fs::read_to_string(dir.path().join(".env")).unwrap(),
        "SECRET=1"
    );

    let outside = invoke(
        &mut server,
        "file_write",
        json!({ "path": "../escape.txt", "content": "x" }),
    );
    assert_eq!(outside["isError"], true);
    assert!(!dir.path().parent().unwrap().join("escape.txt").exists());
}

#[cfg(unix)]
#[test]
fn writes_never_follow_a_link_out_of_the_workspace() {
    use std::os::unix::fs::symlink;
    let (dir, mut server) = server();
    let outside = TempDir::new("outside");
    let pwned = outside.path().join("pwned.txt");
    // Dangling: the target does not exist, so it used to pass as a new file.
    symlink(&pwned, dir.path().join("notes.txt")).unwrap();
    // A chain of links, the last one relative.
    symlink("notes.txt", dir.path().join("chain.txt")).unwrap();
    // A dangling directory link.
    symlink(outside.path().join("dir"), dir.path().join("out")).unwrap();
    for (tool, arguments) in [
        (
            "file_write",
            json!({ "path": "notes.txt", "content": "escaped\n" }),
        ),
        (
            "file_write",
            json!({ "path": "chain.txt", "content": "escaped\n" }),
        ),
        (
            "file_write",
            json!({ "path": "out/new.txt", "content": "escaped\n" }),
        ),
        (
            "file_edit",
            json!({ "path": "notes.txt", "tag": "00000000", "edits": [] }),
        ),
        ("file_delete", json!({ "path": "notes.txt" })),
    ] {
        let result = invoke(&mut server, tool, arguments.clone());
        assert_eq!(result["isError"], true, "{tool} {arguments}");
        assert!(
            result["content"]
                .as_str()
                .unwrap()
                .contains("leaves the workspace"),
            "{tool} {arguments}: {result}"
        );
    }
    assert!(!pwned.exists());
    assert!(!outside.path().join("dir").exists());
}

#[cfg(unix)]
#[test]
fn a_write_through_a_link_inside_the_workspace_is_confirmed_with_its_real_target() {
    let (dir, mut server) = server();
    std::os::unix::fs::symlink("real.txt", dir.path().join("alias.txt")).unwrap();
    let asked = invoke(
        &mut server,
        "file_write",
        json!({ "path": "alias.txt", "content": "hi\n" }),
    );
    assert_eq!(asked["status"], "approval_required", "{asked}");
    assert_eq!(asked["target"], "real.txt");
    assert!(!dir.path().join("real.txt").exists());
    let ticket = asked["ticket"].as_str().unwrap().to_owned();
    let done = call(&mut server, "tools.approve", json!({ "ticket": ticket }));
    assert_eq!(done["isError"], false, "{done}");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("real.txt")).unwrap(),
        "hi\n"
    );
    // The link itself is left as it was.
    assert!(std::fs::symlink_metadata(dir.path().join("alias.txt"))
        .unwrap()
        .file_type()
        .is_symlink());
}

#[test]
fn a_command_runs_only_after_approval_and_a_ticket_works_once() {
    let (dir, mut server) = server();
    let asked = invoke(
        &mut server,
        "shell_run",
        json!({ "command": "echo ran > marker.txt" }),
    );
    assert_eq!(asked["status"], "approval_required");
    assert!(!dir.path().join("marker.txt").exists());

    let ticket = asked["ticket"].as_str().unwrap().to_owned();
    let done = call(&mut server, "tools.approve", json!({ "ticket": ticket }));
    assert_eq!(done["isError"], false);
    assert!(done["content"].as_str().unwrap().starts_with("exit code 0"));
    assert!(dir.path().join("marker.txt").exists());

    let request = json!({ "jsonrpc": "2.0", "id": 2, "method": "tools.approve", "params": { "ticket": ticket } });
    let replay: Value = serde_json::from_str(&server.handle_line(&request.to_string())).unwrap();
    assert!(replay["error"]["message"]
        .as_str()
        .unwrap()
        .contains("ticket"));
    assert_eq!(replay["error"]["data"]["coreError"], "not_found");
}

#[test]
fn a_refused_command_never_runs() {
    let (dir, mut server) = server();
    let asked = invoke(
        &mut server,
        "shell_run",
        json!({ "command": "echo ran > marker.txt" }),
    );
    let refused = call(
        &mut server,
        "tools.reject",
        json!({ "ticket": asked["ticket"] }),
    );
    assert_eq!(refused["isError"], true);
    assert!(!dir.path().join("marker.txt").exists());
}

#[test]
fn records_every_decision() {
    let (dir, mut server) = server();
    invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    invoke(&mut server, "file_read", json!({ "path": ".env" }));
    invoke(&mut server, "shell_run", json!({ "command": "echo hi" }));
    let log = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    let decisions: Vec<_> = log
        .lines()
        .map(|line| {
            serde_json::from_str::<Value>(line).unwrap()["decision"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    assert_eq!(decisions, ["allowed", "denied", "asked"]);
}

#[test]
fn records_what_the_host_did_with_extensions_and_nothing_else() {
    let (dir, mut server) = server();
    let done = call(
        &mut server,
        "extension.record",
        json!({ "target": "kaelvik.hero-card@1.0.0", "decision": "installed", "detail": "签名密钥 k" }),
    );
    assert_eq!(done, json!({}));
    let refused = call(
        &mut server,
        "extension.record",
        json!({ "target": "x", "decision": "allowed", "detail": "" }),
    );
    assert!(refused.is_null(), "{refused}");
    let log = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    let records: Vec<Value> = log
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0]["tool"], "extension");
    assert_eq!(records[0]["target"], "kaelvik.hero-card@1.0.0");
    assert_eq!(records[0]["decision"], "installed");
}

#[test]
fn extension_runtime_audit_accepts_only_exact_host_event_metadata() {
    let (dir, mut server) = server();
    let allowed = [
        ("sample.specialist@1.0.0", "runtimeUsed", "subagent"),
        ("sample.workflow@2.0.0-beta.1", "runtimeSelected", "sop"),
        ("sample.tools@0.1.0", "runtimeSelected", "mcp"),
        ("sample.hook@1.0.0", "runtimeDenied", "before_tool"),
        ("mcp-selection", "runtimeCleared", ""),
    ];
    for (target, decision, detail) in allowed {
        assert_eq!(
            call(
                &mut server,
                "extension.record",
                json!({"target":target,"decision":decision,"detail":detail})
            ),
            json!({})
        );
    }
    for (target, decision, detail) in [
        (
            "sample.specialist@1.0.0",
            "runtimeUsed",
            "arbitrary payload",
        ),
        ("sample.specialist", "runtimeUsed", "subagent"),
        ("sample.specialist@1.0.0\n", "runtimeUsed", "subagent"),
        ("https://example.invalid@1.0.0", "runtimeSelected", "mcp"),
        ("sample.workflow@1.0.0", "runtimeSelected", "shell_run"),
        ("sample.hook@1.0.0", "runtimeDenied", "file_write"),
        ("sample.tools@1.0.0", "runtimeCleared", ""),
        ("mcp-selection", "runtimeCleared", "arbitrary payload"),
        ("sample.specialist@1.0.0", "allowed", "subagent"),
    ] {
        assert!(call(
            &mut server,
            "extension.record",
            json!({"target":target,"decision":decision,"detail":detail})
        )
        .is_null());
    }
    for malformed in [
        json!({"target":"mcp-selection","decision":"runtimeCleared"}),
        json!({"target":"mcp-selection","decision":"runtimeCleared","detail":null}),
        json!({"target":"mcp-selection","decision":"runtimeCleared","detail":false}),
        json!({"target":"mcp-selection","decision":123,"detail":""}),
        json!({"target":123,"decision":"runtimeUsed","detail":"subagent"}),
    ] {
        assert!(call(&mut server, "extension.record", malformed).is_null());
    }
    let log = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    let records: Vec<Value> = log
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(records.len(), allowed.len());
    for (record, (target, decision, detail)) in records.iter().zip(allowed) {
        assert_eq!(record["tool"], "extension");
        assert_eq!(record["target"], target);
        assert_eq!(record["decision"], decision);
        assert_eq!(record["detail"], detail);
    }
    assert!(!log.contains("arbitrary payload"));
}

#[test]
fn a_conversation_export_goes_on_the_record() {
    let (dir, mut server) = server();
    let done = call(
        &mut server,
        "session.record",
        json!({ "target": "session-id", "decision": "exported", "detail": "C:/Users/x/Downloads/talk.md" }),
    );
    assert_eq!(done, json!({}));
    let refused = call(
        &mut server,
        "session.record",
        json!({ "target": "x", "decision": "deleted", "detail": "" }),
    );
    assert!(refused.is_null(), "{refused}");
    let log = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    let records: Vec<Value> = log
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0]["tool"], "session");
    assert_eq!(records[0]["decision"], "exported");
    assert!(records[0]["detail"].as_str().unwrap().ends_with("talk.md"));
}

#[test]
fn horon_context_audit_accepts_only_known_event_metadata() {
    let (dir, mut server) = server();
    for (decision, detail) in [
        ("referenced", "horon-context:SessionStart"),
        ("diagnosed", "horon-context:PreToolUse"),
        ("discarded", "horon-context:PostToolUse"),
        ("diagnosed", "horon-context:Stop"),
        ("referenced", "horon-context:ConceptRead"),
        ("referenced", "horon-context:PreToolUse"),
        ("syncAuthorized", "horon-context:Context"),
        ("syncDenied", "horon-context:Rules"),
        ("syncStopped", "horon-context:Rules"),
    ] {
        assert_eq!(
            call(
                &mut server,
                "extension.record",
                json!({
                    "target":"kaelvik.horon-context@1.0.0","decision":decision,"detail":detail
                })
            ),
            json!({})
        );
    }
    let refused = call(
        &mut server,
        "extension.record",
        json!({
            "target":"kaelvik.horon-context@1.0.0","decision":"referenced","detail":"arbitrary text"
        }),
    );
    assert!(refused.is_null());
    let log = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    assert_eq!(log.lines().count(), 9);
    assert!(!log.contains("arbitrary text"));
}

fn tag_of(result: &Value) -> String {
    let text = result["content"].as_str().unwrap();
    text[text.find('#').unwrap() + 1..text.find(']').unwrap()].to_owned()
}

#[test]
fn edits_lines_against_the_version_that_was_read() {
    let (dir, mut server) = server();
    std::fs::write(dir.path().join("code.txt"), "one\ntwo\nthree\n").unwrap();
    let read = invoke(&mut server, "file_read", json!({ "path": "code.txt" }));
    let edits = json!([{ "start_line": 2, "end_line": 2, "content": "TWO" }]);
    let edited = invoke(
        &mut server,
        "file_edit",
        json!({ "path": "code.txt", "tag": tag_of(&read), "edits": edits }),
    );

    assert_eq!(edited["isError"], false, "{edited}");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("code.txt")).unwrap(),
        "one\nTWO\nthree\n"
    );
    // The reply carries the new tag, so a second edit needs no extra read.
    let again = json!([{ "start_line": 1, "end_line": 1, "content": "ONE" }]);
    let second = invoke(
        &mut server,
        "file_edit",
        json!({ "path": "code.txt", "tag": tag_of(&edited), "edits": again }),
    );
    assert_eq!(second["isError"], false, "{second}");
}

#[test]
fn file_write_on_an_existing_file_needs_the_version_that_was_read() {
    let (dir, mut server) = server();
    // A blind overwrite is refused and told to read first; nothing changes.
    let blind = invoke(
        &mut server,
        "file_write",
        json!({ "path": "note.txt", "content": "x" }),
    );
    assert_eq!(blind["isError"], true);
    assert!(
        blind["content"].as_str().unwrap().contains("read it first"),
        "{blind}"
    );
    assert_eq!(
        std::fs::read_to_string(dir.path().join("note.txt")).unwrap(),
        "hello"
    );
    // A stale tag is refused too, naming the current version.
    let stale = invoke(
        &mut server,
        "file_write",
        json!({ "path": "note.txt", "content": "x", "tag": "0000" }),
    );
    assert_eq!(stale["isError"], true);
    assert!(
        stale["content"]
            .as_str()
            .unwrap()
            .contains("not the version"),
        "{stale}"
    );
    // The version just read is accepted, and the reply carries the new tag.
    let read = invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    let written = invoke(
        &mut server,
        "file_write",
        json!({ "path": "note.txt", "content": "fresh\n", "tag": tag_of(&read) }),
    );
    assert_eq!(written["isError"], false, "{written}");
    assert!(!tag_of(&written).is_empty());
    assert_eq!(
        std::fs::read_to_string(dir.path().join("note.txt")).unwrap(),
        "fresh\n"
    );
    // A file that is not there needs no tag.
    let made = invoke(
        &mut server,
        "file_write",
        json!({ "path": "made.txt", "content": "new\n" }),
    );
    assert_eq!(made["isError"], false, "{made}");
}

#[test]
fn reads_searches_and_edits_a_gbk_file_without_changing_its_encoding() {
    let (dir, mut server) = server();
    let gbk = |text: &str| crate::text::encode(text, crate::text::TextEncoding::Gb18030).unwrap();
    std::fs::write(dir.path().join("gbk.txt"), gbk("第一行\n第二行\n")).unwrap();

    let read = invoke(&mut server, "file_read", json!({ "path": "gbk.txt" }));
    assert_eq!(read["isError"], false, "{read}");
    let shown = read["content"].as_str().unwrap();
    assert!(shown.contains("2: 第二行"), "{shown}");
    assert!(shown.contains("GBK/GB18030"), "{shown}");

    let found = invoke(&mut server, "file_search", json!({ "pattern": "第二" }));
    assert!(
        found["content"].as_str().unwrap().contains("gbk.txt:2:"),
        "{found}"
    );

    let edits = json!([{ "start_line": 2, "end_line": 2, "content": "改过了" }]);
    let edited = invoke(
        &mut server,
        "file_edit",
        json!({ "path": "gbk.txt", "tag": tag_of(&read), "edits": edits }),
    );
    assert_eq!(edited["isError"], false, "{edited}");
    assert_eq!(
        std::fs::read(dir.path().join("gbk.txt")).unwrap(),
        gbk("第一行\n改过了\n")
    );

    // Rolling the change back restores the original bytes, still GBK.
    let snapshot = edited["review"]["snapshot"].as_str().unwrap().to_owned();
    call(
        &mut server,
        "review.rollback",
        json!({ "snapshot": snapshot }),
    );
    assert_eq!(
        std::fs::read(dir.path().join("gbk.txt")).unwrap(),
        gbk("第一行\n第二行\n")
    );

    // The rollback restored the exact bytes the earlier read saw, so its tag is current again.
    let written = invoke(
        &mut server,
        "file_write",
        json!({ "path": "gbk.txt", "content": "全新内容\n", "tag": tag_of(&read) }),
    );
    assert_eq!(written["isError"], false, "{written}");
    assert_eq!(
        std::fs::read(dir.path().join("gbk.txt")).unwrap(),
        gbk("全新内容\n")
    );
}

#[test]
fn file_delete_removes_the_file_and_marks_it_for_review() {
    let (dir, mut server) = server();
    std::fs::write(dir.path().join("helper.ps1"), "gone").unwrap();
    let deleted = invoke(&mut server, "file_delete", json!({ "path": "helper.ps1" }));
    assert_eq!(deleted["isError"], false, "{deleted}");
    assert!(!dir.path().join("helper.ps1").exists());
    // A directory is refused: only files go away this way.
    let refused = invoke(&mut server, "file_delete", json!({ "path": "." }));
    assert_eq!(refused["isError"], true);
    // The change is reviewable, so it can be restored like an edit.
    let snapshot = deleted["review"]["snapshot"].as_str().unwrap().to_owned();
    let restored = call(
        &mut server,
        "review.rollback",
        json!({ "snapshot": snapshot }),
    );
    assert_eq!(restored["status"], "rolled_back", "{restored}");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("helper.ps1")).unwrap(),
        "gone"
    );
}

#[test]
fn edits_anchored_on_the_text_itself() {
    let (dir, mut server) = server();
    std::fs::write(
        dir.path().join("code.txt"),
        "fn a() {}\nfn dup() {}\nfn dup() {}\n",
    )
    .unwrap();
    let read = invoke(&mut server, "file_read", json!({ "path": "code.txt" }));

    // A search found nowhere and one found twice are both refused.
    for edits in [
        json!([{ "search": "fn b()", "replace": "fn b() {}" }]),
        json!([{ "search": "fn dup() {}", "replace": "fn one() {}" }]),
        json!([{ "search": "", "replace": "x" }]),
    ] {
        let refused = invoke(
            &mut server,
            "file_edit",
            json!({ "path": "code.txt", "tag": tag_of(&read), "edits": edits }),
        );
        assert_eq!(refused["isError"], true, "{refused}");
    }

    // A unique anchor replaces just that spot; several edits run in order.
    let edited = invoke(
        &mut server,
        "file_edit",
        json!({
            "path": "code.txt",
            "tag": tag_of(&read),
            "edits": [
                { "search": "fn a() {}", "replace": "fn a() { 1 }" },
                { "search": "fn a() { 1 }", "replace": "fn a() { 2 }" },
            ]
        }),
    );
    assert_eq!(edited["isError"], false, "{edited}");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("code.txt")).unwrap(),
        "fn a() { 2 }\nfn dup() {}\nfn dup() {}\n"
    );

    // With `all` a repeated search replaces every occurrence.
    let all = invoke(
        &mut server,
        "file_edit",
        json!({
            "path": "code.txt",
            "tag": tag_of(&edited),
            "edits": [{ "search": "fn dup() {}", "replace": "fn done() {}", "all": true }]
        }),
    );
    assert_eq!(all["isError"], false, "{all}");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("code.txt")).unwrap(),
        "fn a() { 2 }\nfn done() {}\nfn done() {}\n"
    );
}

#[test]
fn refuses_an_edit_against_a_stale_version_and_leaves_the_file_alone() {
    let (dir, mut server) = server();
    std::fs::write(dir.path().join("code.txt"), "one\ntwo\n").unwrap();
    let read = invoke(&mut server, "file_read", json!({ "path": "code.txt" }));
    std::fs::write(dir.path().join("code.txt"), "changed elsewhere\n").unwrap();
    let edits = json!([{ "start_line": 1, "end_line": 1, "content": "x" }]);
    let stale = invoke(
        &mut server,
        "file_edit",
        json!({ "path": "code.txt", "tag": tag_of(&read), "edits": edits }),
    );

    assert_eq!(stale["isError"], true);
    assert!(stale["content"].as_str().unwrap().contains("read it again"));
    assert_eq!(
        std::fs::read_to_string(dir.path().join("code.txt")).unwrap(),
        "changed elsewhere\n"
    );
}

#[test]
fn tells_the_model_to_stop_after_repeated_failed_edits_until_it_reads_again() {
    let (dir, mut server) = server();
    std::fs::write(dir.path().join("code.txt"), "one\n").unwrap();
    let bad = json!({ "path": "code.txt", "tag": "00000000", "edits": [{ "start_line": 1, "end_line": 1, "content": "x" }] });
    let first = invoke(&mut server, "file_edit", bad.clone());
    invoke(&mut server, "file_edit", bad.clone());
    let third = invoke(&mut server, "file_edit", bad.clone());
    assert!(!first["content"]
        .as_str()
        .unwrap()
        .contains("several edits in a row"));
    assert!(third["content"]
        .as_str()
        .unwrap()
        .contains("several edits in a row"));

    invoke(&mut server, "file_read", json!({ "path": "code.txt" }));
    let after_read = invoke(&mut server, "file_edit", bad);
    assert!(!after_read["content"]
        .as_str()
        .unwrap()
        .contains("several edits in a row"));
}

#[test]
fn an_edit_obeys_the_same_path_rules_as_a_write() {
    let (dir, mut server) = server();
    let edits = json!([{ "start_line": 1, "end_line": 1, "content": "X=2" }]);
    let denied = invoke(
        &mut server,
        "file_edit",
        json!({ "path": ".env", "tag": "00000000", "edits": edits }),
    );
    assert_eq!(denied["isError"], true);
    assert!(denied["content"]
        .as_str()
        .unwrap()
        .contains("Denied by policy"));
    assert_eq!(
        std::fs::read_to_string(dir.path().join(".env")).unwrap(),
        "SECRET=1"
    );
}

#[test]
fn file_previews_keep_eof_and_only_version_complete_editable_text() {
    let (dir, mut server) = server();
    let file = dir.path().join("preview.txt");
    let mut preview = |body: &str| {
        std::fs::write(&file, body).unwrap();
        let result = invoke(
            &mut server,
            "file_read",
            json!({ "path": "preview.txt", "format": "preview" }),
        );
        assert_eq!(result["isError"], false);
        serde_json::from_str::<Value>(result["content"].as_str().unwrap()).unwrap()
    };
    for body in ["", "no newline", "two\n\n", "windows\r\n"] {
        let read = preview(body);
        assert_eq!(read["complete"], true);
        assert_eq!(read["totalLines"], body.lines().count());
        assert_eq!(read["tag"], crate::edit::tag(body));
        assert_eq!(read["text"], body.replace("\r\n", "\n"));
    }
    for body in ["mixed\r\nlines\n", "binary\0data", "bare\rcarriage"] {
        assert!(preview(body).get("tag").is_none());
    }
    for body in ["line\n".repeat(2001), "文".repeat(90_000)] {
        let read = preview(&body);
        assert_eq!(read["complete"], false);
        assert_eq!(read["totalLines"], body.lines().count());
        assert!(read.get("tag").is_none());
        assert!(body.starts_with(read["text"].as_str().unwrap()));
    }
}

#[test]
fn a_tagged_save_does_not_recreate_a_removed_file() {
    let (dir, mut server) = server();
    let file = dir.path().join("note.txt");
    let read = invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    std::fs::remove_file(&file).unwrap();
    let result = invoke(
        &mut server,
        "file_write",
        json!({ "path": "note.txt", "tag": tag_of(&read), "content": "stale" }),
    );
    assert_eq!(result["isError"], true);
    assert!(!file.exists());
}

#[cfg(windows)]
#[test]
fn a_locked_preview_survives_a_failed_save_and_can_be_retried() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

    let (dir, mut server) = server();
    let file = dir.path().join("note.txt");
    let read = invoke(
        &mut server,
        "file_read",
        json!({ "path": "note.txt", "format": "preview" }),
    );
    let preview: Value = serde_json::from_str(read["content"].as_str().unwrap()).unwrap();
    let edit = json!({ "path": "note.txt", "tag": preview["tag"], "content": "updated" });
    let handle = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&file)
        .unwrap();
    let refused = invoke(&mut server, "file_write", edit.clone());
    assert_eq!(refused["isError"], true, "{refused}");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "hello");
    drop(handle);
    let saved = invoke(&mut server, "file_write", edit);
    assert_eq!(saved["isError"], false, "{saved}");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "updated");
}

#[test]
fn reads_a_window_of_a_long_file() {
    let (dir, mut server) = server();
    let body: String = (1..=50).map(|n| format!("line {n}\n")).collect();
    std::fs::write(dir.path().join("long.txt"), body).unwrap();
    let window = invoke(
        &mut server,
        "file_read",
        json!({ "path": "long.txt", "start_line": 10, "line_count": 2 }),
    );
    let shown = window["content"].as_str().unwrap();
    assert!(shown.contains("10: line 10\n11: line 11\n"), "{shown}");
    assert!(!shown.contains("12: "), "{shown}");
    assert!(shown.contains("showing lines 10-11 of 50"), "{shown}");
}

#[test]
fn a_change_carries_its_diff_and_can_be_rolled_back() {
    let (dir, mut server) = server();
    let file = dir.path().join("note.txt");
    let read = invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    let written = invoke(
        &mut server,
        "file_write",
        json!({ "path": "note.txt", "content": "hello\nworld\n", "tag": tag_of(&read) }),
    );
    let review = &written["review"];
    assert_eq!(
        (review["added"].as_u64(), review["removed"].as_u64()),
        (Some(1), Some(0))
    );
    assert!(review["diff"].as_str().unwrap().contains("+world"));

    let done = call(
        &mut server,
        "review.rollback",
        json!({ "snapshot": review["snapshot"] }),
    );
    assert_eq!(done["status"], "rolled_back");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "hello");
    let again = call(
        &mut server,
        "review.rollback",
        json!({ "snapshot": review["snapshot"] }),
    );
    assert_eq!(again["status"], "unknown");
}

#[test]
fn rolling_back_a_created_file_removes_it() {
    let (dir, mut server) = server();
    let written = invoke(
        &mut server,
        "file_write",
        json!({ "path": "new/made.txt", "content": "x\n" }),
    );
    assert_eq!(written["review"]["created"], true);
    call(
        &mut server,
        "review.rollback",
        json!({ "snapshot": written["review"]["snapshot"] }),
    );
    assert!(!dir.path().join("new/made.txt").exists());
}

#[test]
fn a_rollback_refuses_to_overwrite_later_work() {
    let (dir, mut server) = server();
    let file = dir.path().join("note.txt");
    let read = invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    let written = invoke(
        &mut server,
        "file_write",
        json!({ "path": "note.txt", "content": "agent\n", "tag": tag_of(&read) }),
    );
    std::fs::write(&file, "edited by the user afterwards\n").unwrap();
    let refused = call(
        &mut server,
        "review.rollback",
        json!({ "snapshot": written["review"]["snapshot"] }),
    );
    assert_eq!(refused["status"], "conflict");
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "edited by the user afterwards\n"
    );
}

#[test]
fn planning_offers_and_allows_only_reading() {
    let (dir, mut server) = server();
    call(&mut server, "mode.set", json!({ "mode": "plan" }));
    let offered = call(&mut server, "tools.list", Value::Null);
    let names: Vec<_> = offered["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    let core_reading: Vec<_> = crate::bundle::READING
        .iter()
        .filter(|name| **name != "tool_search" && **name != "kb_search")
        .map(|name| (*name).to_owned())
        .collect();
    assert_eq!(names, core_reading);

    assert_eq!(
        invoke(&mut server, "file_read", json!({ "path": "note.txt" }))["isError"],
        false
    );
    let write = invoke(
        &mut server,
        "file_write",
        json!({ "path": "note.txt", "content": "x" }),
    );
    assert!(write["content"].as_str().unwrap().contains("planning mode"));
    let run = invoke(
        &mut server,
        "shell_run",
        json!({ "command": "echo x > made.txt" }),
    );
    assert_eq!(run["status"], "completed");
    assert_eq!(run["isError"], true);
    assert_eq!(
        std::fs::read_to_string(dir.path().join("note.txt")).unwrap(),
        "hello"
    );
    assert!(!dir.path().join("made.txt").exists());

    call(&mut server, "mode.set", json!({ "mode": "agent" }));
    let read = invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    assert_eq!(
        invoke(
            &mut server,
            "file_write",
            json!({ "path": "note.txt", "content": "x", "tag": tag_of(&read) })
        )["isError"],
        false
    );
}

#[test]
fn a_step_allows_only_its_own_tools_and_an_approval_is_kept() {
    let (dir, mut server) = server();
    call(
        &mut server,
        "mode.set",
        json!({ "mode": "step", "procedure": "fix-defect", "step": 3 }),
    );
    let write = invoke(
        &mut server,
        "file_write",
        json!({ "path": "note.txt", "content": "x" }),
    );
    assert_eq!(write["isError"], true);
    assert_eq!(
        std::fs::read_to_string(dir.path().join("note.txt")).unwrap(),
        "hello"
    );
    assert_eq!(
        invoke(&mut server, "shell_run", json!({ "command": "echo hi" }))["status"],
        "approval_required"
    );

    let recorded = call(
        &mut server,
        "approval.record",
        json!({ "title": "step 1", "text": "root cause: x", "by": "octo" }),
    );
    assert_eq!(recorded["stored"], true);
    let log = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    assert!(
        log.contains("\"tool\":\"approval\"") && log.contains("by octo"),
        "{log}"
    );
}

#[test]
fn a_signed_bundle_replaces_the_procedures_and_a_bad_one_changes_nothing() {
    use crate::bundle::tests::{sample, sign};
    let (dir, mut server) = server();
    server.policy_key = Some(
        crate::bundle::tests::signing_key()
            .verifying_key()
            .to_bytes(),
    );
    let far = u64::MAX / 2;

    let text = sample(2, far);
    let tampered = text.replace("发布流程", "别的流程");
    let refused = server.handle_line(
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "policy.load", "params": { "bundle": tampered, "signature": sign(&text) } }).to_string(),
    );
    assert!(refused.contains("does not match"), "{refused}");
    assert_eq!(call(&mut server, "policy.get", Value::Null)["version"], 0);

    let loaded = call(
        &mut server,
        "policy.load",
        json!({ "bundle": text, "signature": sign(&text) }),
    );
    assert_eq!(loaded["version"], 2);
    assert_eq!(loaded["procedures"][0]["id"], "release");

    let step = call(
        &mut server,
        "mode.set",
        json!({ "mode": "step", "procedure": "release", "step": 0 }),
    );
    assert_eq!(step["step"]["title"], "检查");
    let run = invoke(&mut server, "shell_run", json!({ "command": "echo x" }));
    assert_eq!(run["isError"], true);

    let older = sample(1, far);
    let replayed = server.handle_line(
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "policy.load", "params": { "bundle": older, "signature": sign(&older) } }).to_string(),
    );
    assert!(replayed.contains("older"), "{replayed}");

    let log = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    assert!(
        log.contains("\"decision\":\"rejected\"") && log.contains("\"decision\":\"loaded\""),
        "{log}"
    );
}

fn approve_args(server: &mut Server, arguments: Value) -> Value {
    let asked = invoke(server, "shell_run", arguments);
    call(
        server,
        "tools.approve",
        json!({ "ticket": asked["ticket"] }),
    )
}

fn approve(server: &mut Server, command: &str) -> Value {
    approve_args(server, json!({ "command": command }))
}

#[test]
fn a_policy_denial_names_who_can_approve_it() {
    use crate::bundle::tests::{sample, sign};
    let (_dir, _outside, mut server) = watched();
    server.policy_key = Some(
        crate::bundle::tests::signing_key()
            .verifying_key()
            .to_bytes(),
    );
    let mut bundle: Value = serde_json::from_str(&sample(1, u64::MAX / 2)).unwrap();
    bundle["approvers"] = json!(["boss", "deputy"]);
    bundle["permissions"] =
        json!({ "rules": [{ "effect": "deny", "kind": "command", "pattern": "rm" }] });
    let text = bundle.to_string();
    let loaded = call(
        &mut server,
        "policy.load",
        json!({ "bundle": text, "signature": sign(&text) }),
    );
    assert_eq!(loaded["approvers"], json!(["boss", "deputy"]), "{loaded}");

    let refused = invoke(
        &mut server,
        "shell_run",
        json!({ "command": "rm -rf target" }),
    );
    let content = refused["content"].as_str().unwrap();
    assert!(
        content.contains("Denied by policy") && content.contains("ask boss or deputy"),
        "{content}"
    );

    // The built-in policy knows no approvers: its summary is an empty list.
    let (_dir2, _outside2, mut plain) = watched();
    let summary = call(&mut plain, "policy.get", Value::Null);
    assert_eq!(summary["approvers"], json!([]), "{summary}");
}

#[test]
fn a_managed_core_without_a_bundle_is_read_only_until_one_loads() {
    use crate::bundle::tests::{sample, sign};
    let (_dir, _outside, mut server) = watched();
    server.policy_key = Some(
        crate::bundle::tests::signing_key()
            .verifying_key()
            .to_bytes(),
    );

    // No bundle ever loaded: writing and commands are refused with the reason,
    // while reading stays open — the same posture an expired bundle degrades to.
    let written = invoke(
        &mut server,
        "file_write",
        json!({ "path": "new.txt", "content": "x" }),
    );
    let content = written["content"].as_str().unwrap_or_default();
    assert!(
        content.contains("no policy bundle is in force yet"),
        "{content}"
    );
    let command = invoke(&mut server, "shell_run", json!({ "command": "echo hi" }));
    let content = command["content"].as_str().unwrap_or_default();
    assert!(
        content.contains("no policy bundle is in force yet"),
        "{content}"
    );
    let read = invoke(&mut server, "file_list", json!({ "path": "." }));
    assert!(
        !read["content"]
            .as_str()
            .unwrap_or_default()
            .contains("no policy bundle"),
        "reading stays open: {read}"
    );
    let summary = call(&mut server, "policy.get", Value::Null);
    assert_eq!(summary["degraded"], json!(true), "{summary}");

    // A valid bundle lifts the degradation at once: the check is derived, not latched.
    let text = sample(1, u64::MAX / 2);
    let loaded = call(
        &mut server,
        "policy.load",
        json!({ "bundle": text, "signature": sign(&text) }),
    );
    assert!(loaded.get("degraded").is_none(), "{loaded}");
    let written = invoke(
        &mut server,
        "file_write",
        json!({ "path": "new.txt", "content": "x" }),
    );
    assert!(
        !written["content"]
            .as_str()
            .unwrap_or_default()
            .contains("no policy bundle"),
        "{written}"
    );
}

#[test]
fn outside_content_drops_high_risk_calls_to_asks_for_a_bounded_window() {
    let (_dir, outside, server) = watched();
    let mut server = server.with_sessions(Some(outside.path().join("sessions")));
    call(
        &mut server,
        "sessions.unlock",
        json!({ "key": "07".repeat(32) }),
    );
    let id = "11111111-2222-3333-4444-555555555555";
    let say = |server: &mut Server, from: usize| {
        call(
            server,
            "sessions.append",
            json!({ "id": id, "title": "T", "from": from, "messages": [{ "role": "user", "content": "hi" }] }),
        )
    };

    // file_write normally runs without asking.
    let wrote = invoke(
        &mut server,
        "file_write",
        json!({ "path": "one.txt", "content": "one" }),
    );
    assert_eq!(wrote["isError"], false, "{wrote}");

    // Outside content enters: writes and commands drop to asks naming the source.
    call(
        &mut server,
        "content.untrusted",
        json!({ "source": "web_fetch" }),
    );
    let asked = invoke(
        &mut server,
        "file_write",
        json!({ "path": "two.txt", "content": "two" }),
    );
    assert_eq!(
        asked["status"].as_str(),
        Some("approval_required"),
        "{asked}"
    );
    assert_eq!(asked["untrusted"].as_str(), Some("web_fetch"), "{asked}");
    let asked = invoke(&mut server, "shell_run", json!({ "command": "echo hi" }));
    assert_eq!(
        asked["status"].as_str(),
        Some("approval_required"),
        "{asked}"
    );
    assert_eq!(asked["untrusted"].as_str(), Some("web_fetch"), "{asked}");
    // Reading is untouched.
    let read = invoke(&mut server, "file_read", json!({ "path": "one.txt" }));
    assert_eq!(read["isError"], false, "{read}");

    // The window covers the tainted turn and the next two user messages.
    say(&mut server, 0);
    say(&mut server, 1);
    let asked = invoke(
        &mut server,
        "file_write",
        json!({ "path": "three.txt", "content": "three" }),
    );
    assert_eq!(
        asked["status"].as_str(),
        Some("approval_required"),
        "{asked}"
    );
    say(&mut server, 2);
    let ran = invoke(
        &mut server,
        "file_write",
        json!({ "path": "four.txt", "content": "four" }),
    );
    assert_eq!(ran["isError"], false, "{ran}");
}

#[test]
fn machine_written_user_messages_never_spend_the_untrusted_window() {
    let (_dir, outside, server) = watched();
    let mut server = server.with_sessions(Some(outside.path().join("sessions")));
    call(
        &mut server,
        "sessions.unlock",
        json!({ "key": "07".repeat(32) }),
    );
    let id = "11111111-2222-3333-4444-555555555555";
    // Three machine-written user messages in a row: a cut-off continuation, the
    // verifier's feedback, a stop hook's follow-up. None of them is the person
    // coming back, so the window must still be open afterwards.
    call(
        &mut server,
        "content.untrusted",
        json!({ "source": "web_fetch" }),
    );
    for from in 0..3 {
        call(
            &mut server,
            "sessions.append",
            json!({ "id": id, "title": "T", "from": from, "messages": [
                { "role": "user", "content": "[the machine continues]", "continuation": true }
            ] }),
        );
    }
    let asked = invoke(
        &mut server,
        "file_write",
        json!({ "path": "still.txt", "content": "still" }),
    );
    assert_eq!(
        asked["status"].as_str(),
        Some("approval_required"),
        "{asked}"
    );
    // A real message of the person's does count, three of them close the window.
    for from in 3..6 {
        call(
            &mut server,
            "sessions.append",
            json!({ "id": id, "title": "T", "from": from, "messages": [
                { "role": "user", "content": "the person writes" }
            ] }),
        );
    }
    let ran = invoke(
        &mut server,
        "file_write",
        json!({ "path": "after.txt", "content": "after" }),
    );
    assert_eq!(ran["isError"], false, "{ran}");
}

#[test]
fn outside_content_never_carries_a_covering_rule_into_the_ask() {
    let (_dir, _outside, mut server) = watched();
    // A project rule lets confined commands run without asking: the ask then
    // names the covering rule so the host may skip it.
    call(
        &mut server,
        "rules.set",
        json!({ "project": { "rules": [{ "effect": "allow", "kind": "command", "pattern": "echo*" }] } }),
    );
    let asked = invoke(&mut server, "shell_run", json!({ "command": "echo hi" }));
    assert_eq!(
        asked["status"].as_str(),
        Some("approval_required"),
        "{asked}"
    );
    assert!(asked.get("preapproved").is_some(), "{asked}");

    call(&mut server, "content.untrusted", json!({ "source": "mcp" }));
    let asked = invoke(&mut server, "shell_run", json!({ "command": "echo hi" }));
    assert_eq!(
        asked["status"].as_str(),
        Some("approval_required"),
        "{asked}"
    );
    assert!(asked.get("preapproved").is_none(), "{asked}");
    assert_eq!(asked["untrusted"].as_str(), Some("mcp"), "{asked}");
}

/// A server whose audit log lives outside the workspace, as it does in
/// use, so the log's own growth is not mistaken for the command's work.
fn watched() -> (TempDir, TempDir, Server) {
    let dir = TempDir::new("watched");
    let outside = TempDir::new("watched-audit");
    std::fs::write(dir.path().join("note.txt"), "hello").unwrap();
    let server = Server::new(
        Workspace::open(dir.path()).unwrap(),
        Audit::to_file(&outside.path().join("audit.jsonl")).unwrap(),
        Snapshots::new(None),
        None,
    );
    (dir, outside, server)
}

#[test]
fn a_command_reports_the_files_it_changed() {
    let (_dir, _outside, mut server) = watched();
    let quiet = approve(&mut server, "echo hi");
    assert!(quiet.get("changed").is_none(), "{quiet}");
    assert_eq!(quiet["isError"], false, "{quiet}");

    let ran = approve(&mut server, "echo changed-by-command > note.txt");
    assert_eq!(
        ran["changed"],
        json!([{ "path": "note.txt", "kind": "modified" }])
    );
    assert_eq!(ran["isError"], false);
    assert!(ran["content"]
        .as_str()
        .unwrap()
        .contains("modified note.txt"));
    assert!(ran.get("violation").is_none());
}

#[test]
fn changing_files_by_command_in_a_step_without_edits_is_flagged() {
    let (_dir, outside, mut server) = watched();
    // The built-in procedure's last step allows commands but neither editing tool.
    call(
        &mut server,
        "mode.set",
        json!({ "mode": "step", "procedure": "fix-defect", "step": 3 }),
    );
    let ran = approve(&mut server, "echo sneaky > made.txt");
    assert_eq!(ran["violation"], true);
    assert_eq!(ran["isError"], true);
    assert!(ran["content"]
        .as_str()
        .unwrap()
        .contains("[step violation]"));
    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    assert!(
        log.contains("\"decision\":\"violation\"") && log.contains("added made.txt"),
        "{log}"
    );

    let clean = approve(&mut server, "echo only-output");
    assert!(clean.get("violation").is_none(), "{clean}");
    assert_eq!(clean["isError"], false);

    // Outside such a step the same command is simply reported.
    call(&mut server, "mode.set", json!({ "mode": "agent" }));
    let free = approve(&mut server, "echo fine > other.txt");
    assert_eq!(free["changed"][0]["path"], "other.txt");
    assert!(free.get("violation").is_none());
}

#[test]
fn every_record_names_the_project_and_whoever_is_signed_in() {
    let (_dir, outside, mut server) = watched();
    server.audit = Audit::to_file(&outside.path().join("named.jsonl"))
        .unwrap()
        .for_project("shop");
    invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    call(&mut server, "actor.set", json!({ "actor": "octo" }));
    invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    let log = std::fs::read_to_string(outside.path().join("named.jsonl")).unwrap();
    let lines: Vec<Value> = log
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        (lines[0]["project"].as_str(), lines[0]["actor"].as_str()),
        (Some("shop"), Some(""))
    );
    assert_eq!(lines[1]["actor"], "octo");
}

#[test]
fn a_subagents_records_name_it_and_survive_a_change_of_actor() {
    let (_dir, outside, mut server) = watched();
    server.audit = Audit::to_file(&outside.path().join("agent.jsonl"))
        .unwrap()
        .for_project("shop");
    invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    call(&mut server, "agent.set", json!({ "agent": "sa-1a2b3c4d" }));
    call(&mut server, "actor.set", json!({ "actor": "octo" }));
    invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    call(
        &mut server,
        "subagent.record",
        json!({ "target": "sa-1a2b3c4d", "decision": "merged", "detail": "a.txt" }),
    );
    assert!(server
        .handle_line(
            &json!({ "jsonrpc": "2.0", "id": 99, "method": "subagent.record", "params": { "target": "x", "decision": "approved" } })
                .to_string()
        )
        .contains("not a subagent action"));
    let log = std::fs::read_to_string(outside.path().join("agent.jsonl")).unwrap();
    let lines: Vec<Value> = log
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(lines[0].get("agent").is_none(), "{}", lines[0]);
    assert_eq!(
        (lines[1]["agent"].as_str(), lines[1]["actor"].as_str()),
        (Some("sa-1a2b3c4d"), Some("octo"))
    );
    assert_eq!(
        (
            lines[2]["tool"].as_str(),
            lines[2]["decision"].as_str(),
            lines[2]["target"].as_str()
        ),
        (Some("subagent"), Some("merged"), Some("sa-1a2b3c4d"))
    );
    assert_eq!(lines.len(), 3);
}

#[test]
fn writable_subagents_count_as_edits() {
    let host = |server: &mut Server| -> Vec<String> {
        let names = json!(["delegate", "subagent_merge", "subagent_discard", "explore"]);
        call(server, "tools.host", json!({ "names": names }))["allowed"]
            .as_array()
            .unwrap()
            .iter()
            .map(|name| name.as_str().unwrap().to_owned())
            .collect()
    };
    let (_dir, _outside, mut server) = project_workspace();
    // A managed core with no bundle in force is read-only; the open bundle is
    // what free delegation looks like.
    issue(&mut server, 1, Some("acme/app"), None);
    assert_eq!(
        host(&mut server),
        ["delegate", "subagent_merge", "subagent_discard", "explore"]
    );
    // Planning changes nothing, so it starts no writer and merges nothing; it may still throw one away.
    call(&mut server, "mode.set", json!({ "mode": "plan" }));
    assert_eq!(host(&mut server), ["subagent_discard", "explore"]);
    call(&mut server, "mode.set", json!({ "mode": "agent" }));
    // Whoever may not edit may not delegate edits either.
    call(
        &mut server,
        "rules.set",
        json!({ "user": { "rules": [ { "effect": "deny", "kind": "tool", "pattern": "file_edit" } ] } }),
    );
    assert_eq!(host(&mut server), ["subagent_discard", "explore"]);
    call(&mut server, "rules.set", json!({}));
    issue(&mut server, 2, Some("acme/app"), Some("reader"));
    assert_eq!(host(&mut server), ["subagent_discard", "explore"]);
}

/// A command that asks the proxy it was given for `url` and prints what came back.
fn fetch(url: &str) -> String {
    format!(
        "node -e \"const p=new URL(process.env.HTTP_PROXY);require('http').get({{host:p.hostname,port:p.port,path:'{url}'}},r=>{{let b='';r.on('data',d=>b+=d).on('end',()=>console.log(r.statusCode,b.trim()))}})\""
    )
}

#[test]
fn a_command_is_pointed_at_the_proxy_and_blocked_destinations_are_recorded() {
    let (_dir, outside, mut server) = watched();
    let ran = approve(&mut server, &fetch("http://not-allowed.example/x"));
    let content = ran["content"].as_str().unwrap();
    assert!(content.contains("403 blocked by policy"), "{content}");
    assert!(content.contains("[network]"), "{content}");
    assert_eq!(ran["blocked"], json!(["not-allowed.example:80"]));
    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    assert!(
        log.contains("\"tool\":\"network\"")
            && log.contains("\"decision\":\"denied\"")
            && log.contains("not-allowed.example:80"),
        "{log}"
    );
}

#[test]
fn this_machines_own_destinations_count_only_until_an_organization_policy_arrives() {
    use crate::bundle::tests::{sample, sign};
    let (_dir, _outside, server) = watched();
    let mut server =
        server.with_extra_hosts(vec!["mine.example".to_owned(), "not a host".to_owned()]);
    server.policy_key = Some(
        crate::bundle::tests::signing_key()
            .verifying_key()
            .to_bytes(),
    );

    let before = call(&mut server, "policy.get", Value::Null);
    let allowed = before["network"]["allow"].as_array().unwrap();
    assert!(allowed.contains(&json!("mine.example")) && allowed.contains(&json!("github.com")));
    assert!(!allowed.contains(&json!("not a host")));
    assert_ne!(before["network"]["state"], "open");
    #[cfg(windows)]
    if crate::mxc::available() {
        assert_eq!(before["network"]["state"], "enforced");
    }

    let mut bundle: Value = serde_json::from_str(&sample(1, u64::MAX / 2)).unwrap();
    bundle["network"] = json!({ "mode": "allowlist", "allow": ["git.corp.example"] });
    let text = bundle.to_string();
    call(
        &mut server,
        "policy.load",
        json!({ "bundle": text, "signature": sign(&text) }),
    );
    let after = call(&mut server, "policy.get", Value::Null);
    assert_eq!(after["network"]["allow"], json!(["git.corp.example"]));
}

#[test]
fn an_open_network_policy_gives_commands_no_proxy() {
    use crate::bundle::tests::{sample, sign};
    let (_dir, _outside, mut server) = watched();
    server.policy_key = Some(
        crate::bundle::tests::signing_key()
            .verifying_key()
            .to_bytes(),
    );
    let mut bundle: Value = serde_json::from_str(&sample(1, u64::MAX / 2)).unwrap();
    bundle["network"] = json!({ "mode": "open", "allow": [] });
    let text = bundle.to_string();
    call(
        &mut server,
        "policy.load",
        json!({ "bundle": text, "signature": sign(&text) }),
    );
    assert_eq!(
        call(&mut server, "policy.get", Value::Null)["network"]["state"],
        "open"
    );
    let ran = approve(
        &mut server,
        "node -e \"console.log('proxy=' + (process.env.HTTP_PROXY ?? 'none'))\"",
    );
    assert!(
        ran["content"].as_str().unwrap().contains("proxy=none"),
        "{ran}"
    );
}

fn git(dir: &std::path::Path, arguments: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "-c",
            "init.defaultBranch=main",
        ])
        .args(arguments)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {arguments:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

/// A workspace that is a repository with one commit on `main`, whose
/// origin names a repository on the host, and a bare repository standing
/// in for that host. Returns the stand-in's location.
fn repository(dir: &TempDir, server: &mut Server) -> std::path::PathBuf {
    let hosted = dir.path().join(".hosted");
    let bare = hosted.join("acme").join("app.git");
    std::fs::create_dir_all(&bare).unwrap();
    git(&bare, &["init", "--bare", "--quiet"]);
    git(dir.path(), &["init", "--quiet"]);
    std::fs::write(dir.path().join(".gitignore"), ".hosted/\n").unwrap();
    git(dir.path(), &["add", "-A"]);
    git(dir.path(), &["commit", "--quiet", "-m", "first"]);
    git(
        dir.path(),
        &["remote", "add", "origin", "https://github.com/acme/app.git"],
    );
    let base = format!(
        "file:///{}/",
        hosted
            .to_string_lossy()
            .replace('\\', "/")
            .trim_start_matches('/')
    );
    call(
        server,
        "git.configure",
        json!({ "enabled": true, "host": "github.com", "baseUrl": base }),
    );
    bare
}

fn submit(server: &mut Server) -> Value {
    invoke(
        server,
        "git_submit",
        json!({ "title": "Add the thing", "body": "Because." }),
    )
}

#[test]
fn submitting_is_offered_only_once_the_host_can_issue_credentials() {
    let (dir, _outside, mut server) = watched();
    let names = |server: &mut Server| -> Vec<String> {
        call(server, "tools.list", Value::Null)["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned())
            .collect()
    };
    assert!(!names(&mut server).contains(&"git_submit".to_owned()));
    assert!(submit(&mut server)["content"]
        .as_str()
        .unwrap()
        .contains("signed in"));
    // Without the sanctioned route, pushing by command is still the person's call.
    assert_eq!(
        invoke(
            &mut server,
            "shell_run",
            json!({ "command": "git push origin main" })
        )["status"],
        "approval_required"
    );

    repository(&dir, &mut server);
    assert!(names(&mut server).contains(&"git_submit".to_owned()));
    let pushed = invoke(
        &mut server,
        "shell_run",
        json!({ "command": "git push origin main" }),
    );
    assert_eq!(pushed["status"], "completed");
    assert!(
        pushed["content"].as_str().unwrap().contains("git_submit"),
        "{pushed}"
    );
}

#[test]
fn deferred_runner_submission_hides_submit_and_denies_push_even_with_a_git_host() {
    let (dir, _outside, mut server) = watched();
    repository(&dir, &mut server);
    let names = |server: &mut Server| -> Vec<String> {
        call(server, "tools.list", Value::Null)["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned())
            .collect()
    };
    assert!(names(&mut server).contains(&"git_submit".to_owned()));

    let deferred = call(&mut server, "submission.defer", Value::Null);
    assert_eq!(deferred["deferred"], true);
    assert!(!names(&mut server).contains(&"git_submit".to_owned()));
    let submitting = submit(&mut server);
    assert_eq!(submitting["isError"], true);
    assert!(
        submitting["content"].as_str().unwrap().contains("deferred"),
        "{submitting}"
    );

    let pushed = invoke(
        &mut server,
        "shell_run",
        json!({ "command": "git push origin main" }),
    );
    assert_eq!(pushed["status"], "completed");
    assert_eq!(pushed["isError"], true);
    assert!(
        pushed["content"].as_str().unwrap().contains("deferred"),
        "{pushed}"
    );

    // Hardening is one-way: a later host configuration cannot hand the
    // submission route back to the agent inside the same core.
    let configured = call(
        &mut server,
        "git.configure",
        json!({ "enabled": true, "host": "github.com" }),
    );
    assert_eq!(configured["enabled"], false);
    assert!(!names(&mut server).contains(&"git_submit".to_owned()));
}

#[test]
fn a_protected_branch_cannot_be_submitted() {
    let (dir, _outside, mut server) = watched();
    repository(&dir, &mut server);
    let refused = submit(&mut server);
    assert_eq!(refused["isError"], true);
    assert!(
        refused["content"]
            .as_str()
            .unwrap()
            .contains("git switch -c"),
        "{refused}"
    );
}

#[test]
fn an_approved_submission_pushes_only_its_own_branch_using_a_credential_it_never_records() {
    let (dir, outside, mut server) = watched();
    let bare = repository(&dir, &mut server);
    git(dir.path(), &["switch", "--quiet", "-c", "feature/thing"]);
    std::fs::write(dir.path().join("thing.txt"), "new").unwrap();
    git(dir.path(), &["add", "-A"]);
    git(dir.path(), &["commit", "--quiet", "-m", "add thing"]);
    let head = git(dir.path(), &["rev-parse", "HEAD"]);

    let asked = submit(&mut server);
    assert_eq!(asked["status"], "approval_required", "{asked}");
    assert!(
        asked["target"]
            .as_str()
            .unwrap()
            .starts_with("acme/app: feature/thing"),
        "{asked}"
    );
    // Nothing has left the machine yet.
    assert!(git(&bare, &["branch", "--list"]).is_empty());

    // A credential offered before the person has approved is not accepted.
    let early = server.handle_line(
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools.resume", "params": { "ticket": asked["ticket"], "token": "tok" } }).to_string(),
    );
    assert!(early.contains("unknown or already used ticket"), "{early}");
    assert!(git(&bare, &["branch", "--list"]).is_empty());

    let asked = submit(&mut server);
    let approved = call(
        &mut server,
        "tools.approve",
        json!({ "ticket": asked["ticket"] }),
    );
    assert_eq!(approved["status"], "credential_required", "{approved}");
    assert_eq!(
        (approved["repo"].as_str(), approved["branch"].as_str()),
        (Some("acme/app"), Some("feature/thing"))
    );

    // The stand-in is reached as a local path, which makes Git for Windows start its bundled
    // shell, and that shell cannot start inside the sandbox. Pushes to a real host go over
    // HTTPS and do not use it; on Windows that path is checked against a real host by hand.
    if cfg!(windows) {
        return;
    }
    let done = call(
        &mut server,
        "tools.resume",
        json!({ "ticket": approved["ticket"], "token": "secret-token-value" }),
    );
    assert_eq!(done["isError"], false, "{done}");
    assert_eq!(done["submitted"]["title"], "Add the thing");
    assert_eq!(done["submitted"]["commit"], head);
    assert_eq!(git(&bare, &["rev-parse", "feature/thing"]), head);
    assert_eq!(
        git(&bare, &["branch", "--list"])
            .trim_start_matches("* ")
            .trim(),
        "feature/thing"
    );

    // The ticket worked once, and the credential is nowhere in the record.
    let again = server.handle_line(
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools.resume", "params": { "ticket": approved["ticket"], "token": "x" } }).to_string(),
    );
    assert!(again.contains("unknown or already used ticket"), "{again}");
    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    assert!(log.contains("\"decision\":\"pushed\""), "{log}");
    assert!(!log.contains("secret-token-value"), "{log}");
}

#[test]
fn a_submission_stamps_the_commit_with_its_provenance() {
    let (dir, _outside, mut server) = watched();
    repository(&dir, &mut server);
    git(dir.path(), &["switch", "--quiet", "-c", "feature/thing"]);
    std::fs::write(dir.path().join("thing.txt"), "new").unwrap();
    git(dir.path(), &["add", "-A"]);
    git(dir.path(), &["commit", "--quiet", "-m", "add thing"]);
    let head = git(dir.path(), &["rev-parse", "HEAD"]);

    call(
        &mut server,
        "submit.context",
        json!({ "session": "sess-1", "model": "test-model" }),
    );
    let asked = submit(&mut server);
    let approved = call(
        &mut server,
        "tools.approve",
        json!({ "ticket": asked["ticket"] }),
    );
    assert_eq!(approved["status"], "credential_required", "{approved}");

    // Reaching the credential question means precheck ran: the tip it pinned
    // is the stamped rewrite, not the commit as it was made.
    let stamped = git(dir.path(), &["rev-parse", "HEAD"]);
    assert_ne!(stamped, head);
    let message = git(dir.path(), &["log", "-1", "--format=%B"]);
    assert!(message.contains("Kaelvik-Session: sess-1"), "{message}");
    assert!(message.contains("Kaelvik-Model: test-model"), "{message}");
    assert!(message.contains("AI-Generated: kaelvik"), "{message}");
    // The tree is untouched: only the message changed.
    assert_eq!(git(dir.path(), &["status", "--porcelain"]), "");
}

#[test]
fn a_busy_submission_stage_does_not_consume_an_approved_ticket() {
    let (dir, _outside, mut server) = gated(json!([
        { "title": "perhaps slow", "command": "node check.js" },
    ]));
    commit(
        &dir,
        "check.js",
        "if (require('fs').existsSync('slow.flag')) setTimeout(()=>{},30000);
",
    );
    let first = submit(&mut server);
    let approved = call(
        &mut server,
        "tools.approve",
        json!({ "ticket": first["ticket"] }),
    );
    assert_eq!(approved["status"], "credential_required", "{approved}");

    let (events, received) = std::sync::mpsc::channel();
    server.answer_while_commands_run(events);
    std::fs::write(dir.path().join("slow.flag"), "slow").unwrap();
    let second = server.handle_event(line(
        1,
        "tools.invoke",
        json!({ "name": "git_submit", "arguments": { "title": "Another", "body": "Later." } }),
    ));
    assert!(second.is_empty(), "{second:?}");

    let busy = answers(server.handle_event(line(
        2,
        "tools.resume",
        json!({ "ticket": approved["ticket"], "token": "tok" }),
    )));
    assert_eq!(busy[0]["result"]["isError"], true);
    assert!(busy[0]["result"]["content"]
        .as_str()
        .unwrap()
        .contains("already running"));

    server.handle_event(line(3, "tools.cancel", json!({ "id": 1 })));
    while !server.idle() {
        let event = received
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        server.handle_event(event);
    }
    std::fs::remove_file(dir.path().join("slow.flag")).unwrap();

    // The collision did not spend the approved ticket: using it now starts the
    // push worker rather than failing as an unknown or already used ticket.
    let resumed = server.handle_event(line(
        4,
        "tools.resume",
        json!({ "ticket": approved["ticket"], "token": "tok" }),
    ));
    assert!(resumed.is_empty(), "{resumed:?}");
    let done = answer_to(&mut server, &received, 4);
    assert_eq!(done["status"], "completed", "{done}");
}

#[test]
fn an_approved_push_is_deferred_from_the_core_event_loop() {
    let (dir, _outside, mut server) = watched();
    repository(&dir, &mut server);
    git(dir.path(), &["switch", "--quiet", "-c", "feature/deferred"]);
    commit(
        &dir,
        "deferred.txt",
        "ready
",
    );
    let asked = submit(&mut server);
    let approved = call(
        &mut server,
        "tools.approve",
        json!({ "ticket": asked["ticket"] }),
    );
    assert_eq!(approved["status"], "credential_required", "{approved}");

    let (events, received) = std::sync::mpsc::channel();
    server.answer_while_commands_run(events);
    let resumed = server.handle_event(line(
        1,
        "tools.resume",
        json!({ "ticket": approved["ticket"], "token": "tok" }),
    ));
    assert!(
        resumed.is_empty(),
        "the push answered inside the event loop: {resumed:?}"
    );
    let read = answers(server.handle_event(line(
        2,
        "tools.invoke",
        json!({ "name": "file_read", "arguments": { "path": "note.txt" } }),
    )));
    assert_eq!(read[0]["id"], 2);
    assert!(read[0]["result"]["content"]
        .as_str()
        .unwrap()
        .contains("hello"));

    let done = answer_to(&mut server, &received, 1);
    assert_eq!(done["status"], "completed", "{done}");
    assert!(server.idle());
}

#[test]
fn a_refused_submission_or_one_without_a_credential_pushes_nothing() {
    let (dir, _outside, mut server) = watched();
    let bare = repository(&dir, &mut server);
    git(dir.path(), &["switch", "--quiet", "-c", "fix-1"]);

    let asked = submit(&mut server);
    let refused = call(
        &mut server,
        "tools.reject",
        json!({ "ticket": asked["ticket"] }),
    );
    assert_eq!(refused["isError"], true);

    let asked = submit(&mut server);
    let approved = call(
        &mut server,
        "tools.approve",
        json!({ "ticket": asked["ticket"] }),
    );
    let none = call(
        &mut server,
        "tools.resume",
        json!({ "ticket": approved["ticket"], "error": "not installed on this repository" }),
    );
    assert_eq!(none["isError"], true);
    assert!(
        none["content"]
            .as_str()
            .unwrap()
            .contains("not installed on this repository"),
        "{none}"
    );
    assert!(git(&bare, &["branch", "--list"]).is_empty());
}

/// A repository on a feature branch, with the organization requiring `checks` before submission.
fn gated(checks: Value) -> (TempDir, TempDir, Server) {
    use crate::bundle::tests::{sample, sign};
    let (dir, outside, mut server) = watched();
    server.policy_key = Some(
        crate::bundle::tests::signing_key()
            .verifying_key()
            .to_bytes(),
    );
    let mut bundle: Value = serde_json::from_str(&sample(1, u64::MAX / 2)).unwrap();
    bundle["gates"] = checks;
    let text = bundle.to_string();
    call(
        &mut server,
        "policy.load",
        json!({ "bundle": text, "signature": sign(&text) }),
    );
    repository(&dir, &mut server);
    git(dir.path(), &["switch", "--quiet", "-c", "feature/work"]);
    (dir, outside, server)
}

fn commit(dir: &TempDir, file: &str, content: &str) {
    std::fs::write(dir.path().join(file), content).unwrap();
    git(dir.path(), &["add", "-A"]);
    git(dir.path(), &["commit", "--quiet", "-m", "change"]);
}

#[test]
fn credentials_in_the_change_stop_a_submission_before_anyone_is_asked() {
    let (dir, outside, mut server) = gated(json!([]));
    commit(
        &dir,
        "config.js",
        "module.exports = {\n  host: 'db',\n  password: 'N3wS3cretValue!!',\n};\n",
    );
    let blocked = submit(&mut server);
    assert_eq!(blocked["status"], "completed", "{blocked}");
    assert_eq!(blocked["isError"], true);
    let content = blocked["content"].as_str().unwrap();
    assert!(
        content.contains("config.js:3 looks like a hard-coded password or secret"),
        "{content}"
    );
    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    assert!(log.contains("\"decision\":\"blocked\""), "{log}");
    // Where it is, never what it is.
    assert!(!content.contains("N3wS3cret") && !log.contains("N3wS3cret"));

    // Deleting it in a later commit is not enough: it would still be pushed inside the history.
    commit(
        &dir,
        "config.js",
        "module.exports = {\n  host: 'db',\n  password: process.env.DB_PASSWORD,\n};\n",
    );
    let still = submit(&mut server);
    assert_eq!(still["isError"], true, "{still}");
    assert!(
        still["content"].as_str().unwrap().contains("config.js:3"),
        "{still}"
    );

    // Rewriting the branch so that no commit ever held it is.
    git(dir.path(), &["reset", "--quiet", "--soft", "HEAD~2"]);
    git(
        dir.path(),
        &["commit", "--quiet", "-m", "config without the secret"],
    );
    assert_eq!(submit(&mut server)["status"], "approval_required");
}

#[test]
fn a_failing_required_check_stops_a_submission_and_says_what_failed() {
    let (dir, outside, mut server) = gated(json!([
        { "title": "unit tests", "command": "node check.js" },
        { "title": "never reached", "command": "node -e \"require('fs').writeFileSync('reached.txt','x')\"" },
    ]));
    commit(
        &dir,
        "check.js",
        "console.log('2 tests, 1 failed: adds numbers'); process.exit(1);\n",
    );
    let blocked = submit(&mut server);
    assert_eq!(blocked["isError"], true, "{blocked}");
    let content = blocked["content"].as_str().unwrap();
    assert!(
        content.contains("required check \"unit tests\" failed")
            && content.contains("1 failed: adds numbers"),
        "{content}"
    );
    assert!(!dir.path().join("reached.txt").exists());
    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    assert!(
        log.contains("\"tool\":\"gate\"") && log.contains("\"decision\":\"failed\""),
        "{log}"
    );
}

#[test]
fn submission_checks_do_not_block_the_core_event_loop() {
    let (dir, _outside, mut server) = gated(json!([
        { "title": "slow tests", "command": "node -e \"setTimeout(()=>{},1000)\"" },
    ]));
    commit(
        &dir,
        "check.js",
        "console.log('all passed');
",
    );
    let (events, received) = std::sync::mpsc::channel();
    server.answer_while_commands_run(events);

    let submitted = server.handle_event(line(
        1,
        "tools.invoke",
        json!({ "name": "git_submit", "arguments": { "title": "Add the thing", "body": "Because." } }),
    ));
    assert!(
        submitted.is_empty(),
        "the checks answered inside the event loop: {submitted:?}"
    );
    let read = answers(server.handle_event(line(
        2,
        "tools.invoke",
        json!({ "name": "file_read", "arguments": { "path": "note.txt" } }),
    )));
    assert_eq!(read[0]["id"], 2);
    assert!(read[0]["result"]["content"]
        .as_str()
        .unwrap()
        .contains("hello"));

    let asked = answer_to(&mut server, &received, 1);
    assert_eq!(asked["status"], "approval_required", "{asked}");
    assert_eq!(asked["checks"], json!(["credential scan", "slow tests"]));
    assert!(server.idle());
}

#[test]
fn cancelling_submission_checks_stops_their_command_promptly() {
    let (dir, _outside, mut server) = gated(json!([
        { "title": "slow tests", "command": "node -e \"setTimeout(()=>{},30000)\"" },
    ]));
    commit(
        &dir,
        "check.js",
        "console.log('all passed');
",
    );
    let (events, received) = std::sync::mpsc::channel();
    server.answer_while_commands_run(events);
    let submitted = server.handle_event(line(
        1,
        "tools.invoke",
        json!({ "name": "git_submit", "arguments": { "title": "Add the thing", "body": "Because." } }),
    ));
    assert!(submitted.is_empty(), "{submitted:?}");

    let started = std::time::Instant::now();
    let cancelled = answers(server.handle_event(line(2, "tools.cancel", json!({ "id": 1 }))));
    assert_eq!(cancelled[0]["result"]["cancelled"], "submission");
    let answer = cancelled
        .iter()
        .find(|answer| answer["id"] == 1)
        .expect("the deferred submission answer");
    assert_eq!(answer["result"]["isError"], true);
    assert!(
        answer["result"]["content"]
            .as_str()
            .unwrap()
            .contains("cancelled"),
        "{answer:?}"
    );
    while !server.idle() {
        let event = received
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        assert!(
            !answers(server.handle_event(event))
                .iter()
                .any(|answer| answer["id"] == 1),
            "a cancelled submission answered twice"
        );
    }
    assert!(
        started.elapsed() < std::time::Duration::from_secs(8),
        "cancellation waited for the slow gate"
    );
}

#[test]
fn passing_checks_are_listed_for_the_person_who_approves() {
    let (dir, _outside, mut server) =
        gated(json!([{ "title": "unit tests", "command": "node check.js" }]));
    commit(&dir, "check.js", "console.log('all passed');\n");
    let asked = submit(&mut server);
    assert_eq!(asked["status"], "approval_required", "{asked}");
    assert_eq!(asked["checks"], json!(["credential scan", "unit tests"]));
}

#[test]
fn what_is_submitted_is_exactly_what_was_checked() {
    let (dir, _outside, mut server) = gated(json!([]));
    commit(&dir, "a.txt", "one\n");

    // Uncommitted work would not be in the push, so it must not be there when checking.
    std::fs::write(dir.path().join("a.txt"), "edited but not committed\n").unwrap();
    let dirty = submit(&mut server);
    assert!(
        dirty["content"]
            .as_str()
            .unwrap()
            .contains("uncommitted changes"),
        "{dirty}"
    );
    git(dir.path(), &["checkout", "--quiet", "--", "a.txt"]);

    // A commit added after approval was never checked: the push is refused.
    let asked = submit(&mut server);
    let approved = call(
        &mut server,
        "tools.approve",
        json!({ "ticket": asked["ticket"] }),
    );
    assert_eq!(approved["status"], "credential_required", "{approved}");
    commit(&dir, "late.txt", "slipped in afterwards\n");
    let refused = call(
        &mut server,
        "tools.resume",
        json!({ "ticket": approved["ticket"], "token": "tok" }),
    );
    assert_eq!(refused["isError"], true);
    assert!(
        refused["content"]
            .as_str()
            .unwrap()
            .contains("changed after it was checked"),
        "{refused}"
    );
}

#[test]
fn a_check_that_rewrites_tracked_files_stops_the_submission() {
    let (dir, _outside, mut server) = gated(json!([
        { "title": "format", "command": "node -e \"require('fs').writeFileSync('a.txt','reformatted')\"" },
    ]));
    commit(&dir, "a.txt", "original\n");
    let blocked = submit(&mut server);
    assert_eq!(blocked["isError"], true);
    assert!(
        blocked["content"]
            .as_str()
            .unwrap()
            .contains("checks changed tracked files"),
        "{blocked}"
    );
}

#[test]
fn conversations_stay_locked_until_the_host_provides_the_key() {
    let (_dir, outside, server) = watched();
    let mut server = server.with_sessions(Some(outside.path().join("sessions")));
    let id = "11111111-2222-3333-4444-555555555555";
    let locked = server.handle_line(
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "sessions.list", "params": {} }).to_string(),
    );
    assert!(locked.contains("locked"), "{locked}");

    call(
        &mut server,
        "sessions.unlock",
        json!({ "key": "07".repeat(32) }),
    );
    let saved = call(
        &mut server,
        "sessions.append",
        json!({ "id": id, "title": "Hello", "from": 0, "messages": [{ "role": "user", "content": "one" }, { "role": "user", "content": "two" }] }),
    );
    assert_eq!(saved["count"], 2);
    let listed = call(&mut server, "sessions.list", json!({}));
    assert_eq!(
        (
            listed["sessions"][0]["title"].as_str(),
            listed["sessions"][0]["count"].as_u64()
        ),
        (Some("Hello"), Some(2))
    );
    let page = call(
        &mut server,
        "sessions.read",
        json!({ "id": id, "limit": 1 }),
    );
    assert_eq!(
        (
            page["messages"][0]["content"].as_str(),
            page["start"].as_u64(),
            page["total"].as_u64()
        ),
        (Some("two"), Some(1), Some(2))
    );

    let branch = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    let branched = call(
        &mut server,
        "sessions.append",
        json!({ "id": branch, "title": "Branch", "from": 0, "messages": [], "parent": id, "fork": 1 }),
    );
    assert_eq!(branched["count"], 0);
    let page = call(&mut server, "sessions.read", json!({ "id": branch }));
    assert_eq!(
        (page["parent"].as_str(), page["fork"].as_u64()),
        (Some(id), Some(1))
    );
    let listed = call(&mut server, "sessions.list", json!({}));
    let summary = listed["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|session| session["id"].as_str() == Some(branch))
        .unwrap();
    assert_eq!(
        (summary["parent"].as_str(), summary["fork"].as_u64()),
        (Some(id), Some(1))
    );
    let incomplete = server.handle_line(
        &json!({ "jsonrpc": "2.0", "id": 9, "method": "sessions.append", "params": { "id": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "title": "Bad", "from": 0, "messages": [], "parent": id } }).to_string(),
    );
    assert!(incomplete.contains("invalid_args"), "{incomplete}");

    call(&mut server, "sessions.remove", json!({ "id": id }));
    // Deleting the parent does not delete the branch; the lineage is historical.
    assert_eq!(
        call(&mut server, "sessions.list", json!({}))["sessions"][0]["id"].as_str(),
        Some(branch)
    );
    call(&mut server, "sessions.remove", json!({ "id": branch }));
    assert_eq!(
        call(&mut server, "sessions.list", json!({}))["sessions"],
        json!([])
    );
}

/// A workspace that is the repository acme/app, with the signing key set.
fn project_workspace() -> (TempDir, TempDir, Server) {
    let dir = TempDir::new("project");
    let outside = TempDir::new("project-audit");
    std::fs::write(dir.path().join("note.txt"), "hello").unwrap();
    std::fs::create_dir_all(dir.path().join(".git")).unwrap();
    std::fs::write(
        dir.path().join(".git").join("config"),
        "[remote \"origin\"]\n\turl = https://github.com/Acme/App.git\n",
    )
    .unwrap();
    let server = Server::new(
        Workspace::open(dir.path()).unwrap(),
        Audit::to_file(&outside.path().join("audit.jsonl")).unwrap(),
        Snapshots::new(None),
        Some(
            crate::bundle::tests::signing_key()
                .verifying_key()
                .to_bytes(),
        ),
    );
    (dir, outside, server)
}

#[test]
fn an_expired_bundle_loads_degraded_to_read_only_and_a_fresh_one_lifts_it() {
    use crate::bundle::tests::{sample, sign};
    let (_dir, outside, mut server) = project_workspace();

    // A bundle whose signature checks out but whose expiry is past still loads:
    // the organization's rules stay in force, degraded to read-only, rather
    // than lapsing to the unrestricted built-in policy (FR-AC-13).
    let mut expired: Value = serde_json::from_str(&sample(4, 1)).unwrap();
    expired["repository"] = json!("acme/app");
    let text = expired.to_string();
    let loaded = call(
        &mut server,
        "policy.load",
        json!({ "bundle": text, "signature": sign(&text) }),
    );
    assert_eq!(loaded["version"], 4);
    assert_eq!(loaded["degraded"], true, "{loaded}");
    assert_eq!(
        call(&mut server, "policy.get", Value::Null)["degraded"],
        true
    );

    // Reads go on; anything that changes something is refused outright.
    let read = invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    assert_ne!(read["isError"], true, "{read}");
    let wrote = invoke(
        &mut server,
        "file_write",
        json!({ "path": "note.txt", "content": "changed" }),
    );
    assert_eq!(wrote["isError"], true, "{wrote}");
    assert!(format!("{wrote}").contains("expired"), "{wrote}");
    // Only the reading tools stay on offer to the model.
    let tools = call(&mut server, "tools.list", Value::Null)["tools"].clone();
    let names: Vec<&str> = tools
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert!(!names.contains(&"file_write"), "{names:?}");
    assert!(names.contains(&"file_read"), "{names:?}");

    // A fresh bundle lifts the degradation the moment it loads.
    let mut fresh: Value = serde_json::from_str(&sample(5, u64::MAX / 2)).unwrap();
    fresh["repository"] = json!("acme/app");
    let text = fresh.to_string();
    let loaded = call(
        &mut server,
        "policy.load",
        json!({ "bundle": text, "signature": sign(&text) }),
    );
    assert_eq!(loaded["version"], 5);
    assert!(loaded.get("degraded").is_none(), "{loaded}");
    assert!(call(&mut server, "policy.get", Value::Null)
        .get("degraded")
        .is_none());

    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    assert!(
        log.contains("\"decision\":\"degraded\"") && log.contains("\"decision\":\"loaded\""),
        "{log}"
    );
}

fn issue(
    server: &mut Server,
    version: u64,
    repository: Option<&str>,
    role: Option<&str>,
) -> String {
    use crate::bundle::tests::{sample, sign};
    let mut bundle: Value = serde_json::from_str(&sample(version, u64::MAX / 2)).unwrap();
    if let Some(repository) = repository {
        bundle["repository"] = json!(repository);
    }
    if let Some(role) = role {
        bundle["project"] = json!({ "key": repository, "name": "The app", "role": role });
    }
    let text = bundle.to_string();
    server.handle_line(&json!({ "jsonrpc": "2.0", "id": 1, "method": "policy.load", "params": { "bundle": text, "signature": sign(&text) } }).to_string())
}

#[test]
fn a_bundle_issued_for_another_repository_or_for_none_is_refused() {
    let (_dir, _outside, mut server) = project_workspace();
    assert_eq!(
        call(&mut server, "policy.get", Value::Null)["repository"],
        "acme/app"
    );
    // No project: the field is absent, not null, so the interface need not tell the two apart.
    assert!(call(&mut server, "policy.get", Value::Null)
        .get("project")
        .is_none());
    assert!(issue(&mut server, 1, Some("acme/other"), None).contains("issued for acme/other"));
    // One with no repository at all would let a restricted project be worked in as if it were unrestricted.
    assert!(issue(&mut server, 1, None, None).contains("issued for no repository"));
    assert_eq!(call(&mut server, "policy.get", Value::Null)["version"], 0);
    assert!(issue(&mut server, 1, Some("acme/app"), None).contains("\"version\":1"));

    // And a workspace that is no repository takes only a bundle issued for none.
    let (_plain, _audit, mut elsewhere) = watched();
    elsewhere.policy_key = Some(
        crate::bundle::tests::signing_key()
            .verifying_key()
            .to_bytes(),
    );
    assert!(
        issue(&mut elsewhere, 1, Some("acme/app"), Some("maintainer")).contains("not a repository")
    );
}

#[test]
fn a_reader_may_only_have_the_agent_read_and_an_outsider_nothing() {
    let (dir, outside, mut server) = project_workspace();
    let names = |server: &mut Server| -> Vec<String> {
        call(server, "tools.list", Value::Null)["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned())
            .collect()
    };

    issue(&mut server, 1, Some("acme/app"), Some("reader"));
    // The language tools read too, but they start a program, which a reader may not.
    let reading: Vec<_> = crate::bundle::READING
        .iter()
        .filter(|name| {
            !crate::lsp::TOOLS.contains(name) && **name != "tool_search" && **name != "kb_search"
        })
        .map(|name| (*name).to_owned())
        .collect();
    assert_eq!(names(&mut server), reading);
    assert_eq!(
        invoke(&mut server, "file_read", json!({ "path": "note.txt" }))["isError"],
        false
    );
    let write = invoke(
        &mut server,
        "file_write",
        json!({ "path": "note.txt", "content": "x" }),
    );
    assert!(
        write["content"].as_str().unwrap().contains("reader"),
        "{write}"
    );
    let run = invoke(
        &mut server,
        "shell_run",
        json!({ "command": "echo x > made.txt" }),
    );
    assert_eq!(
        (run["status"].as_str(), run["isError"].as_bool()),
        (Some("completed"), Some(true))
    );
    assert_eq!(
        std::fs::read_to_string(dir.path().join("note.txt")).unwrap(),
        "hello"
    );
    assert!(!dir.path().join("made.txt").exists());

    issue(&mut server, 2, Some("acme/app"), Some("none"));
    assert!(names(&mut server).is_empty());
    let read = invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    assert!(
        read["content"].as_str().unwrap().contains("not a member"),
        "{read}"
    );

    issue(&mut server, 3, Some("acme/app"), Some("developer"));
    assert!(names(&mut server).contains(&"file_write".to_owned()));
    let read = invoke(&mut server, "file_read", json!({ "path": "note.txt" }));
    assert_eq!(
        invoke(
            &mut server,
            "file_write",
            json!({ "path": "note.txt", "content": "x", "tag": tag_of(&read) })
        )["isError"],
        false
    );

    assert!(issue(&mut server, 4, Some("acme/app"), Some("owner")).contains("not a project role"));
    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    assert!(log.contains("your role in this project is reader"), "{log}");
}

#[test]
fn searching_works_through_the_same_door_as_reading() {
    let (dir, mut server) = server();
    std::fs::create_dir_all(dir.path().join("src")).unwrap();
    std::fs::write(dir.path().join("src/lib.rs"), "pub fn greet() {}\n").unwrap();
    let found = invoke(
        &mut server,
        "file_search",
        json!({ "pattern": "fn greet", "glob": "*.rs" }),
    );
    assert_eq!(found["isError"], false, "{found}");
    assert!(
        found["content"]
            .as_str()
            .unwrap()
            .starts_with("src/lib.rs:1: pub fn greet() {}"),
        "{found}"
    );
    // The credentials file holds the word too; searching does not reveal it.
    let secret = invoke(&mut server, "file_search", json!({ "pattern": "SECRET" }));
    assert_eq!(secret["content"], "No matches.");
    let listed = invoke(&mut server, "file_find", json!({ "glob": "**/*.rs" }));
    assert_eq!(listed["content"], "src/lib.rs");
    // Outside the workspace is refused like any other path.
    let outside = invoke(
        &mut server,
        "file_search",
        json!({ "pattern": "x", "path": "../" }),
    );
    assert_eq!(outside["isError"], true);
    // And planning mode, which only looks, has both.
    call(&mut server, "mode.set", json!({ "mode": "plan" }));
    assert_eq!(
        invoke(&mut server, "file_find", json!({ "glob": "*.txt" }))["content"],
        "note.txt"
    );
}

#[test]
fn the_host_replaces_the_personal_allowlist_at_runtime_with_validation_and_audit() {
    let (_dir, outside, mut server) = watched();
    assert_eq!(
        call(
            &mut server,
            "network.check",
            json!({ "host": "intranet.corp.example" })
        )["allowed"],
        false
    );
    let saved = call(
        &mut server,
        "network.allow",
        json!({ "hosts": ["intranet.corp.example", "*.svc.corp.example", "intranet.corp.example"] }),
    );
    assert_eq!(
        saved["hosts"],
        json!(["intranet.corp.example", "*.svc.corp.example"]),
        "a duplicate is not kept twice"
    );
    assert_eq!(
        call(
            &mut server,
            "network.check",
            json!({ "host": "intranet.corp.example" })
        )["allowed"],
        true
    );
    assert_eq!(
        call(
            &mut server,
            "network.check",
            json!({ "host": "a.svc.corp.example" })
        )["allowed"],
        true
    );
    // A removed line stops matching at once.
    call(
        &mut server,
        "network.allow",
        json!({ "hosts": ["*.svc.corp.example"] }),
    );
    assert_eq!(
        call(
            &mut server,
            "network.check",
            json!({ "host": "intranet.corp.example" })
        )["allowed"],
        false
    );
    // An invalid pattern is refused (no result) and changes nothing.
    assert!(call(
        &mut server,
        "network.allow",
        json!({ "hosts": ["not a host"] })
    )
    .is_null());
    assert_eq!(
        call(
            &mut server,
            "network.check",
            json!({ "host": "a.svc.corp.example" })
        )["allowed"],
        true
    );
    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    assert!(
        log.contains("added to the personal allowlist")
            && log.contains("removed from the personal allowlist"),
        "{log}"
    );
}

#[test]
fn the_browser_proxy_is_offered_only_when_destinations_are_restricted() {
    let (_dir, outside, mut server) = watched();
    // Destinations are restricted by the built-in list: a proxy address comes back.
    let answer = call(&mut server, "network.proxy", json!({}));
    let proxy = answer["proxy"].as_str().unwrap_or_default();
    assert!(proxy.starts_with("127.0.0.1:"), "{answer}");
    // The proxy really serves: an allowlisted destination connects, another is refused.
    let response = crate::netproxy::test_exchange(proxy, "CONNECT github.com:443 HTTP/1.1\r\n\r\n");
    assert!(
        response.starts_with("HTTP/1.1 200") || response.starts_with("HTTP/1.1 502"),
        "{response}"
    );
    let blocked =
        crate::netproxy::test_exchange(proxy, "CONNECT secrets.example:443 HTTP/1.1\r\n\r\n");
    assert!(blocked.starts_with("HTTP/1.1 403"), "{blocked}");
    // Asking again drains what the proxy saw into the audit, labelled as browser traffic.
    call(&mut server, "network.proxy", json!({}));
    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    assert!(
        log.contains("browser traffic through the allowlist proxy"),
        "{log}"
    );
}

#[test]
fn a_removed_rule_stops_the_running_proxy_without_any_command() {
    let (_dir, _outside, mut server) = watched();
    call(
        &mut server,
        "network.allow",
        json!({ "hosts": ["intranet.corp.example"] }),
    );
    let answer = call(&mut server, "network.proxy", json!({}));
    let proxy = answer["proxy"].as_str().unwrap_or_default();
    // While the host is allowed the proxy tunnels it: a 502 means the tunnel
    // was attempted and the destination itself does not exist, which is fine.
    let before =
        crate::netproxy::test_exchange(proxy, "CONNECT intranet.corp.example:443 HTTP/1.1\r\n\r\n");
    assert!(
        before.starts_with("HTTP/1.1 200") || before.starts_with("HTTP/1.1 502"),
        "{before}"
    );
    // Removing the line refreshes the live proxy at once: nothing else ran
    // in between, so a still-answered tunnel would be a stale verdict.
    call(&mut server, "network.allow", json!({ "hosts": [] }));
    let after =
        crate::netproxy::test_exchange(proxy, "CONNECT intranet.corp.example:443 HTTP/1.1\r\n\r\n");
    assert!(after.starts_with("HTTP/1.1 403"), "{after}");
}

#[test]
fn the_host_can_ask_whether_a_destination_is_allowed_and_refusals_are_recorded() {
    let (_dir, outside, mut server) = watched();
    assert_eq!(
        call(
            &mut server,
            "network.check",
            json!({ "host": "github.com", "url": "https://github.com/x" })
        )["allowed"],
        true
    );
    assert_eq!(
        call(
            &mut server,
            "network.check",
            json!({ "host": "evil.example", "url": "https://evil.example/x" })
        )["allowed"],
        false
    );
    call(
        &mut server,
        "network.record",
        json!({ "url": "https://github.com/x", "detail": "200" }),
    );
    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    assert!(
        log.contains("https://evil.example/x") && log.contains("\"decision\":\"denied\""),
        "{log}"
    );
    assert!(
        log.contains("https://github.com/x") && log.contains("\"detail\":\"200\""),
        "{log}"
    );
}

#[test]
fn memory_veto_audits_a_refusal_without_tool_arguments() {
    let (_project, outside, mut server) = watched();
    assert_eq!(
        call(&mut server, "memory.veto", json!({"rule":"r-one"})),
        json!({})
    );
    assert_eq!(call(&mut server, "memory.veto", json!({})), json!({}));
    assert!(call(&mut server, "memory.veto", json!({"rule":"private value"})).is_null());
    assert!(call(
        &mut server,
        "memory.veto",
        json!({"rule":"r-two","detail":"private value"})
    )
    .is_null());
    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    let rows: Vec<Value> = log
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|row| row["tool"] == "memory_guard")
        .collect();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| row["decision"] == "denied"));
    assert_eq!(rows[0]["target"], "r-one");
    assert_eq!(rows[1]["detail"], "rules unavailable");
    assert!(!log.contains("private value"));
}

#[test]
fn a_destination_is_judged_at_the_port_the_url_really_targets() {
    use crate::bundle::tests::{sample, sign};
    let (_dir, mut server) = server();
    server.policy_key = Some(
        crate::bundle::tests::signing_key()
            .verifying_key()
            .to_bytes(),
    );
    let mut bundle: Value = serde_json::from_str(&sample(1, u64::MAX / 2)).unwrap();
    bundle["network"] = json!({
        "mode": "allowlist",
        "allow": ["git.corp.example", "intranet.corp:8443"]
    });
    let text = bundle.to_string();
    call(
        &mut server,
        "policy.load",
        json!({ "bundle": text, "signature": sign(&text) }),
    );
    let mut check = |host: &str, url: &str| {
        call(
            &mut server,
            "network.check",
            json!({ "host": host, "url": url }),
        )["allowed"]
            .clone()
    };
    // A portless rule covers the web ports only: the same host on another port is out.
    assert_eq!(
        check("git.corp.example", "https://git.corp.example/x"),
        true
    );
    assert_eq!(check("git.corp.example", "http://git.corp.example/x"), true);
    assert_eq!(
        check("git.corp.example", "https://git.corp.example:8443/x"),
        false
    );
    // A pinned rule matches its own port and no other.
    assert_eq!(check("intranet.corp", "https://intranet.corp:8443/x"), true);
    assert_eq!(check("intranet.corp", "https://intranet.corp/x"), false);
}

#[test]
fn url_ports_are_read_from_the_address() {
    assert_eq!(url_port("https://example.com/x"), Some(443));
    assert_eq!(url_port("http://example.com"), Some(80));
    assert_eq!(url_port("https://example.com:8443/x?y#z"), Some(8443));
    assert_eq!(url_port("https://user@example.com:4443/x"), Some(4443));
    assert_eq!(url_port("http://[::1]:8080/x"), Some(8080));
    assert_eq!(url_port("http://[::1]/x"), Some(80));
    assert_eq!(url_port("not a url"), None);
    assert_eq!(url_port("gopher://example.com/x"), None);
}

#[test]
fn verification_outcomes_go_on_the_record_and_nothing_else_does() {
    let (dir, mut server) = server();
    let done = call(
        &mut server,
        "verify.record",
        json!({ "target": "pnpm test", "decision": "failed", "detail": "round 1, 900 ms" }),
    );
    assert_eq!(done, json!({}));
    let refused = call(
        &mut server,
        "verify.record",
        json!({ "target": "rm -rf /", "decision": "approved", "detail": "" }),
    );
    assert!(refused.is_null(), "{refused}");
    let log = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    let records: Vec<Value> = log
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0]["tool"], "verify");
    assert_eq!(records[0]["target"], "pnpm test");
    assert_eq!(records[0]["decision"], "failed");
}

#[test]
fn the_hosts_own_tools_obey_the_mode_the_step_and_the_role() {
    let host = |server: &mut Server| -> Vec<String> {
        let names = json!([
            "todo_write",
            "tool_search",
            "explore",
            "web_fetch",
            "mcp__tickets__lookup",
        ]);
        call(server, "tools.host", json!({ "names": names }))["allowed"]
            .as_array()
            .unwrap()
            .iter()
            .map(|name| name.as_str().unwrap().to_owned())
            .collect()
    };
    let (_dir, outside, mut server) = project_workspace();
    // A managed core with no bundle in force is read-only; free to act is what
    // an open signed bundle looks like.
    issue(&mut server, 1, Some("acme/app"), None);
    assert_eq!(
        host(&mut server),
        [
            "todo_write",
            "tool_search",
            "explore",
            "web_fetch",
            "mcp__tickets__lookup"
        ]
    );
    // Planning looks and reads documentation; it does not reach external servers.
    call(&mut server, "mode.set", json!({ "mode": "plan" }));
    assert_eq!(
        host(&mut server),
        ["todo_write", "tool_search", "explore", "web_fetch"]
    );
    call(&mut server, "mode.set", json!({ "mode": "agent" }));

    // A step offers exactly what it names, plus the task list.
    use crate::bundle::tests::{sample, sign};
    let mut bundle: Value = serde_json::from_str(&sample(1, u64::MAX / 2)).unwrap();
    bundle["repository"] = json!("acme/app");
    bundle["procedures"][0]["steps"][0]["tools"] = json!(["file_read"]);
    bundle["procedures"][0]["steps"][1]["tools"] = json!(["file_read", "web_fetch", "mcp"]);
    let text = bundle.to_string();
    call(
        &mut server,
        "policy.load",
        json!({ "bundle": text, "signature": sign(&text) }),
    );
    call(
        &mut server,
        "mode.set",
        json!({ "mode": "step", "procedure": "release", "step": 0 }),
    );
    assert_eq!(host(&mut server), ["todo_write", "tool_search"]);
    call(
        &mut server,
        "mode.set",
        json!({ "mode": "step", "procedure": "release", "step": 1 }),
    );
    assert_eq!(
        host(&mut server),
        [
            "todo_write",
            "tool_search",
            "web_fetch",
            "mcp__tickets__lookup"
        ]
    );
    call(&mut server, "mode.set", json!({ "mode": "agent" }));

    // A reader may have things looked up in the project, and nothing sent out or called.
    issue(&mut server, 2, Some("acme/app"), Some("reader"));
    assert_eq!(host(&mut server), ["todo_write", "tool_search", "explore"]);
    issue(&mut server, 3, Some("acme/app"), Some("none"));
    assert!(host(&mut server).is_empty());

    // A refusal the host is about to give is on the record.
    call(
        &mut server,
        "tools.host",
        json!({ "names": ["web_fetch"], "record": true }),
    );
    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    assert!(
        log.contains("\"tool\":\"web_fetch\"") && log.contains("\"decision\":\"denied\""),
        "{log}"
    );
}

#[test]
fn a_command_can_be_left_running_followed_and_stopped_and_dies_with_the_core() {
    let (dir, outside, mut server) = watched();
    std::fs::write(
        dir.path().join("server.js"),
        "console.log('listening'); setInterval(() => {}, 1000);",
    )
    .unwrap();
    let asked = invoke(
        &mut server,
        "shell_run",
        json!({ "command": "node server.js", "background": true }),
    );
    // Leaving a command running is asked about like any other command.
    assert_eq!(asked["status"], "approval_required", "{asked}");
    let started = call(
        &mut server,
        "tools.approve",
        json!({ "ticket": asked["ticket"] }),
    );
    assert!(
        started["content"]
            .as_str()
            .unwrap()
            .starts_with("Started in the background as job 1."),
        "{started}"
    );

    let mut seen = String::new();
    for _ in 0..100 {
        seen = invoke(&mut server, "shell_output", json!({ "job": 1 }))["content"]
            .as_str()
            .unwrap()
            .to_owned();
        if seen.contains("listening") {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(
        seen.starts_with("job 1 is running") && seen.contains("listening"),
        "{seen}"
    );
    let listed = call(&mut server, "jobs.list", Value::Null);
    assert_eq!(
        (
            listed["jobs"][0]["command"].as_str(),
            listed["jobs"][0]["running"].as_bool()
        ),
        (Some("node server.js"), Some(true))
    );
    // The person can watch its output without taking it from the agent.
    let watched = call(&mut server, "jobs.output", json!({ "id": 1 }));
    assert_eq!(watched["running"], true, "{watched}");
    assert!(watched.get("exit").is_none(), "{watched}");
    assert!(
        watched["output"].as_str().unwrap().contains("listening"),
        "{watched}"
    );
    assert_eq!(
        call(&mut server, "jobs.output", json!({ "id": 9 }))["missing"],
        true
    );

    // A step that does not allow commands does not allow following or stopping them either.
    call(&mut server, "mode.set", json!({ "mode": "plan" }));
    let names: Vec<String> = call(&mut server, "tools.list", Value::Null)["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect();
    assert!(
        !names.iter().any(|name| name.starts_with("shell_")),
        "{names:?}"
    );
    assert_eq!(
        invoke(&mut server, "shell_stop", json!({ "job": 1 }))["isError"],
        true
    );
    call(&mut server, "mode.set", json!({ "mode": "agent" }));

    let stopped = invoke(&mut server, "shell_stop", json!({ "job": 1 }));
    assert!(
        stopped["content"]
            .as_str()
            .unwrap()
            .starts_with("Job 1 stopped."),
        "{stopped}"
    );
    assert_eq!(
        invoke(&mut server, "shell_output", json!({ "job": 1 }))["isError"],
        true
    );
    assert_eq!(
        call(&mut server, "jobs.list", Value::Null)["jobs"],
        json!([])
    );
    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    assert!(
        log.contains("started in the background as job 1") && log.contains("job 1 stopped"),
        "{log}"
    );
}

#[test]
fn a_finished_background_command_reports_the_files_it_changed() {
    let (dir, outside, mut server) = watched();
    let asked = invoke(
        &mut server,
        "shell_run",
        json!({ "command": "node -e \"require('fs').writeFileSync('made.txt','x')\"", "background": true }),
    );
    let started = call(
        &mut server,
        "tools.approve",
        json!({ "ticket": asked["ticket"] }),
    );
    assert!(
        started["content"]
            .as_str()
            .unwrap()
            .starts_with("Started in the background as job 1."),
        "{started}"
    );

    let mut seen = String::new();
    for _ in 0..100 {
        seen = invoke(&mut server, "shell_output", json!({ "job": 1 }))["content"]
            .as_str()
            .unwrap()
            .to_owned();
        if seen.contains("has ended") {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(
        seen.contains("files changed by this command") && seen.contains("made.txt"),
        "{seen}"
    );
    // The report shows once: the next read does not repeat it.
    let again = invoke(&mut server, "shell_output", json!({ "job": 1 }))["content"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(!again.contains("files changed by this command"), "{again}");
    let log = std::fs::read_to_string(outside.path().join("audit.jsonl")).unwrap();
    assert!(log.contains("job 1 changed files"), "{log}");
    let _ = dir;
}

#[test]
fn searching_goes_where_reading_the_web_goes_and_a_skill_is_always_readable() {
    let (_dir, _outside, mut server) = watched();
    let host = |server: &mut Server| {
        call(
            server,
            "tools.host",
            json!({ "names": ["web_search", "skill", "web_fetch"] }),
        )["allowed"]
            .clone()
    };
    assert_eq!(
        host(&mut server),
        json!(["web_search", "skill", "web_fetch"])
    );
    call(&mut server, "mode.set", json!({ "mode": "plan" }));
    assert_eq!(
        host(&mut server),
        json!(["web_search", "skill", "web_fetch"])
    );
    // A step that names neither: no web at all, but its written guidance can still be read.
    server.allowed = Some(vec!["file_read".to_owned()]);
    assert_eq!(host(&mut server), json!(["skill"]));
}

#[cfg(windows)]
#[test]
fn a_command_can_explicitly_choose_cmd() {
    let (_dir, mut server) = server();
    let ran = approve_args(
        &mut server,
        json!({ "command": "echo explicit-cmd", "shell": "cmd" }),
    );
    assert!(
        ran["content"]
            .as_str()
            .unwrap_or_default()
            .contains("explicit-cmd"),
        "{ran}"
    );
}

#[test]
fn the_approval_card_names_the_interpreter_that_will_run() {
    let (_dir, mut server) = server();
    let reply = invoke(&mut server, "shell_run", json!({ "command": "echo hi" }));
    assert_eq!(reply["status"], "approval_required", "{reply}");
    let expected = if cfg!(windows) { "cmd" } else { "sh" };
    assert_eq!(reply["shell"], expected, "{reply}");
}

#[test]
fn an_unknown_shell_is_rejected_before_approval() {
    let (_dir, mut server) = server();
    let reply = invoke(
        &mut server,
        "shell_run",
        json!({ "command": "echo hi", "shell": "fish" }),
    );
    assert!(
        reply["content"]
            .as_str()
            .unwrap_or_default()
            .contains("shell must be"),
        "{reply}"
    );
}

#[test]
fn malformed_requests_get_protocol_errors() {
    let (_dir, mut server) = server();
    let parse: Value = serde_json::from_str(&server.handle_line("{nope")).unwrap();
    assert_eq!(parse["error"]["code"], -32700);
    let unknown: Value =
        serde_json::from_str(&server.handle_line(r#"{"jsonrpc":"2.0","id":7,"method":"nope"}"#))
            .unwrap();
    assert_eq!(unknown["error"]["code"], -32601);
    assert_eq!(unknown["id"], 7);
}

/// A server answering as `serve` does, with the receiving end of its events.
fn concurrent() -> (TempDir, Server, std::sync::mpsc::Receiver<Event>) {
    let (dir, mut server) = server();
    let (events, received) = std::sync::mpsc::channel();
    server.answer_while_commands_run(events);
    (dir, server, received)
}

fn line(id: u64, method: &str, params: Value) -> Event {
    Event::Line(
        json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string(),
    )
}

fn answers(lines: Vec<String>) -> Vec<Value> {
    lines
        .iter()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

/// Asks for `command` and approves it as request `id`; nothing is answered yet.
fn approve_command(server: &mut Server, id: u64, command: &str) {
    let asked = answers(server.handle_event(line(
        id - 1,
        "tools.invoke",
        json!({ "name": "shell_run", "arguments": { "command": command, "timeout_seconds": 60 } }),
    )));
    let ticket = asked[0]["result"]["ticket"].as_str().unwrap().to_owned();
    let approved = server.handle_event(line(id, "tools.approve", json!({ "ticket": ticket })));
    assert!(
        approved.is_empty(),
        "answered before the command ended: {approved:?}"
    );
}

/// Feeds the server events until the answer to `id` comes out.
fn answer_to(server: &mut Server, received: &std::sync::mpsc::Receiver<Event>, id: u64) -> Value {
    loop {
        let event = received
            .recv_timeout(std::time::Duration::from_secs(30))
            .unwrap();
        if let Some(answer) = answers(server.handle_event(event))
            .into_iter()
            .find(|answer| answer["id"] == id)
        {
            return answer["result"].clone();
        }
    }
}

#[test]
fn other_requests_are_answered_while_a_command_runs() {
    let (_dir, mut server, received) = concurrent();
    let started = std::time::Instant::now();
    approve_command(&mut server, 2, r#"node -e "setTimeout(()=>{},2000)""#);
    let read = answers(server.handle_event(line(
        3,
        "tools.invoke",
        json!({ "name": "file_read", "arguments": { "path": "note.txt" } }),
    )));
    assert!(started.elapsed() < std::time::Duration::from_millis(1500));
    assert_eq!(read[0]["id"], 3);
    assert!(read[0]["result"]["content"]
        .as_str()
        .unwrap()
        .contains("hello"));
    let ran = answer_to(&mut server, &received, 2);
    assert!(
        ran["content"].as_str().unwrap().starts_with("exit code 0"),
        "{ran}"
    );
    assert!(started.elapsed() >= std::time::Duration::from_secs(2));
    assert!(server.idle());
}

#[test]
fn shell_exec_shares_one_session_across_worker_commands() {
    #[cfg(windows)]
    if !crate::shell::tests::desktop_terminal_behavior() {
        eprintln!("skipping: interactive terminal behaviour does not hold on this host");
        return;
    }
    let (dir, mut server, received) = concurrent();
    std::fs::create_dir_all(dir.path().join("sub")).unwrap();
    // A deferred command answers under the approving request's id.
    let run_exec = |server: &mut Server,
                    received: &std::sync::mpsc::Receiver<Event>,
                    id: u64,
                    command: &str| {
        let asked = answers(server.handle_event(line(
                id,
                "tools.invoke",
                json!({ "name": "shell_exec", "arguments": { "command": command, "timeout_seconds": 60 } }),
            )));
        let ticket = asked[0]["result"]["ticket"].as_str().unwrap().to_owned();
        let approved =
            server.handle_event(line(id + 1, "tools.approve", json!({ "ticket": ticket })));
        assert!(
            approved.is_empty(),
            "answered before the command ended: {approved:?}"
        );
        answer_to(server, received, id + 1)
    };
    let first = run_exec(&mut server, &received, 1, "cd sub");
    assert!(
        first["content"]
            .as_str()
            .unwrap()
            .starts_with("exit code 0"),
        "{first}"
    );
    #[cfg(windows)]
    let check = "cd";
    #[cfg(not(windows))]
    let check = "pwd";
    let proved = run_exec(&mut server, &received, 10, check);
    assert!(
        proved["content"].as_str().unwrap().contains("sub"),
        "{proved}"
    );
    assert!(server.idle());
}

#[test]
fn waiting_for_background_output_does_not_block_the_core() {
    let (_dir, mut server, received) = concurrent();
    let asked = answers(server.handle_event(line(
        1,
        "tools.invoke",
        json!({ "name": "shell_run", "arguments": { "command": r#"node -e "setTimeout(()=>console.log('done'),300)""#, "background": true } }),
    )));
    let ticket = asked[0]["result"]["ticket"].as_str().unwrap().to_owned();
    let started =
        answers(server.handle_event(line(2, "tools.approve", json!({ "ticket": ticket }))));
    assert!(
        started[0]["result"]["content"]
            .as_str()
            .unwrap()
            .starts_with("Started in the background as job 1."),
        "{started:?}"
    );

    let waiting = server.handle_event(line(
        3,
        "tools.invoke",
        json!({ "name": "shell_output", "arguments": { "job": 1, "wait_seconds": 2 } }),
    ));
    assert!(
        waiting.is_empty(),
        "the wait answered inside the event loop: {waiting:?}"
    );
    let read = answers(server.handle_event(line(
        4,
        "tools.invoke",
        json!({ "name": "file_read", "arguments": { "path": "note.txt" } }),
    )));
    assert_eq!(read[0]["id"], 4);
    assert!(read[0]["result"]["content"]
        .as_str()
        .unwrap()
        .contains("hello"));

    let result = answer_to(&mut server, &received, 3);
    let content = result["content"].as_str().unwrap();
    assert!(content.contains("job 1 has ended"), "{content}");
    assert!(content.contains("done"), "{content}");
}

#[test]
fn cancelling_a_background_output_wait_leaves_the_command_running() {
    let (_dir, mut server, received) = concurrent();
    let asked = answers(server.handle_event(line(
        1,
        "tools.invoke",
        json!({ "name": "shell_run", "arguments": { "command": r#"node -e "setInterval(()=>{},1000)""#, "background": true } }),
    )));
    let ticket = asked[0]["result"]["ticket"].as_str().unwrap().to_owned();
    server.handle_event(line(2, "tools.approve", json!({ "ticket": ticket })));
    let waiting = server.handle_event(line(
        3,
        "tools.invoke",
        json!({ "name": "shell_output", "arguments": { "job": 1, "wait_seconds": 30 } }),
    ));
    assert!(waiting.is_empty(), "{waiting:?}");

    let cancelled = answers(server.handle_event(line(4, "tools.cancel", json!({ "id": 3 }))));
    assert_eq!(cancelled[0]["result"]["cancelled"], "waiting");
    assert_eq!(cancelled[1]["id"], 3);
    assert_eq!(cancelled[1]["result"]["isError"], true);
    let jobs = answers(server.handle_event(line(5, "jobs.list", Value::Null)));
    assert_eq!(jobs[0]["result"]["jobs"][0]["running"], true);

    // The one timer that was already in flight does not produce a second answer.
    if let Ok(event) = received.recv_timeout(std::time::Duration::from_millis(500)) {
        assert!(
            !answers(server.handle_event(event))
                .iter()
                .any(|answer| answer["id"] == 3),
            "the cancelled wait answered"
        );
    }
    server.handle_event(line(
        6,
        "tools.invoke",
        json!({ "name": "shell_stop", "arguments": { "job": 1 } }),
    ));
}

#[test]
fn cancelling_stops_the_command_and_everything_it_started() {
    let (dir, mut server, received) = concurrent();
    approve_command(
        &mut server,
        2,
        r#"node -e "setTimeout(()=>require('fs').writeFileSync('late.txt','late'),2000);setTimeout(()=>{},30000)""#,
    );
    let started = std::time::Instant::now();
    let cancelled = answers(server.handle_event(line(3, "tools.cancel", json!({ "id": 2 }))));
    assert_eq!(cancelled[0]["result"]["cancelled"], "running");
    let ran = answer_to(&mut server, &received, 2);
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    assert_eq!(ran["isError"], true);
    assert!(ran["content"]
        .as_str()
        .unwrap()
        .starts_with(shell::CANCELLED));
    // What it left running in the background was ended with it.
    std::thread::sleep(std::time::Duration::from_millis(2500));
    assert!(!dir.path().join("late.txt").exists());
    let audit = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    assert!(audit.contains("cancelled by the person"));
}

#[test]
fn commands_run_in_order_and_a_waiting_one_can_be_cancelled_before_it_starts() {
    let (dir, mut server, received) = concurrent();
    approve_command(
        &mut server,
        2,
        r#"node -e "setTimeout(()=>require('fs').writeFileSync('order.txt','one\n'),1000)""#,
    );
    approve_command(
        &mut server,
        4,
        r#"node -e "require('fs').appendFileSync('order.txt','two\n')""#,
    );
    approve_command(
        &mut server,
        6,
        r#"node -e "require('fs').appendFileSync('order.txt','three\n')""#,
    );
    let cancelled = answers(server.handle_event(line(7, "tools.cancel", json!({ "id": 6 }))));
    assert_eq!(cancelled[0]["result"]["cancelled"], "queued");
    let skipped = &cancelled[1];
    assert_eq!(skipped["id"], 6);
    assert_eq!(skipped["result"]["isError"], true);
    answer_to(&mut server, &received, 2);
    answer_to(&mut server, &received, 4);
    assert_eq!(
        std::fs::read_to_string(dir.path().join("order.txt")).unwrap(),
        "one\ntwo\n"
    );
    let unknown = answers(server.handle_event(line(8, "tools.cancel", json!({ "id": 99 }))));
    assert_eq!(unknown[0]["result"]["cancelled"], "none");
}

#[test]
fn closing_the_input_stops_running_commands() {
    let (dir, mut server, received) = concurrent();
    approve_command(&mut server, 2, r#"node -e "setTimeout(()=>{},30000)""#);
    approve_command(&mut server, 4, "echo never > never.txt");
    let started = std::time::Instant::now();
    let closed = answers(server.handle_event(Event::Closed));
    // The waiting one is answered at once, the running one when it has stopped.
    assert_eq!(closed.len(), 1);
    assert_eq!(closed[0]["id"], 4);
    answer_to(&mut server, &received, 2);
    assert!(server.idle());
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    assert!(!dir.path().join("never.txt").exists());
}

fn fake_mcp_command(dir: &TempDir, script: &str) -> String {
    let file = dir.path().join("fake-mcp.cjs");
    std::fs::write(&file, script).unwrap();
    format!("node \"{}\"", file.display())
}

fn notification(
    server: &mut Server,
    received: &std::sync::mpsc::Receiver<Event>,
    method: &str,
) -> Value {
    loop {
        let event = received
            .recv_timeout(std::time::Duration::from_secs(10))
            .unwrap();
        if let Some(found) = answers(server.handle_event(event))
            .into_iter()
            .find(|answer| answer["method"] == method)
        {
            return found;
        }
    }
}

#[test]
fn mcp_stdio_is_written_and_read_through_the_core() {
    let (dir, mut server, received) = concurrent();
    let command = fake_mcp_command(
        &dir,
        r#"require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "ping") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { secret: process.env.MCP_TEST_SECRET ?? "" } }));
  }
});
"#,
    );
    let started = answers(server.handle_event(line(
        1,
        "mcp.start",
        json!({
            "id": "fake",
            "command": command,
            "env": { "MCP_TEST_SECRET": "server-only" },
        }),
    )));
    assert_eq!(started[0]["result"]["started"], true, "{started:?}");

    // A stdout thread of a server this id replaced must not feed or stop the new one.
    assert!(server
        .handle_event(Event::McpOutput {
            id: "fake".into(),
            generation: 0,
            line: "{}".into(),
        })
        .is_empty());
    assert!(server
        .handle_event(Event::McpEnded {
            id: "fake".into(),
            generation: 0,
            error: None,
        })
        .is_empty());

    let written = answers(server.handle_event(line(
        2,
        "mcp.write",
        json!({ "id": "fake", "line": r#"{"jsonrpc":"2.0","id":7,"method":"ping"}"# }),
    )));
    assert_eq!(written[0]["error"], Value::Null, "{written:?}");
    let output = notification(&mut server, &received, "mcp.output");
    assert_eq!(output["params"]["id"], "fake");
    let reply: Value = serde_json::from_str(output["params"]["line"].as_str().unwrap()).unwrap();
    assert_eq!(reply["id"], 7);
    assert_eq!(reply["result"]["secret"], "server-only");

    let duplicate = answers(server.handle_event(line(
        3,
        "mcp.start",
        json!({ "id": "fake", "command": "node fake-mcp.cjs" }),
    )));
    assert_eq!(duplicate[0]["error"]["data"]["coreError"], "invalid_args");
    let stopped = answers(server.handle_event(line(4, "mcp.stop", json!({ "id": "fake" }))));
    assert_eq!(stopped[0]["result"]["stopped"], true);
    let gone = answers(server.handle_event(line(
        5,
        "mcp.write",
        json!({ "id": "fake", "line": r#"{"jsonrpc":"2.0","id":8,"method":"ping"}"# }),
    )));
    assert_eq!(gone[0]["error"]["data"]["coreError"], "not_found");

    let audit = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    assert!(audit.contains("\"decision\":\"started\""), "{audit}");
    assert!(audit.contains("\"decision\":\"stopped\""), "{audit}");
    assert!(!audit.contains("server-only"), "{audit}");
}

#[test]
fn a_signed_policy_decides_which_mcp_command_may_start() {
    use crate::bundle::tests::{sample, sign};
    let (dir, mut server, _received) = concurrent();
    server.policy_key = Some(
        crate::bundle::tests::signing_key()
            .verifying_key()
            .to_bytes(),
    );
    let command = fake_mcp_command(
        &dir,
        r#"require("node:readline").createInterface({ input: process.stdin }).on("line", () => {});
"#,
    );
    let mut bundle: Value = serde_json::from_str(&sample(7, u64::MAX / 2)).unwrap();
    bundle["mcpServers"] = json!([{ "name": "tickets", "command": command }]);
    let text = bundle.to_string();
    let loaded = answers(server.handle_event(line(
        1,
        "policy.load",
        json!({ "bundle": text, "signature": sign(&text) }),
    )));
    assert_eq!(loaded[0]["result"]["version"], 7, "{loaded:?}");

    let denied = answers(server.handle_event(line(
        2,
        "mcp.start",
        json!({ "id": "evil", "command": "node somewhere-else.js" }),
    )));
    assert_eq!(denied[0]["error"]["data"]["coreError"], "policy_rejected");
    let allowed = answers(server.handle_event(line(
        3,
        "mcp.start",
        json!({ "id": "tickets", "command": command }),
    )));
    assert_eq!(allowed[0]["result"]["started"], true, "{allowed:?}");
    let stopped = answers(server.handle_event(line(4, "mcp.stop", json!({ "id": "tickets" }))));
    assert_eq!(stopped[0]["result"]["stopped"], true);
}

#[test]
fn mcp_scope_stays_inside_the_workspace() {
    let (dir, mut server, received) = concurrent();
    std::fs::create_dir(dir.path().join("sub")).unwrap();
    let command = fake_mcp_command(
        &dir,
        r#"require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "ping") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { cwd: process.cwd() } }));
  }
});
"#,
    );

    // A dir leaving the workspace, and a malformed network entry, are refused.
    let escaped = answers(server.handle_event(line(
        1,
        "mcp.start",
        json!({ "id": "up", "command": command, "scope": { "dir": "../out" } }),
    )));
    assert_eq!(escaped[0]["error"]["data"]["coreError"], "invalid_args");
    let bad_net = answers(server.handle_event(line(
        2,
        "mcp.start",
        json!({ "id": "bad-net", "command": command, "scope": { "network": ["not a host"] } }),
    )));
    assert_eq!(bad_net[0]["error"]["data"]["coreError"], "invalid_args");

    // A directory inside the workspace is the server's working directory.
    let started = answers(server.handle_event(line(
        3,
        "mcp.start",
        json!({ "id": "sub", "command": command, "scope": { "dir": "sub" } }),
    )));
    assert_eq!(started[0]["result"]["started"], true, "{started:?}");
    answers(server.handle_event(line(
        4,
        "mcp.write",
        json!({ "id": "sub", "line": r#"{"jsonrpc":"2.0","id":9,"method":"ping"}"# }),
    )));
    let output = notification(&mut server, &received, "mcp.output");
    let answer: Value = serde_json::from_str(output["params"]["line"].as_str().unwrap()).unwrap();
    let cwd = answer["result"]["cwd"].as_str().unwrap().replace('\\', "/");
    assert!(cwd.ends_with("/sub"), "{cwd}");
    let stopped = answers(server.handle_event(line(5, "mcp.stop", json!({ "id": "sub" }))));
    assert_eq!(stopped[0]["result"]["stopped"], true);
}

#[test]
fn a_signed_scope_overrides_the_host_words() {
    use crate::bundle::tests::{sample, sign};
    let (dir, mut server, _received) = concurrent();
    server.policy_key = Some(
        crate::bundle::tests::signing_key()
            .verifying_key()
            .to_bytes(),
    );
    std::fs::create_dir(dir.path().join("scoped")).unwrap();
    let command = fake_mcp_command(
        &dir,
        r#"require("node:readline").createInterface({ input: process.stdin }).on("line", () => {});
"#,
    );
    let mut bundle: Value = serde_json::from_str(&sample(7, u64::MAX / 2)).unwrap();
    bundle["mcpServers"] = json!([{ "name": "tickets", "command": command, "dir": "scoped" }]);
    let text = bundle.to_string();
    answers(server.handle_event(line(
        1,
        "policy.load",
        json!({ "bundle": text, "signature": sign(&text) }),
    )));

    // The bundle's dir wins over a host-sent scope pointing elsewhere.
    let started = answers(server.handle_event(line(
        2,
        "mcp.start",
        json!({ "id": "tickets", "command": command, "scope": { "dir": "../evil" } }),
    )));
    assert_eq!(started[0]["result"]["started"], true, "{started:?}");
    answers(server.handle_event(line(3, "mcp.stop", json!({ "id": "tickets" }))));
}

#[test]
fn an_mcp_protocol_line_cannot_grow_without_bound() {
    let (dir, mut server, received) = concurrent();
    let command = fake_mcp_command(
        &dir,
        r#"console.log("x".repeat(1024 * 1024 + 1));
setInterval(() => {}, 1000);
"#,
    );
    let started = answers(server.handle_event(line(
        1,
        "mcp.start",
        json!({ "id": "loud", "command": command }),
    )));
    assert_eq!(started[0]["result"]["started"], true, "{started:?}");
    let exited = notification(&mut server, &received, "mcp.exit");
    assert_eq!(exited["params"]["id"], "loud");
    assert!(
        exited["params"]["detail"]
            .as_str()
            .unwrap()
            .contains("too long"),
        "{exited}"
    );
}

#[test]
fn shell_exec_keeps_a_session_and_shell_type_feeds_it() {
    #[cfg(windows)]
    if !crate::shell::tests::desktop_terminal_behavior() {
        eprintln!("skipping: interactive terminal behaviour does not hold on this host");
        return;
    }
    let (dir, mut server) = server();
    std::fs::create_dir_all(dir.path().join("sub")).unwrap();
    let approve = |server: &mut Server, asked: &Value| -> Value {
        assert_eq!(asked["status"], "approval_required", "{asked}");
        call(
            server,
            "tools.approve",
            json!({ "ticket": asked["ticket"] }),
        )
    };
    let asked = invoke(&mut server, "shell_exec", json!({ "command": "cd sub" }));
    let first = approve(&mut server, &asked);
    assert_eq!(first["isError"], false, "{first}");
    #[cfg(windows)]
    let mark = "set \"KV_T=7\"";
    #[cfg(not(windows))]
    let mark = "KV_T=7";
    let asked = invoke(&mut server, "shell_exec", json!({ "command": mark }));
    approve(&mut server, &asked);
    #[cfg(windows)]
    let check = "cd & echo t=%KV_T%";
    #[cfg(not(windows))]
    let check = "pwd; echo \"t=$KV_T\"";
    let asked = invoke(&mut server, "shell_exec", json!({ "command": check }));
    let proved = approve(&mut server, &asked);
    let text = proved["content"].as_str().unwrap();
    assert!(text.contains("sub") && text.contains("t=7"), "{proved}");

    let asked = invoke(
        &mut server,
        "shell_type",
        json!({ "text": "echo typed-ok\n" }),
    );
    let typed = approve(&mut server, &asked);
    assert!(
        typed["content"].as_str().unwrap().contains("typed-ok"),
        "{typed}"
    );
}

#[test]
fn shell_type_without_a_session_is_an_error_not_a_start() {
    let (_dir, mut server) = server();
    let asked = invoke(&mut server, "shell_type", json!({ "text": "echo hi\n" }));
    let typed = call(
        &mut server,
        "tools.approve",
        json!({ "ticket": asked["ticket"] }),
    );
    assert_eq!(typed["isError"], true, "{typed}");
    assert!(
        typed["content"]
            .as_str()
            .unwrap()
            .contains("no shell session"),
        "{typed}"
    );
}

#[test]
fn a_question_is_answered_by_the_persons_words_options_or_default() {
    let (_dir, mut server) = server();
    let asked = invoke(
        &mut server,
        "ask_question",
        json!({ "question": "which branch?", "options": ["main", "dev"], "default": "main" }),
    );
    assert_eq!(asked["status"], "approval_required", "{asked}");
    assert_eq!(asked["target"], "which branch?");
    assert_eq!(asked["options"], json!(["main", "dev"]));

    let done = call(
        &mut server,
        "tools.approve",
        json!({ "ticket": asked["ticket"], "answer": "dev" }),
    );
    assert_eq!(done["isError"], false, "{done}");
    assert_eq!(
        done["content"].as_str().unwrap(),
        "The person answered: dev"
    );

    // Approving without an answer falls back to the question's default.
    let again = invoke(
        &mut server,
        "ask_question",
        json!({ "question": "again?", "default": "yes" }),
    );
    let done = call(
        &mut server,
        "tools.approve",
        json!({ "ticket": again["ticket"] }),
    );
    assert_eq!(
        done["content"].as_str().unwrap(),
        "The person answered: yes"
    );

    // Refusing tells the agent the person refused.
    let refused = invoke(&mut server, "ask_question", json!({ "question": "skip?" }));
    let done = call(
        &mut server,
        "tools.reject",
        json!({ "ticket": refused["ticket"] }),
    );
    assert_eq!(done["isError"], true, "{done}");
    assert!(
        done["content"].as_str().unwrap().contains("Refused"),
        "{done}"
    );
}

#[test]
fn the_user_memory_file_is_the_one_absolute_path_file_tools_accept() {
    let dir = TempDir::new("server-mem");
    let memory_dir = TempDir::new("user-mem");
    let memory = memory_dir.path().join("AGENTS.md");
    let workspace = Workspace::open(dir.path())
        .unwrap()
        .with_memory(Some(&memory));
    let mut server = Server::new(
        workspace,
        Audit::to_file(&dir.path().join("audit.jsonl")).unwrap(),
        Snapshots::new(Some(
            std::env::temp_dir().join(format!("kaelvik-snap-{}", new_ticket())),
        )),
        None,
    );
    let settle = |server: &mut Server, asked: Value| -> Value {
        if asked["status"] == "approval_required" {
            call(
                server,
                "tools.approve",
                json!({ "ticket": asked["ticket"] }),
            )
        } else {
            asked
        }
    };

    let absolute = memory.to_string_lossy().into_owned();
    let wrote = invoke(
        &mut server,
        "file_write",
        json!({ "path": absolute, "content": "# Personal
- likes tabs
" }),
    );
    let wrote = settle(&mut server, wrote);
    assert_eq!(wrote["isError"], false, "{wrote}");
    assert_eq!(
        std::fs::read_to_string(&memory).unwrap(),
        "# Personal
- likes tabs
"
    );

    let read = invoke(&mut server, "file_read", json!({ "path": absolute }));
    let read = settle(&mut server, read);
    assert!(
        read["content"].as_str().unwrap().contains("likes tabs"),
        "{read}"
    );

    // Another absolute path is still refused outright, before any approval.
    let other = memory_dir
        .path()
        .join("other.txt")
        .to_string_lossy()
        .into_owned();
    let refused = invoke(&mut server, "file_read", json!({ "path": other }));
    assert_eq!(refused["isError"], true, "{refused}");
}

#[test]
fn a_search_defers_to_a_worker_and_answers_when_it_finishes() {
    let (dir, mut server, received) = concurrent();
    std::fs::write(
        dir.path().join("note.txt"),
        "needle
",
    )
    .unwrap();
    let deferred = server.handle_event(line(
        1,
        "tools.invoke",
        json!({ "name": "file_search", "arguments": { "pattern": "needle" } }),
    ));
    assert!(
        deferred.is_empty(),
        "the search answered inside the event loop: {deferred:?}"
    );
    let done = answer_to(&mut server, &received, 1);
    assert_eq!(done["isError"], false, "{done}");
    assert!(
        done["content"].as_str().unwrap().contains("note.txt:1"),
        "{done}"
    );
}

#[test]
fn a_running_search_can_be_cancelled() {
    let (dir, mut server, _received) = concurrent();
    std::fs::write(
        dir.path().join("note.txt"),
        "needle
",
    )
    .unwrap();
    let deferred = server.handle_event(line(
        1,
        "tools.invoke",
        json!({ "name": "file_search", "arguments": { "pattern": "needle" } }),
    ));
    assert!(deferred.is_empty(), "{deferred:?}");
    // The worker may finish on its own, but its entry stays until the
    // ReadFinished event is handled, so the cancel below deterministically
    // finds and removes it.
    let answered = answers(server.handle_event(line(2, "tools.cancel", json!({ "id": 1 }))));
    let ack = answered.iter().find(|answer| answer["id"] == 2).unwrap();
    assert_eq!(ack["result"]["cancelled"], "read", "{answered:?}");
    let stopped = answered.iter().find(|answer| answer["id"] == 1).unwrap();
    assert_eq!(stopped["result"]["isError"], true, "{answered:?}");
    assert!(
        stopped["result"]["content"]
            .as_str()
            .unwrap()
            .contains("cancelled"),
        "{answered:?}"
    );
}

#[test]
fn browser_pages_face_the_rules_per_dimension_and_a_signed_pin_beats_the_persons_choice() {
    use crate::bundle::tests::{sample, sign};
    let (_dir, _outside, mut server) = watched();
    let host = "elsewhere.example";
    let asks = |server: &mut Server, class: Option<&str>| {
        let mut params = json!({ "host": host, "url": format!("https://{host}/") });
        if let Some(class) = class {
            params["browser"] = json!(class);
        }
        call(server, "network.check", params)["allowed"] == true
    };
    // Nothing chosen: pages are held to the rules like everything else.
    assert!(!asks(&mut server, Some("agent")));
    assert!(!asks(&mut server, Some("human")));
    // Without a signed bundle each dimension is the person's own choice.
    call(
        &mut server,
        "network.browser",
        json!({ "agentOpen": true, "humanOpen": false }),
    );
    assert!(asks(&mut server, Some("agent")));
    assert!(!asks(&mut server, Some("human")));
    assert!(
        !asks(&mut server, None),
        "requests that are not a page's stay ruled"
    );
    assert_eq!(
        call(&mut server, "network.proxy", json!({ "browser": "agent" }))["proxy"],
        Value::Null,
        "an opened browser is given no proxy"
    );
    assert_eq!(
        call(&mut server, "policy.get", Value::Null)["browserNetwork"],
        json!({ "agent": "member", "human": "member" })
    );

    server.policy_key = Some(
        crate::bundle::tests::signing_key()
            .verifying_key()
            .to_bytes(),
    );
    let load = |server: &mut Server, version: u64, pins: Option<Value>| {
        let mut bundle: Value = serde_json::from_str(&sample(version, u64::MAX / 2)).unwrap();
        if let Some(pins) = pins {
            bundle["browserNetwork"] = pins;
        }
        let text = bundle.to_string();
        call(
            server,
            "policy.load",
            json!({ "bundle": text, "signature": sign(&text) }),
        );
    };
    // A signed bundle that says nothing pins both: the person's choice is not consulted.
    load(&mut server, 1, None);
    assert!(!asks(&mut server, Some("agent")));
    assert!(!asks(&mut server, Some("human")));
    assert_eq!(
        call(&mut server, "policy.get", Value::Null)["browserNetwork"],
        json!({ "agent": "enforced", "human": "enforced" })
    );
    // Left to the person on one side, opened by the organization on the other.
    load(
        &mut server,
        2,
        Some(json!({ "agent": "member", "human": "open" })),
    );
    assert!(
        asks(&mut server, Some("agent")),
        "the stored choice applies"
    );
    assert!(asks(&mut server, Some("human")));
    call(
        &mut server,
        "network.browser",
        json!({ "agentOpen": false, "humanOpen": false }),
    );
    assert!(!asks(&mut server, Some("agent")));
    assert!(
        asks(&mut server, Some("human")),
        "an organization's opening needs no choice"
    );
    // Pinned shut: the person opening it changes nothing.
    load(
        &mut server,
        3,
        Some(json!({ "agent": "enforced", "human": "member" })),
    );
    call(
        &mut server,
        "network.browser",
        json!({ "agentOpen": true, "humanOpen": true }),
    );
    assert!(!asks(&mut server, Some("agent")));
    assert!(asks(&mut server, Some("human")));
    assert!(!asks(&mut server, None));
}
