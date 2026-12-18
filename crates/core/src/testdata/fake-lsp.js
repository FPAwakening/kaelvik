// A tiny language server for the core's tests. Language "fake", files *.fk.
// `def NAME` declares NAME; any other whole-word NAME uses it. A line with BAD
// is an error (its message is the line's text); a document containing CRASH makes the server exit at once.
// Every start appends a line to the file named by its first argument.
// Renaming renames every whole-word occurrence; new names ESCAPE and CREATE
// make it also edit a file outside the workspace, or create a file. On a
// line with BAD it offers code actions: a quick fix with its edit, one whose
// edit comes from codeAction/resolve, and a bare server command.
const fs = require("node:fs");
const delay = Number(process.argv[3] ?? 50);
const { fileURLToPath, pathToFileURL } = require("node:url");
if (process.argv[2]) fs.appendFileSync(process.argv[2], "start\n");
const docs = new Map();
const versions = new Map();
let buffer = Buffer.alloc(0);
function send(message) {
  const body = Buffer.from(JSON.stringify(message));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}
function wordAt(text, line, character) {
  const content = text.split("\n")[line] ?? "";
  let start = character;
  let end = character;
  while (start > 0 && /\w/.test(content[start - 1])) start--;
  while (end < content.length && /\w/.test(content[end])) end++;
  return content.slice(start, end);
}
function occurrences(word, declarationsOnly) {
  const found = [];
  for (const [uri, text] of docs) {
    text.split("\n").forEach((content, line) => {
      const pattern = new RegExp(`\\b${word}\\b`, "g");
      for (const match of content.matchAll(pattern)) {
        const declares = content.slice(0, match.index).trimEnd().endsWith("def");
        if (!declarationsOnly || declares) {
          found.push({
            uri,
            range: {
              start: { line, character: match.index },
              end: { line, character: match.index + word.length },
            },
          });
        }
      }
    });
  }
  return found;
}
function publish(uri) {
  const text = docs.get(uri) ?? "";
  if (text.includes("CRASH")) process.exit(3);
  const diagnostics = [];
  text.split("\n").forEach((content, line) => {
    const at = content.indexOf("BAD");
    if (at >= 0)
      diagnostics.push({
        range: { start: { line, character: at }, end: { line, character: at + 3 } },
        severity: 1,
        source: "fake",
        code: "F1",
        message: `bad thing: ${content.trim()}`,
      });
  });
  setTimeout(
    () =>
      send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri, diagnostics },
      }),
    delay,
  );
}
function handle(message) {
  const { id, method, params } = message;
  const reply = (result) => send({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      {
        // Like a real server, it knows the project's files on disk, not only the open ones.
        const root = fileURLToPath(params.rootUri);
        const walk = (dir) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const path = `${dir}/${entry.name}`;
            if (entry.isDirectory()) walk(path);
            else if (entry.name.endsWith(".fk"))
              docs.set(pathToFileURL(path).href, fs.readFileSync(path, "utf8"));
          }
        };
        walk(root);
      }
      return reply({
        capabilities: {
          textDocumentSync: 1,
          definitionProvider: true,
          referencesProvider: true,
          hoverProvider: true,
          workspaceSymbolProvider: true,
          renameProvider: true,
          codeActionProvider: { resolveProvider: true },
        },
      });
    case "textDocument/didOpen":
      docs.set(params.textDocument.uri, params.textDocument.text);
      versions.set(params.textDocument.uri, params.textDocument.version);
      return publish(params.textDocument.uri);
    case "textDocument/didChange":
      docs.set(params.textDocument.uri, params.contentChanges[0].text);
      versions.set(params.textDocument.uri, params.textDocument.version);
      return publish(params.textDocument.uri);
    case "textDocument/didClose":
      docs.delete(params.textDocument.uri);
      return;
    case "textDocument/definition": {
      const word = wordAt(
        docs.get(params.textDocument.uri) ?? "",
        params.position.line,
        params.position.character,
      );
      return reply(occurrences(word, true));
    }
    case "textDocument/references": {
      const word = wordAt(
        docs.get(params.textDocument.uri) ?? "",
        params.position.line,
        params.position.character,
      );
      return reply(occurrences(word, false));
    }
    case "textDocument/hover": {
      const word = wordAt(
        docs.get(params.textDocument.uri) ?? "",
        params.position.line,
        params.position.character,
      );
      return reply(
        word ? { contents: { kind: "markdown", value: `fake symbol \`${word}\`` } } : null,
      );
    }
    case "textDocument/rename": {
      const word = wordAt(
        docs.get(params.textDocument.uri) ?? "",
        params.position.line,
        params.position.character,
      );
      if (!word) return reply(null);
      const changes = {};
      for (const { uri, range } of occurrences(word, false)) {
        if (!changes[uri]) changes[uri] = [];
        changes[uri].push({ range, newText: params.newName });
      }
      if (params.newName === "ESCAPE") {
        changes[pathToFileURL(__filename).href] = [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            newText: "x",
          },
        ];
      }
      if (params.newName === "CREATE") {
        return reply({
          documentChanges: [{ kind: "create", uri: `${params.textDocument.uri}.new` }],
        });
      }
      return reply({ changes });
    }
    case "textDocument/codeAction": {
      const { uri } = params.textDocument;
      const text = docs.get(uri) ?? "";
      const line = params.range.start.line;
      const content = text.split("\n")[line] ?? "";
      const at = content.indexOf("BAD");
      if (at < 0) return reply([]);
      const range = { start: { line, character: at }, end: { line, character: at + 3 } };
      return reply([
        {
          title: "Replace BAD with GOOD",
          kind: "quickfix",
          isPreferred: true,
          diagnostics: params.context.diagnostics,
          edit: {
            documentChanges: [
              {
                textDocument: { uri, version: versions.get(uri) ?? null },
                edits: [{ range, newText: "GOOD" }],
              },
            ],
          },
        },
        { title: "Fix all in file", kind: "source.fixAll", data: { uri } },
        { title: "Run a server command", command: "fake.run", arguments: [] },
      ]);
    }
    case "codeAction/resolve": {
      const { uri } = params.data;
      const edits = [];
      (docs.get(uri) ?? "").split("\n").forEach((content, line) => {
        const at = content.indexOf("BAD");
        if (at >= 0)
          edits.push({
            range: { start: { line, character: at }, end: { line, character: at + 3 } },
            newText: "FINE",
          });
      });
      return reply({ ...params, edit: { changes: { [uri]: edits } } });
    }
    case "workspace/symbol":
      return reply(
        occurrences(params.query, true).map((location) => ({
          name: params.query,
          kind: 12,
          location,
        })),
      );
    case "shutdown":
      return reply(null);
    default:
      if (id !== undefined && method !== undefined) reply(null);
  }
}
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const header = buffer.indexOf("\r\n\r\n");
    if (header < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.slice(0, header).toString())[1]);
    if (buffer.length < header + 4 + length) return;
    const body = buffer.slice(header + 4, header + 4 + length).toString();
    buffer = buffer.slice(header + 4 + length);
    handle(JSON.parse(body));
  }
});
