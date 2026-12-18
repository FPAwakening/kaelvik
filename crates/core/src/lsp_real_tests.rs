//! The language tools against the real servers, when they are installed.
//! Each test says "skipped" and passes when its server is not on PATH or
//! does not work there (answers no `initialize`), so the
//! suite stays green on machines without them; the box that builds kaelvik
//! installs typescript-language-server, pyright, rust-analyzer and gopls.

use serde_json::{json, Value};

use crate::audit::Audit;
use crate::paths::Workspace;
use crate::review::Snapshots;
use crate::server::Server;
use crate::testing::TempDir;

struct Project {
    workspace: TempDir,
    server: Server,
}

/// Whether `program` is on PATH at all (cheap; for choosing between alternatives).
fn installed(program: &str) -> bool {
    let outside = TempDir::new("lsp-real-probe");
    crate::lsp::locate(program, &outside.path().canonicalize().unwrap()).is_ok()
}

/// Whether `program` is installed and really works as a language server.
/// Being on PATH is not enough: rustup puts a `rust-analyzer` proxy there
/// that only fails until the component is added. So the server is started
/// with its default command line and must answer `initialize`.
fn usable(program: &str) -> Result<(), String> {
    let outside = TempDir::new("lsp-real-probe");
    let root = outside.path().canonicalize().unwrap();
    let located = crate::lsp::locate(program, &root)?;
    let command = crate::lsp::default_specs()
        .into_iter()
        .flat_map(|spec| spec.commands)
        .find(|command| command.split_whitespace().next() == Some(program))
        .unwrap_or_else(|| program.to_owned());
    let mut child = std::process::Command::new(&located)
        .args(command.split_whitespace().skip(1))
        .current_dir(&root)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|error| format!("{program} does not start: {error}"))?;
    let initialize = json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "processId": null, "rootUri": crate::lsp::path_to_uri(&root), "capabilities": {} }
    });
    let mut stdin = child.stdin.take().unwrap();
    let _ = std::io::Write::write_all(&mut stdin, &crate::lsp::frame(&initialize));
    let stdout = child.stdout.take().unwrap();
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = std::io::BufReader::new(stdout);
        while let Some(message) = crate::lsp::read_message(&mut reader) {
            if message.get("id") == Some(&json!(1)) {
                let _ = send.send(message);
                return;
            }
        }
    });
    let answered = receive.recv_timeout(std::time::Duration::from_secs(60));
    let _ = child.kill();
    let mut error = String::new();
    if answered.is_err() {
        if let Some(mut stderr) = child.stderr.take() {
            let _ = std::io::Read::read_to_string(&mut stderr, &mut error);
        }
    }
    let _ = child.wait();
    drop(stdin);
    match answered {
        Ok(_) => Ok(()),
        Err(_) => Err(format!(
            "{program} is on PATH but did not answer initialize: {}",
            error.lines().next().unwrap_or("no output")
        )),
    }
}

fn project(program: &str, files: &[(&str, &str)]) -> Option<Project> {
    if let Err(why) = usable(program) {
        eprintln!("skipped: {why}");
        return None;
    }
    let workspace = TempDir::new("lsp-real");
    for (path, text) in files {
        let path = workspace.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    let server = Server::new(
        Workspace::open(workspace.path()).unwrap(),
        Audit::to_file(&workspace.path().join(".audit.jsonl")).unwrap(),
        Snapshots::new(None),
        None,
    );
    Some(Project { workspace, server })
}

impl Project {
    fn call(&mut self, method: &str, params: Value) -> Value {
        let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let response: Value =
            serde_json::from_str(&self.server.handle_line(&request.to_string())).unwrap();
        assert!(response.get("error").is_none(), "{method}: {response}");
        response["result"].clone()
    }

    fn invoke(&mut self, name: &str, arguments: Value) -> Value {
        let first = self.call(
            "tools.invoke",
            json!({ "name": name, "arguments": arguments }),
        );
        let result = if first["status"] == "approval_required" {
            let ticket = first["ticket"].clone();
            self.call("tools.approve", json!({ "ticket": ticket }))
        } else {
            first
        };
        assert_eq!(result["isError"], false, "{name}: {result}");
        result
    }

    fn text(&mut self, name: &str, arguments: Value) -> String {
        self.invoke(name, arguments)["content"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    }

    /// Edits through file_edit and returns the tool's whole answer.
    fn edit(&mut self, path: &str, search: &str, replace: &str) -> Value {
        let read = self.text("file_read", json!({ "path": path }));
        let tag = read
            .lines()
            .next()
            .unwrap()
            .split('#')
            .nth(1)
            .unwrap()
            .trim_end_matches(']')
            .to_owned();
        self.invoke(
            "file_edit",
            json!({ "path": path, "tag": tag, "edits": [{ "search": search, "replace": replace }] }),
        )
    }
}

fn introduced(edited: &Value) -> u64 {
    edited["diagnostics"]["introduced"].as_u64().unwrap_or(0)
}

#[test]
fn typescript_definitions_references_hover_and_new_errors() {
    let Some(mut project) = project(
        "typescript-language-server",
        &[
            ("tsconfig.json", r#"{ "compilerOptions": { "strict": true, "target": "es2022", "module": "nodenext" }, "include": ["src"] }"#),
            ("src/main.ts", "import { add } from \"./math.js\";\n\nconst total: number = add(1, 2);\nconsole.log(total, add(3, 4));\n"),
            ("src/math.ts", "export function add(a: number, b: number): number {\n  return a + b;\n}\n"),
        ],
    ) else {
        return;
    };
    let definition = project.text(
        "go_to_definition",
        json!({ "path": "src/main.ts", "line": 3, "symbol": "add" }),
    );
    assert!(definition.contains("src/math.ts:1:"), "{definition}");
    let references = project.text(
        "find_references",
        json!({ "path": "src/math.ts", "symbol": "add" }),
    );
    assert!(references.contains("src/main.ts:4:"), "{references}");
    let hover = project.text(
        "hover",
        json!({ "path": "src/main.ts", "line": 3, "symbol": "total" }),
    );
    assert!(hover.contains("number"), "{hover}");
    let symbols = project.text(
        "workspace_symbols",
        json!({ "query": "add", "language": "typescript" }),
    );
    assert!(symbols.contains("src/math.ts"), "{symbols}");
    let edited = project.edit("src/main.ts", "add(1, 2)", "add(1, \"2\")");
    assert!(introduced(&edited) >= 1, "{edited}");
    assert!(
        edited["content"]
            .as_str()
            .unwrap()
            .contains("src/main.ts:3:"),
        "{edited}"
    );
}

#[test]
fn python_with_pyright() {
    let program = if installed("pyright-langserver") {
        "pyright-langserver"
    } else {
        "basedpyright-langserver"
    };
    let Some(mut project) = project(
        program,
        &[
            ("app.py", "from util import greet\n\nmessage: str = greet(\"kaelvik\")\nprint(message)\n"),
            ("util.py", "def greet(name: str) -> str:\n    \"\"\"Say hello.\"\"\"\n    return \"hello \" + name\n"),
        ],
    ) else {
        return;
    };
    let definition = project.text(
        "go_to_definition",
        json!({ "path": "app.py", "line": 3, "symbol": "greet" }),
    );
    assert!(definition.contains("util.py:1:"), "{definition}");
    let references = project.text(
        "find_references",
        json!({ "path": "util.py", "symbol": "greet" }),
    );
    assert!(references.contains("app.py:3:"), "{references}");
    let hover = project.text("hover", json!({ "path": "app.py", "symbol": "greet" }));
    assert!(hover.contains("str"), "{hover}");
    let edited = project.edit(
        "app.py",
        "message: str = greet(\"kaelvik\")",
        "message: int = greet(\"kaelvik\")",
    );
    assert_eq!(introduced(&edited), 1, "{edited}");
}

#[test]
fn rust_with_rust_analyzer() {
    let Some(mut project) = project(
        "rust-analyzer",
        &[
            ("Cargo.toml", "[package]\nname = \"demo\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[dependencies]\n"),
            ("src/lib.rs", "pub mod shapes;\n\npub fn total_area(items: &[shapes::Square]) -> u32 {\n    items.iter().map(shapes::Square::area).sum()\n}\n"),
            ("src/shapes.rs", "pub struct Square {\n    pub side: u32,\n}\n\nimpl Square {\n    pub fn area(&self) -> u32 {\n        self.side * self.side\n    }\n}\n"),
        ],
    ) else {
        return;
    };
    let definition = project.text(
        "go_to_definition",
        json!({ "path": "src/lib.rs", "line": 4, "symbol": "area" }),
    );
    assert!(definition.contains("src/shapes.rs:6:"), "{definition}");
    let references = project.text(
        "find_references",
        json!({ "path": "src/shapes.rs", "symbol": "Square" }),
    );
    assert!(references.contains("src/lib.rs:3:"), "{references}");
    let hover = project.text(
        "hover",
        json!({ "path": "src/lib.rs", "line": 3, "symbol": "total_area" }),
    );
    assert!(hover.contains("fn total_area"), "{hover}");
    // rust-analyzer answers with versioned document changes.
    let renamed = project.text(
        "rename_symbol",
        json!({ "path": "src/shapes.rs", "symbol": "area", "new_name": "surface" }),
    );
    assert!(renamed.contains("[src/lib.rs#"), "{renamed}");
    let lib = std::fs::read_to_string(project.workspace.path().join("src/lib.rs")).unwrap();
    assert!(lib.contains("shapes::Square::surface"), "{lib}");
    let edited = project.edit("src/shapes.rs", "self.side * self.side", "\"wrong\"");
    assert!(introduced(&edited) >= 1, "{edited}");
    let _ = &project.workspace;
}

#[test]
fn go_with_gopls() {
    let Some(mut project) = project(
        "gopls",
        &[
            ("go.mod", "module example.com/demo\n\ngo 1.22\n"),
            ("main.go", "package main\n\nimport \"fmt\"\n\nfunc main() {\n\tfmt.Println(Double(21))\n}\n"),
            ("util.go", "package main\n\n// Double returns twice n.\nfunc Double(n int) int {\n\treturn n * 2\n}\n"),
        ],
    ) else {
        return;
    };
    let definition = project.text(
        "go_to_definition",
        json!({ "path": "main.go", "line": 6, "symbol": "Double" }),
    );
    assert!(definition.contains("util.go:4:"), "{definition}");
    let references = project.text(
        "find_references",
        json!({ "path": "util.go", "symbol": "Double" }),
    );
    assert!(references.contains("main.go:6:"), "{references}");
    let symbols = project.text(
        "workspace_symbols",
        json!({ "query": "Double", "language": "go" }),
    );
    assert!(symbols.contains("util.go"), "{symbols}");
    let renamed = project.text(
        "rename_symbol",
        json!({ "path": "util.go", "symbol": "Double", "new_name": "Twice" }),
    );
    assert!(renamed.contains("[main.go#"), "{renamed}");
    let main = std::fs::read_to_string(project.workspace.path().join("main.go")).unwrap();
    assert!(main.contains("fmt.Println(Twice(21))"), "{main}");
    let edited = project.edit("main.go", "Twice(21)", "Twice(\"x\")");
    assert_eq!(introduced(&edited), 1, "{edited}");
}

#[test]
fn typescript_rename_and_quick_fix_change_every_file_through_the_core() {
    let Some(mut project) = project(
        "typescript-language-server",
        &[
            ("tsconfig.json", r#"{ "compilerOptions": { "strict": true, "target": "es2022", "module": "nodenext" }, "include": ["src"] }"#),
            ("src/main.ts", "import { add } from \"./math.js\";\n\nconst total: number = add(1, 2);\nconsole.log(total, add(3, 4));\n"),
            ("src/math.ts", "export function add(a: number, b: number): number {\n  return a + b;\n}\n"),
            ("src/other.ts", "const doubled: number = twice(2);\nconsole.log(doubled);\n"),
            ("src/twice.ts", "export function twice(n: number): number {\n  return n * 2;\n}\n"),
        ],
    ) else {
        return;
    };
    let renamed = project.invoke(
        "rename_symbol",
        json!({ "path": "src/math.ts", "symbol": "add", "new_name": "sum" }),
    );
    let text = renamed["content"].as_str().unwrap_or_default();
    assert!(text.contains("[src/main.ts#"), "{renamed}");
    assert!(text.contains("[src/math.ts#"), "{renamed}");
    let main = std::fs::read_to_string(project.workspace.path().join("src/main.ts")).unwrap();
    assert_eq!(
        main,
        "import { sum } from \"./math.js\";\n\nconst total: number = sum(1, 2);\nconsole.log(total, sum(3, 4));\n"
    );
    assert!(
        std::fs::read_to_string(project.workspace.path().join("src/math.ts"))
            .unwrap()
            .starts_with("export function sum(")
    );

    let listed = project.text(
        "code_action",
        json!({ "path": "src/other.ts", "line": 1, "symbol": "twice" }),
    );
    let number = listed
        .lines()
        .find(|line| line.contains("import") && line.contains("twice"))
        .and_then(|line| line.split('.').next())
        .and_then(|number| number.trim().parse::<u64>().ok());
    let Some(number) = number else {
        panic!("no import fix offered:\n{listed}");
    };
    project.invoke(
        "code_action",
        json!({ "path": "src/other.ts", "line": 1, "symbol": "twice", "apply": number }),
    );
    let other = std::fs::read_to_string(project.workspace.path().join("src/other.ts")).unwrap();
    assert!(
        other.starts_with("import { twice } from \"./twice"),
        "{other}"
    );
    assert!(
        other.contains("const doubled: number = twice(2);"),
        "{other}"
    );
}
