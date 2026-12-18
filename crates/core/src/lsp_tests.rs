//! The language-server tools through the core's front door, against a small
//! scripted server (`testdata/fake-lsp.js`, run by node like the shell tests).

use serde_json::{json, Value};

use crate::audit::Audit;
use crate::paths::Workspace;
use crate::review::Snapshots;
use crate::server::Server;
use crate::testing::TempDir;

struct Fixture {
    workspace: TempDir,
    _outside: TempDir,
    log: std::path::PathBuf,
    command: String,
    server: Server,
}

fn fixture() -> Fixture {
    fixture_with_delay(50)
}

fn fixture_with_delay(delay: u64) -> Fixture {
    let workspace = TempDir::new("lsp-ws");
    let outside = TempDir::new("lsp-server");
    let script = outside.path().join("fake-lsp.js");
    std::fs::write(&script, include_str!("testdata/fake-lsp.js")).unwrap();
    let log = workspace.path().join("starts.log");
    std::fs::write(workspace.path().join("a.fk"), "def greet\n").unwrap();
    std::fs::write(workspace.path().join("b.fk"), "greet\nBAD old\n").unwrap();
    let command = format!(
        "node \"{}\" \"{}\" {delay}",
        script.display(),
        log.display()
    );
    let server = Server::new(
        Workspace::open(workspace.path()).unwrap(),
        Audit::to_file(&workspace.path().join("audit.jsonl")).unwrap(),
        // Outside the workspace, as in use: changes are recorded for review and undo.
        Snapshots::new(Some(outside.path().join("snapshots"))),
        None,
    );
    let mut fixture = Fixture {
        workspace,
        _outside: outside,
        log,
        command,
        server,
    };
    let command = fixture.command.clone();
    fixture.configure(
        json!({ "servers": [{ "language": "fake", "extensions": ["fk"], "command": command }] }),
    );
    fixture
}

impl Fixture {
    fn call(&mut self, method: &str, params: Value) -> Value {
        let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let response: Value =
            serde_json::from_str(&self.server.handle_line(&request.to_string())).unwrap();
        assert!(response.get("error").is_none(), "{method}: {response}");
        response["result"].clone()
    }

    fn configure(&mut self, config: Value) {
        self.call("lsp.configure", config);
    }

    fn invoke(&mut self, name: &str, arguments: Value) -> Value {
        self.call(
            "tools.invoke",
            json!({ "name": name, "arguments": arguments }),
        )
    }

    /// Invokes, approving the server's start if asked; says whether it was asked.
    fn invoke_approving(&mut self, name: &str, arguments: Value) -> (Value, bool) {
        let first = self.invoke(name, arguments);
        if first["status"] == "approval_required" {
            let ticket = first["ticket"].clone();
            (
                self.call("tools.approve", json!({ "ticket": ticket })),
                true,
            )
        } else {
            (first, false)
        }
    }

    fn starts(&self) -> usize {
        std::fs::read_to_string(&self.log)
            .map(|text| text.lines().count())
            .unwrap_or(0)
    }

    fn audit(&self) -> String {
        std::fs::read_to_string(self.workspace.path().join("audit.jsonl")).unwrap_or_default()
    }

    fn status(&mut self) -> Value {
        let status = self.call("lsp.status", json!({}));
        status["servers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|server| server["language"] == "fake")
            .cloned()
            .unwrap()
    }
}

fn content(result: &Value) -> &str {
    result["content"].as_str().unwrap_or_default()
}

fn event_line(id: u64, method: &str, params: Value) -> crate::server::Event {
    crate::server::Event::Line(
        json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string(),
    )
}

fn answers(lines: Vec<String>) -> Vec<Value> {
    lines
        .iter()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

/// Waits for the answer to one request in the asynchronous event loop.
fn answer_to(
    fixture: &mut Fixture,
    received: &std::sync::mpsc::Receiver<crate::server::Event>,
    id: u64,
) -> Value {
    loop {
        let event = received
            .recv_timeout(std::time::Duration::from_secs(30))
            .unwrap();
        if let Some(answer) = answers(fixture.server.handle_event(event))
            .into_iter()
            .find(|answer| answer["id"] == id)
        {
            return answer["result"].clone();
        }
    }
}

#[test]
fn a_language_server_call_does_not_block_the_core_event_loop() {
    let mut fixture = fixture();
    let (events, received) = std::sync::mpsc::channel();
    fixture.server.answer_while_commands_run(events);

    let asked = answers(fixture.server.handle_event(event_line(
        1,
        "tools.invoke",
        json!({ "name": "hover", "arguments": { "path": "b.fk", "line": 1 } }),
    )));
    assert_eq!(
        asked[0]["result"]["status"], "approval_required",
        "{asked:?}"
    );
    let approved = fixture.server.handle_event(event_line(
        2,
        "tools.approve",
        json!({ "ticket": asked[0]["result"]["ticket"] }),
    ));
    assert!(
        approved.is_empty(),
        "the language-server answer came inside the event loop: {approved:?}"
    );

    // The fake server leaves even its first fast answer behind the client's
    // initial indexing wait; a file read must not wait for that work.
    let read = answers(fixture.server.handle_event(event_line(
        3,
        "tools.invoke",
        json!({ "name": "file_read", "arguments": { "path": "a.fk" } }),
    )));
    assert_eq!(read.len(), 1, "{read:?}");
    assert_eq!(read[0]["id"], 3);
    assert!(
        read[0]["result"]["content"]
            .as_str()
            .unwrap_or_default()
            .contains("def greet"),
        "{read:?}"
    );

    let hover = answer_to(&mut fixture, &received, 2);
    assert!(content(&hover).contains("fake symbol `greet`"), "{hover}");
}

#[test]
fn a_rename_is_planned_on_a_worker_and_proposed_when_the_plan_arrives() {
    let mut fixture = fixture();
    fixture.call("mode.ask_writes", json!({ "ask": true }));
    let (events, received) = std::sync::mpsc::channel();
    fixture.server.answer_while_commands_run(events);

    // The server's start is asked for in line; approving it sets the planning
    // going on a worker rather than inside the loop.
    let asked = answers(fixture.server.handle_event(event_line(
        1,
        "tools.invoke",
        json!({ "name": "rename_symbol", "arguments": { "path": "b.fk", "line": 1, "symbol": "greet", "new_name": "hello" } }),
    )));
    assert_eq!(
        asked[0]["result"]["status"], "approval_required",
        "{asked:?}"
    );
    let approved = fixture.server.handle_event(event_line(
        2,
        "tools.approve",
        json!({ "ticket": asked[0]["result"]["ticket"] }),
    ));
    assert!(
        approved.is_empty(),
        "the planning answered inside the event loop: {approved:?}"
    );

    // The loop is free while the worker plans: a read answers at once.
    let read_answer = answers(fixture.server.handle_event(event_line(
        3,
        "tools.invoke",
        json!({ "name": "file_read", "arguments": { "path": "a.fk" } }),
    )));
    assert_eq!(read_answer.len(), 1, "{read_answer:?}");

    // The plan's completion is the proposal itself: the diff, the files, the ticket.
    let proposal = answer_to(&mut fixture, &received, 2);
    assert_eq!(proposal["status"], "approval_required", "{proposal}");
    assert_eq!(proposal["tool"], "rename_symbol");
    let files: Vec<&str> = proposal["preview"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|file| file["path"].as_str().unwrap())
        .collect();
    assert_eq!(files, ["a.fk", "b.fk"], "{proposal}");
    assert_eq!(
        read(&fixture, "a.fk"),
        "def greet
"
    );

    // Answering it writes the change exactly as a synchronously planned one does.
    let done = answers(fixture.server.handle_event(event_line(
        4,
        "tools.approve",
        json!({ "ticket": proposal["ticket"] }),
    )));
    assert_eq!(done.len(), 1, "{done:?}");
    assert_eq!(done[0]["result"]["isError"], false, "{done:?}");
    assert_eq!(
        read(&fixture, "a.fk"),
        "def hello
"
    );
    assert_eq!(
        read(&fixture, "b.fk"),
        "hello
BAD old
"
    );
}

#[test]
fn a_slow_exchange_never_holds_the_loop_for_status_configure_or_a_second_call() {
    let mut fixture = fixture_with_delay(2500);
    let (events, received) = std::sync::mpsc::channel();
    fixture.server.answer_while_commands_run(events);

    // The server is approved and a diagnostics call whose exchange holds the
    // client for seconds is on its way to a worker.
    let asked = answers(fixture.server.handle_event(event_line(
        1,
        "tools.invoke",
        json!({ "name": "diagnostics", "arguments": { "path": "b.fk" } }),
    )));
    let approved = fixture.server.handle_event(event_line(
        2,
        "tools.approve",
        json!({ "ticket": asked[0]["result"]["ticket"] }),
    ));
    assert!(approved.is_empty(), "{approved:?}");
    std::thread::sleep(std::time::Duration::from_millis(400));

    // While the worker is inside that wait, the requests the core's loop
    // answers itself — status, configure, the gate of a second call — come
    // back at once. Before the manager stopped holding its lock across a
    // call, each of these queued behind the whole exchange.
    let fast = std::time::Duration::from_millis(1500);
    let started = std::time::Instant::now();
    let status = answers(
        fixture
            .server
            .handle_event(event_line(3, "lsp.status", json!({}))),
    );
    assert_eq!(status.len(), 1, "{status:?}");
    assert!(
        started.elapsed() < fast,
        "lsp.status queued behind the exchange: {:?}",
        started.elapsed()
    );

    let started = std::time::Instant::now();
    let configured = answers(fixture.server.handle_event(event_line(
        4,
        "lsp.configure",
        json!({ "servers": [{ "language": "fake", "extensions": ["fk"], "command": fixture.command.clone() }] }),
    )));
    assert_eq!(configured.len(), 1, "{configured:?}");
    assert!(
        started.elapsed() < fast,
        "lsp.configure queued behind the exchange: {:?}",
        started.elapsed()
    );

    let started = std::time::Instant::now();
    let second = answers(fixture.server.handle_event(event_line(
        5,
        "tools.invoke",
        json!({ "name": "hover", "arguments": { "path": "a.fk", "line": 1 } }),
    )));
    assert!(
        started.elapsed() < fast,
        "the second call's gate queued behind the exchange: {:?} — {second:?}",
        started.elapsed()
    );

    // Both exchanges still answer, the second after the first releases the server.
    let first = answer_to(&mut fixture, &received, 2);
    assert!(content(&first).contains("bad thing: BAD old"), "{first}");
    let second_answer = answer_to(&mut fixture, &received, 5);
    assert!(
        content(&second_answer).contains("fake symbol"),
        "{second_answer}"
    );
}

#[test]
fn an_edits_diagnostic_wait_does_not_block_the_core_event_loop() {
    let mut fixture = fixture_with_delay(1000);
    fixture.invoke_approving("diagnostics", json!({ "path": "b.fk" }));
    std::fs::write(fixture.workspace.path().join("slow.fk"), "greet\n").unwrap();
    let read = fixture.invoke("file_read", json!({ "path": "slow.fk" }));
    let tag = content(&read)
        .lines()
        .next()
        .unwrap()
        .split('#')
        .nth(1)
        .unwrap()
        .trim_end_matches(']')
        .to_owned();

    let (events, received) = std::sync::mpsc::channel();
    fixture.server.answer_while_commands_run(events);
    let edited = fixture.server.handle_event(event_line(
        1,
        "tools.invoke",
        json!({ "name": "file_edit", "arguments": { "path": "slow.fk", "tag": tag, "edits": [{ "search": "greet\n", "replace": "greet\nBAD slow\n" }] } }),
    ));
    assert!(
        edited.is_empty(),
        "the edit answered inside the event loop: {edited:?}"
    );

    let read = answers(fixture.server.handle_event(event_line(
        2,
        "tools.invoke",
        json!({ "name": "file_read", "arguments": { "path": "a.fk" } }),
    )));
    assert_eq!(read[0]["id"], 2);
    assert!(
        read[0]["result"]["content"]
            .as_str()
            .unwrap_or_default()
            .contains("def greet"),
        "{read:?}"
    );

    let done = answer_to(&mut fixture, &received, 1);
    assert!(
        content(&done).contains("bad thing: BAD slow"),
        "the deferred edit still carries its diagnostics: {done}"
    );
    assert_eq!(done["diagnostics"]["introduced"], 1);
    assert!(fixture.server.idle());
}

#[test]
fn cancelling_an_edit_before_its_write_leaves_the_file_unchanged() {
    let mut fixture = fixture_with_delay(1000);
    fixture.invoke_approving("diagnostics", json!({ "path": "b.fk" }));
    std::fs::write(fixture.workspace.path().join("cancel.fk"), "greet\n").unwrap();
    let read = fixture.invoke("file_read", json!({ "path": "cancel.fk" }));
    let tag = content(&read)
        .lines()
        .next()
        .unwrap()
        .split('#')
        .nth(1)
        .unwrap()
        .trim_end_matches(']')
        .to_owned();

    let (events, received) = std::sync::mpsc::channel();
    fixture.server.answer_while_commands_run(events);
    let edited = fixture.server.handle_event(event_line(
        1,
        "tools.invoke",
        json!({ "name": "file_edit", "arguments": { "path": "cancel.fk", "tag": tag, "edits": [{ "search": "greet\n", "replace": "BAD cancel\n" }] } }),
    ));
    assert!(edited.is_empty(), "{edited:?}");

    let cancelled = answers(fixture.server.handle_event(event_line(
        2,
        "tools.cancel",
        json!({ "id": 1 }),
    )));
    assert_eq!(
        cancelled.iter().find(|answer| answer["id"] == 2).unwrap()["result"]["cancelled"],
        "mutation",
        "{cancelled:?}"
    );
    let answer = cancelled
        .iter()
        .find(|answer| answer["id"] == 1)
        .expect("the deferred edit answered");
    assert_eq!(answer["result"]["isError"], true);
    assert!(
        answer["result"]["content"]
            .as_str()
            .unwrap()
            .contains("stopped"),
        "{answer}"
    );
    assert!(
        !fixture.server.idle(),
        "the mutation worker still has to finish cancelling"
    );

    let event = received
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("the cancelled mutation worker did not finish");
    assert!(
        !answers(fixture.server.handle_event(event))
            .iter()
            .any(|answer| answer["id"] == 1),
        "the cancelled edit answered twice"
    );
    assert!(fixture.server.idle());
    assert_eq!(
        std::fs::read_to_string(fixture.workspace.path().join("cancel.fk")).unwrap(),
        "greet\n",
        "cancellation happened before the write"
    );
}

#[test]
fn a_second_edit_waits_for_the_first_and_can_be_cancelled_while_queued() {
    let mut fixture = fixture_with_delay(1000);
    fixture.invoke_approving("diagnostics", json!({ "path": "b.fk" }));
    for name in ["first.fk", "second.fk"] {
        std::fs::write(fixture.workspace.path().join(name), "greet\n").unwrap();
    }
    let tag_of = |fixture: &mut Fixture, path: &str| {
        let read = fixture.invoke("file_read", json!({ "path": path }));
        content(&read)
            .lines()
            .next()
            .unwrap()
            .split('#')
            .nth(1)
            .unwrap()
            .trim_end_matches(']')
            .to_owned()
    };
    let first_tag = tag_of(&mut fixture, "first.fk");
    let second_tag = tag_of(&mut fixture, "second.fk");

    let (events, received) = std::sync::mpsc::channel();
    fixture.server.answer_while_commands_run(events);
    for (id, path, tag) in [(1, "first.fk", first_tag), (2, "second.fk", second_tag)] {
        let started = fixture.server.handle_event(event_line(
            id,
            "tools.invoke",
            json!({ "name": "file_edit", "arguments": { "path": path, "tag": tag, "edits": [{ "search": "greet\n", "replace": "greet\nBAD queued\n" }] } }),
        ));
        assert!(started.is_empty(), "{started:?}");
    }

    let cancelled = answers(fixture.server.handle_event(event_line(
        3,
        "tools.cancel",
        json!({ "id": 2 }),
    )));
    let answer = cancelled
        .iter()
        .find(|answer| answer["id"] == 2)
        .expect("the queued edit answered");
    assert!(
        answer["result"]["content"]
            .as_str()
            .unwrap()
            .contains("did not change"),
        "{answer}"
    );
    assert_eq!(
        std::fs::read_to_string(fixture.workspace.path().join("second.fk")).unwrap(),
        "greet\n",
        "a queued mutation is guaranteed not to have started"
    );

    let first = answer_to(&mut fixture, &received, 1);
    assert!(content(&first).contains("BAD queued"), "{first}");
    assert!(fixture.server.idle());
}

#[test]
fn cancelling_a_language_server_call_answers_without_waiting_for_it() {
    let mut fixture = fixture();
    let (events, received) = std::sync::mpsc::channel();
    fixture.server.answer_while_commands_run(events);
    let asked = answers(fixture.server.handle_event(event_line(
        1,
        "tools.invoke",
        json!({ "name": "hover", "arguments": { "path": "b.fk", "line": 1 } }),
    )));
    fixture.server.handle_event(event_line(
        2,
        "tools.approve",
        json!({ "ticket": asked[0]["result"]["ticket"] }),
    ));

    let cancelled = answers(fixture.server.handle_event(event_line(
        3,
        "tools.cancel",
        json!({ "id": 2 }),
    )));
    assert_eq!(cancelled[0]["result"]["cancelled"], "lsp", "{cancelled:?}");
    let answer = cancelled
        .iter()
        .find(|answer| answer["id"] == 2)
        .expect("the deferred language-server call answered");
    assert_eq!(answer["result"]["isError"], true);
    assert!(
        answer["result"]["content"]
            .as_str()
            .unwrap()
            .contains("stopped waiting"),
        "{answer}"
    );

    assert!(
        !fixture.server.idle(),
        "shutdown must wait for the cancelled worker to finish"
    );

    // The worker stops waiting promptly, but its ignored completion must not answer twice.
    let event = received
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("the cancelled language-server worker did not finish");
    assert!(
        !answers(fixture.server.handle_event(event))
            .iter()
            .any(|answer| answer["id"] == 2),
        "the cancelled language-server call answered twice"
    );
    assert!(fixture.server.idle());
}

#[test]
fn the_language_tools_are_offered_with_the_reading_tools_and_while_planning() {
    let mut fixture = fixture();
    let names = |fixture: &mut Fixture| -> Vec<String> {
        fixture.call("tools.list", json!({}))["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned())
            .collect()
    };
    for tool in crate::lsp::TOOLS {
        assert!(names(&mut fixture).contains(&tool.to_owned()), "{tool}");
    }
    fixture.call("mode.set", json!({ "mode": "plan" }));
    for tool in crate::lsp::TOOLS {
        assert!(
            names(&mut fixture).contains(&tool.to_owned()),
            "{tool} while planning"
        );
    }
}

#[test]
fn starting_a_server_is_asked_once_then_every_tool_answers_from_it() {
    let mut fixture = fixture();
    let asked = fixture.invoke(
        "go_to_definition",
        json!({ "path": "b.fk", "line": 1, "symbol": "greet" }),
    );
    assert_eq!(asked["status"], "approval_required", "{asked}");
    assert_eq!(asked["target"], fixture.command.as_str());
    assert_eq!(
        fixture.starts(),
        0,
        "nothing runs before the person answers"
    );
    let answer = fixture.call("tools.approve", json!({ "ticket": asked["ticket"] }));
    assert_eq!(answer["isError"], false, "{answer}");
    assert!(content(&answer).contains("a.fk:1:5: def greet"), "{answer}");

    let (references, asked) = fixture.invoke_approving(
        "find_references",
        json!({ "path": "a.fk", "symbol": "greet" }),
    );
    assert!(!asked, "approved for the conversation");
    assert!(
        content(&references).contains("2 reference(s)"),
        "{references}"
    );
    assert!(
        content(&references).contains("b.fk:1:1: greet"),
        "{references}"
    );

    let (hover, _) =
        fixture.invoke_approving("hover", json!({ "path": "b.fk", "line": 1, "column": 2 }));
    assert!(content(&hover).contains("fake symbol `greet`"), "{hover}");

    let (symbols, _) = fixture.invoke_approving(
        "workspace_symbols",
        json!({ "query": "greet", "language": "fake" }),
    );
    assert!(
        content(&symbols).contains("function greet — a.fk:1:5"),
        "{symbols}"
    );

    let (problems, _) = fixture.invoke_approving("diagnostics", json!({ "path": "b.fk" }));
    assert!(
        content(&problems).contains("b.fk:2:1: error [fake F1]: bad thing: BAD old"),
        "{problems}"
    );
    let (all, _) = fixture.invoke_approving("diagnostics", json!({}));
    assert!(content(&all).contains("bad thing: BAD old"), "{all}");

    assert_eq!(fixture.starts(), 1, "one server for the whole conversation");
    let status = fixture.status();
    assert_eq!(status["state"], "running", "{status}");
    assert_eq!(status["approved"], true);
    let audit = fixture.audit();
    assert!(
        audit.contains("\"lsp\"") && audit.contains("started"),
        "{audit}"
    );
}

#[test]
fn a_refused_start_runs_nothing_and_a_deny_rule_needs_no_question() {
    let mut fixture = fixture();
    let asked = fixture.invoke("hover", json!({ "path": "b.fk", "line": 1 }));
    let refused = fixture.call("tools.reject", json!({ "ticket": asked["ticket"] }));
    assert_eq!(refused["isError"], true);
    assert_eq!(fixture.starts(), 0);
    // Still not approved: the next call asks again.
    assert_eq!(
        fixture.invoke("hover", json!({ "path": "b.fk", "line": 1 }))["status"],
        "approval_required"
    );

    for rule in [
        json!({ "effect": "deny", "kind": "tool", "pattern": "lsp" }),
        json!({ "effect": "deny", "kind": "command", "pattern": "node *" }),
    ] {
        fixture.call("rules.set", json!({ "user": { "rules": [rule] } }));
        let denied = fixture.invoke("hover", json!({ "path": "b.fk", "line": 1 }));
        assert_eq!(denied["isError"], true, "{denied}");
        assert!(content(&denied).contains("Denied by policy"), "{denied}");
    }
    assert_eq!(fixture.starts(), 0);
}

#[test]
fn an_edit_reports_only_the_problems_it_introduced() {
    let mut fixture = fixture();
    fixture.invoke_approving("diagnostics", json!({ "path": "b.fk" }));
    let read = fixture.invoke("file_read", json!({ "path": "b.fk" }));
    let tag = content(&read)
        .lines()
        .next()
        .unwrap()
        .split('#')
        .nth(1)
        .unwrap()
        .trim_end_matches(']')
        .to_owned();
    let edited = fixture.invoke(
        "file_edit",
        json!({ "path": "b.fk", "tag": tag, "edits": [{ "search": "greet\n", "replace": "greet\nBAD new\n" }] }),
    );
    let text = content(&edited);
    assert!(text.contains("introduced 1 problem(s)"), "{edited}");
    assert!(
        text.contains("b.fk:2:1: error [fake F1]: bad thing: BAD new"),
        "{edited}"
    );
    assert!(
        !text.contains("BAD old"),
        "the old problem moved to line 3 but is not new: {edited}"
    );
    assert_eq!(edited["diagnostics"]["introduced"], 1);

    let written = fixture.invoke(
        "file_write",
        json!({ "path": "c.fk", "content": "greet\n" }),
    );
    assert!(
        content(&written).contains("no new errors or warnings"),
        "{written}"
    );

    // Switched off in the settings: edits say nothing about problems.
    let command = fixture.command.clone();
    fixture.configure(json!({ "diagnosticsOnEdit": false, "servers": [{ "language": "fake", "extensions": ["fk"], "command": command }] }));
    let quiet = fixture.invoke("file_write", json!({ "path": "d.fk", "content": "BAD\n" }));
    assert!(!content(&quiet).contains("[diagnostics]"), "{quiet}");
}

#[test]
fn an_edit_never_starts_a_server_that_was_not_allowed() {
    let mut fixture = fixture();
    let written = fixture.invoke("file_write", json!({ "path": "c.fk", "content": "BAD\n" }));
    assert!(!content(&written).contains("[diagnostics]"), "{written}");
    assert_eq!(fixture.starts(), 0);
}

#[test]
fn a_crashed_server_is_restarted_without_asking_and_one_that_keeps_crashing_is_left_stopped() {
    let mut fixture = fixture();
    fixture.invoke_approving("hover", json!({ "path": "a.fk", "line": 1 }));
    std::fs::write(fixture.workspace.path().join("boom.fk"), "CRASH\n").unwrap();
    let crashed = fixture.invoke("diagnostics", json!({ "path": "boom.fk" }));
    assert_eq!(crashed["isError"], true, "{crashed}");
    assert!(content(&crashed).contains("exited"), "{crashed}");
    // The next ordinary question restarts it, without a new approval.
    let (again, asked) = fixture.invoke_approving("hover", json!({ "path": "a.fk", "line": 1 }));
    assert!(!asked);
    assert!(content(&again).contains("fake symbol"), "{again}");
    assert!(fixture.starts() >= 3, "started, restarted after the crash");
    let status = fixture.status();
    assert!(status["restarts"].as_u64().unwrap() >= 1, "{status}");
    assert!(
        status["lastError"].as_str().unwrap().contains("exited"),
        "{status}"
    );

    for _ in 0..3 {
        fixture.invoke("diagnostics", json!({ "path": "boom.fk" }));
    }
    let stopped = fixture.invoke("hover", json!({ "path": "a.fk", "line": 1 }));
    assert!(content(&stopped).contains("left stopped"), "{stopped}");
    assert_eq!(fixture.status()["state"], "failed");
    assert!(fixture.audit().contains("crashed"));
}

#[test]
fn an_idle_server_is_stopped_and_comes_back_when_needed() {
    let mut fixture = fixture();
    let command = fixture.command.clone();
    fixture.configure(json!({ "idleSeconds": 1, "servers": [{ "language": "fake", "extensions": ["fk"], "command": command }] }));
    fixture.invoke_approving("hover", json!({ "path": "a.fk", "line": 1 }));
    assert_eq!(fixture.status()["state"], "running");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while fixture.status()["state"] != "idle" && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    assert_eq!(fixture.status()["state"], "idle");
    let (hover, asked) = fixture.invoke_approving("hover", json!({ "path": "a.fk", "line": 1 }));
    assert!(!asked, "coming back after idling needs no new approval");
    assert!(content(&hover).contains("fake symbol"), "{hover}");
    assert_eq!(fixture.starts(), 2);
}

#[test]
fn a_missing_or_unsafe_server_is_explained_instead_of_started() {
    let mut fixture = fixture();
    fixture.configure(json!({ "servers": [{ "language": "fake", "extensions": ["fk"], "command": "kaelvik-no-such-language-server --stdio" }] }));
    let missing = fixture.invoke("hover", json!({ "path": "a.fk", "line": 1 }));
    assert_eq!(missing["isError"], true);
    assert!(content(&missing).contains("not installed"), "{missing}");
    assert!(content(&missing).contains("file_search"), "{missing}");
    assert_eq!(fixture.status()["state"], "missing");

    // A program the agent could have written is never started.
    let planted = fixture.workspace.path().join("server.sh");
    std::fs::write(&planted, "#!/bin/sh\n").unwrap();
    let command = planted.canonicalize().unwrap().display().to_string();
    fixture.configure(
        json!({ "servers": [{ "language": "fake", "extensions": ["fk"], "command": command }] }),
    );
    let refused = fixture.invoke("hover", json!({ "path": "a.fk", "line": 1 }));
    assert!(
        content(&refused).contains("inside the workspace"),
        "{refused}"
    );

    let other = fixture.invoke("hover", json!({ "path": "note.txt", "line": 1 }));
    assert!(other["isError"] == true, "{other}");

    let command = fixture.command.clone();
    fixture.configure(json!({ "enabled": false, "servers": [{ "language": "fake", "extensions": ["fk"], "command": command }] }));
    let off = fixture.invoke("hover", json!({ "path": "a.fk", "line": 1 }));
    assert!(content(&off).contains("switched off"), "{off}");
    assert_eq!(fixture.starts(), 0);
}

#[test]
fn results_in_protected_paths_are_not_shown() {
    let mut fixture = fixture();
    std::fs::create_dir_all(fixture.workspace.path().join("secret")).unwrap();
    std::fs::write(fixture.workspace.path().join("secret/x.fk"), "def greet\n").unwrap();
    fixture.invoke_approving("hover", json!({ "path": "secret/x.fk", "line": 1 }));
    fixture.call(
        "rules.set",
        json!({ "project": { "protected": [{ "pattern": "secret/", "mode": "hidden" }] } }),
    );
    let (definition, _) = fixture.invoke_approving(
        "go_to_definition",
        json!({ "path": "b.fk", "symbol": "greet" }),
    );
    let text = content(&definition);
    assert!(text.contains("a.fk:1:5"), "{definition}");
    assert!(!text.contains("secret/x.fk"), "{definition}");
    assert!(text.contains("1 more in protected paths"), "{definition}");
    let direct = fixture.invoke("hover", json!({ "path": "secret/x.fk", "line": 1 }));
    assert_eq!(direct["isError"], true, "{direct}");
}

/// Starts the server (approving its start), then returns the first answer
/// about the change itself: an approval request or a result.
fn propose(fixture: &mut Fixture, name: &str, arguments: Value) -> Value {
    let (answer, _) = fixture.invoke_approving(name, arguments);
    answer
}

fn read(fixture: &Fixture, name: &str) -> String {
    std::fs::read_to_string(fixture.workspace.path().join(name)).unwrap()
}

#[test]
fn rename_changes_every_file_after_one_approval_of_the_whole_diff() {
    let mut fixture = fixture();
    fixture.call("mode.ask_writes", json!({ "ask": true }));
    let asked = propose(
        &mut fixture,
        "rename_symbol",
        json!({ "path": "b.fk", "line": 1, "symbol": "greet", "new_name": "hello" }),
    );
    assert_eq!(asked["status"], "approval_required", "{asked}");
    assert_eq!(asked["tool"], "rename_symbol");
    let files: Vec<&str> = asked["preview"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|file| file["path"].as_str().unwrap())
        .collect();
    assert_eq!(files, ["a.fk", "b.fk"], "{asked}");
    assert!(asked["preview"]["diff"]
        .as_str()
        .unwrap()
        .contains("+def hello"));
    // Nothing is written before the person says yes.
    assert_eq!(read(&fixture, "a.fk"), "def greet\n");
    let done = fixture.call("tools.approve", json!({ "ticket": asked["ticket"] }));
    assert_eq!(done["isError"], false, "{done}");
    assert_eq!(read(&fixture, "a.fk"), "def hello\n");
    assert_eq!(read(&fixture, "b.fk"), "hello\nBAD old\n");
    assert!(content(&done).contains("[a.fk#"), "{done}");
    assert!(content(&done).contains("[b.fk#"), "{done}");
    assert!(content(&done).contains("rename `greet`"), "{done}");
    // The server judged the new text: b.fk's BAD line is still an error.
    assert!(content(&done).contains("bad thing: BAD old"), "{done}");
    // Each file is a change the person can review and undo on its own.
    assert_eq!(done["reviews"].as_array().unwrap().len(), 2, "{done}");
    assert!(fixture.audit().contains("rename_symbol"));
}

#[test]
fn a_refusal_on_any_touched_file_refuses_the_whole_rename() {
    let mut fixture = fixture();
    fixture.call(
        "rules.set",
        json!({ "project": { "protected": [{ "pattern": "a.fk", "mode": "readonly" }] } }),
    );
    let refused = propose(
        &mut fixture,
        "rename_symbol",
        json!({ "path": "b.fk", "symbol": "greet", "new_name": "hello" }),
    );
    assert_eq!(refused["isError"], true, "{refused}");
    assert!(content(&refused).contains("a.fk"), "{refused}");
    assert_eq!(read(&fixture, "a.fk"), "def greet\n");
    assert_eq!(read(&fixture, "b.fk"), "greet\nBAD old\n");
}

#[test]
fn fresh_outside_content_turns_a_rename_into_the_persons_own_answer() {
    let mut fixture = fixture();
    // Without ask-writes a rename writes at once: nothing asks.
    let done = propose(
        &mut fixture,
        "rename_symbol",
        json!({ "path": "b.fk", "line": 1, "symbol": "greet", "new_name": "hello" }),
    );
    assert_eq!(done["isError"], false, "{done}");
    assert_eq!(read(&fixture, "a.fk"), "def hello\n");

    // Outside content enters: the very same change now waits for the person.
    fixture.call("content.untrusted", json!({ "source": "web_fetch" }));
    let asked = fixture.invoke(
        "rename_symbol",
        json!({ "path": "b.fk", "line": 1, "symbol": "hello", "new_name": "greet" }),
    );
    assert_eq!(asked["status"], "approval_required", "{asked}");
    assert_eq!(asked["untrusted"].as_str(), Some("web_fetch"), "{asked}");
    assert!(
        asked["reason"]
            .as_str()
            .unwrap_or_default()
            .contains("outside content"),
        "{asked}"
    );
    // Nothing is written before the person says yes.
    assert_eq!(read(&fixture, "a.fk"), "def hello\n");
}

#[test]
fn a_file_changed_before_approval_stops_the_rename_and_nothing_is_written() {
    let mut fixture = fixture();
    fixture.call("mode.ask_writes", json!({ "ask": true }));
    let asked = propose(
        &mut fixture,
        "rename_symbol",
        json!({ "path": "a.fk", "symbol": "greet", "new_name": "hello" }),
    );
    assert_eq!(asked["status"], "approval_required", "{asked}");
    std::fs::write(
        fixture.workspace.path().join("a.fk"),
        "def greet\n# edited\n",
    )
    .unwrap();
    let done = fixture.call("tools.approve", json!({ "ticket": asked["ticket"] }));
    assert_eq!(done["isError"], true, "{done}");
    assert!(content(&done).contains("changed after"), "{done}");
    assert_eq!(read(&fixture, "b.fk"), "greet\nBAD old\n");
    // Refusing is final too, and says why.
    let again = fixture.invoke(
        "rename_symbol",
        json!({ "path": "a.fk", "symbol": "greet", "new_name": "hello" }),
    );
    let refused = fixture.call(
        "tools.reject",
        json!({ "ticket": again["ticket"], "reason": "keep the old name" }),
    );
    assert!(content(&refused).contains("keep the old name"), "{refused}");
    assert_eq!(read(&fixture, "b.fk"), "greet\nBAD old\n");
}

#[test]
fn a_rename_reaching_outside_the_workspace_or_creating_files_is_refused() {
    let mut fixture = fixture();
    let escaped = propose(
        &mut fixture,
        "rename_symbol",
        json!({ "path": "a.fk", "symbol": "greet", "new_name": "ESCAPE" }),
    );
    assert_eq!(escaped["isError"], true, "{escaped}");
    assert!(
        content(&escaped).contains("outside the workspace"),
        "{escaped}"
    );
    assert_eq!(read(&fixture, "a.fk"), "def greet\n");
    let created = fixture.invoke(
        "rename_symbol",
        json!({ "path": "a.fk", "symbol": "greet", "new_name": "CREATE" }),
    );
    assert!(
        content(&created).contains("create, rename or delete"),
        "{created}"
    );
    let bad = fixture.invoke(
        "rename_symbol",
        json!({ "path": "a.fk", "symbol": "greet", "new_name": "two words" }),
    );
    assert!(content(&bad).contains("one identifier"), "{bad}");
}

#[test]
fn code_actions_are_listed_then_applied_by_number_or_title() {
    let mut fixture = fixture();
    let (listed, _) = fixture.invoke_approving("code_action", json!({ "path": "b.fk", "line": 2 }));
    assert_eq!(listed["isError"], false, "{listed}");
    let text = content(&listed);
    assert!(
        text.contains("1. Replace BAD with GOOD [quickfix] (preferred)"),
        "{text}"
    );
    assert!(
        text.contains("2. Fix all in file [source.fixAll]"),
        "{text}"
    );
    assert!(
        text.contains("3. Run a server command — only runs a server command"),
        "{text}"
    );
    // Listing changed nothing.
    assert_eq!(read(&fixture, "b.fk"), "greet\nBAD old\n");

    let applied = fixture.invoke(
        "code_action",
        json!({ "path": "b.fk", "line": 2, "apply": 1 }),
    );
    assert_eq!(applied["isError"], false, "{applied}");
    assert_eq!(read(&fixture, "b.fk"), "greet\nGOOD old\n");
    assert_eq!(applied["reviews"].as_array().unwrap().len(), 1);

    std::fs::write(fixture.workspace.path().join("b.fk"), "greet\nBAD old\n").unwrap();
    let resolved = fixture.invoke(
        "code_action",
        json!({ "path": "b.fk", "line": 2, "apply": "fix all in file" }),
    );
    assert_eq!(resolved["isError"], false, "{resolved}");
    assert_eq!(read(&fixture, "b.fk"), "greet\nFINE old\n");

    std::fs::write(fixture.workspace.path().join("b.fk"), "greet\nBAD old\n").unwrap();
    let command = fixture.invoke(
        "code_action",
        json!({ "path": "b.fk", "line": 2, "apply": 3 }),
    );
    assert_eq!(command["isError"], true, "{command}");
    assert!(content(&command).contains("not applied"), "{command}");
    let missing = fixture.invoke(
        "code_action",
        json!({ "path": "b.fk", "line": 2, "apply": "nope" }),
    );
    assert!(content(&missing).contains("On offer"), "{missing}");
    assert_eq!(read(&fixture, "b.fk"), "greet\nBAD old\n");
}

#[test]
fn the_changing_tools_are_not_offered_while_planning_or_to_readers() {
    let mut fixture = fixture();
    let names = |fixture: &mut Fixture| -> Vec<String> {
        fixture.call("tools.list", json!({}))["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned())
            .collect()
    };
    for tool in crate::lsp::EDIT_TOOLS {
        assert!(names(&mut fixture).contains(&tool.to_owned()), "{tool}");
    }
    fixture.call("mode.set", json!({ "mode": "plan" }));
    for tool in crate::lsp::EDIT_TOOLS {
        assert!(
            !names(&mut fixture).contains(&tool.to_owned()),
            "{tool} while planning"
        );
    }
    let refused = fixture.invoke(
        "rename_symbol",
        json!({ "path": "a.fk", "symbol": "greet", "new_name": "hello" }),
    );
    assert_eq!(refused["isError"], true, "{refused}");
    assert_eq!(read(&fixture, "a.fk"), "def greet\n");
}

#[cfg(unix)]
#[test]
fn a_write_that_fails_midway_puts_back_the_files_already_written() {
    use std::os::unix::fs::PermissionsExt;
    let mut fixture = fixture();
    fixture.call("mode.ask_writes", json!({ "ask": true }));
    let asked = propose(
        &mut fixture,
        "rename_symbol",
        json!({ "path": "a.fk", "symbol": "greet", "new_name": "hello" }),
    );
    assert_eq!(asked["status"], "approval_required", "{asked}");
    let locked = fixture.workspace.path().join("b.fk");
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o444)).unwrap();
    // Root may write a read-only file; then there is nothing to show here.
    if std::fs::OpenOptions::new()
        .write(true)
        .open(&locked)
        .is_ok()
    {
        return;
    }
    let done = fixture.call("tools.approve", json!({ "ticket": asked["ticket"] }));
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert_eq!(done["isError"], true, "{done}");
    assert!(content(&done).contains("put back"), "{done}");
    assert_eq!(read(&fixture, "a.fk"), "def greet\n");
    assert_eq!(read(&fixture, "b.fk"), "greet\nBAD old\n");
}
