import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type ModelClient, type ModelEvent, runAgent, type ToolCall } from "@kaelvik/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ApprovalAnswer,
  type ApprovalRequest,
  CoreGateway,
  CoreRequestError,
} from "./core-gateway.js";
import { CoreMcpStdio, McpClient, mcpCommandLine, mcpEnvironment } from "./mcp.js";

const BINARY = resolve(
  import.meta.dirname,
  "../../../target/debug",
  process.platform === "win32" ? "kaelvik-core.exe" : "kaelvik-core",
);
const SIGNAL = new AbortController().signal;
const USAGE = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 };

let workspace: string;
let gateway: CoreGateway;
let asked: ApprovalRequest[];
let answer: ApprovalAnswer;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "kaelvik-gateway-"));
  writeFileSync(join(workspace, "note.txt"), "hello");
  writeFileSync(join(workspace, ".env"), "SECRET=1");
  asked = [];
  answer = true;
  gateway = new CoreGateway({
    binary: BINARY,
    workspace,
    auditLog: join(workspace, "audit.jsonl"),
    snapshots: join(workspace, "..", `${workspace.split(/[\\/]/).at(-1)}-snapshots`),
    sessions: join(workspace, "..", `${workspace.split(/[\\/]/).at(-1)}-sessions`),
    approve: async (request) => {
      asked.push(request);
      return answer;
    },
  });
});

afterEach(async () => {
  await gateway.close();
  rmSync(workspace, { recursive: true, force: true });
});

function call(name: string, args: ToolCall["arguments"]): ToolCall {
  return { id: "c1", name, arguments: args };
}

describe("CoreGateway", () => {
  it("answers other calls while a command runs", async () => {
    const order: string[] = [];
    const command = gateway
      .invoke(
        call("shell_run", { command: "node -e \"setTimeout(()=>console.log('slept'),2000)\"" }),
        SIGNAL,
      )
      .then((outcome) => {
        order.push("command");
        return outcome;
      });
    // Give the approval round trip time to start the command.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    const read = await gateway.invoke(call("file_read", { path: "note.txt" }), SIGNAL);
    order.push("read");
    expect(Date.now() - started).toBeLessThan(1500);
    expect(read.content).toContain("hello");
    expect((await command).content).toMatch(/^exit code 0\nslept/);
    expect(order).toEqual(["read", "command"]);
  });

  it("stopping cancels a running command and what it started", async () => {
    const stop = new AbortController();
    const started = Date.now();
    writeFileSync(
      join(workspace, "waiter.js"),
      `const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync('late.txt', 'late'), 2000)"], {
  cwd: process.cwd(),
  stdio: "ignore",
});
setInterval(() => {}, 1000);
`,
    );
    const pending = gateway.invoke(
      call("shell_run", {
        command: "node waiter.js",
        timeout_seconds: 60,
      }),
      stop.signal,
    );
    setTimeout(() => stop.abort(), 500);
    const outcome = await pending;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(outcome.isError).toBe(true);
    expect(outcome.content).toMatch(/^cancelled: the person stopped this command/);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(existsSync(join(workspace, "late.txt"))).toBe(false);
  });

  it("lists the tools the core offers", async () => {
    const names = (await gateway.list()).map((tool) => tool.name);
    expect(names).toEqual([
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
      "code_action",
    ]);
  });

  it("takes language-server settings and reports each server's state", async () => {
    await gateway.configureLsp({
      diagnosticsOnEdit: false,
      servers: [{ language: "java", enabled: false }],
    });
    const status = await gateway.lspStatus();
    expect(status.enabled).toBe(true);
    expect(status.diagnosticsOnEdit).toBe(false);
    expect(status.servers.map((server) => server.language)).toEqual([
      "typescript",
      "python",
      "rust",
      "go",
      "java",
    ]);
    expect(status.servers.find((server) => server.language === "java")?.state).toBe("disabled");
    for (const server of status.servers) {
      expect(["available", "missing", "disabled"]).toContain(server.state);
    }
    // A new language needs the files it is for.
    await expect(
      gateway.configureLsp({ servers: [{ language: "cpp", command: "clangd" }] }),
    ).rejects.toThrow(/extensions/);
    await gateway.configureLsp({});
  });

  it("asks to start a language server, then for a rename's whole multi-file change", async () => {
    // Outside the workspace (a server is never started from inside it), and outside
    // this repository, whose package.json would make node load it as a module.
    const outside = mkdtempSync(join(tmpdir(), "kaelvik-gateway-lsp-"));
    const script = join(outside, "fake-lsp.js");
    writeFileSync(
      script,
      readFileSync(
        resolve(import.meta.dirname, "../../../crates/core/src/testdata/fake-lsp.js"),
        "utf8",
      ),
    );
    await gateway.configureLsp({
      servers: [{ language: "fake", extensions: ["fk"], command: `node "${script}"` }],
    });
    await gateway.setAskWrites(true);
    writeFileSync(join(workspace, "a.fk"), "def greet\n");
    writeFileSync(join(workspace, "b.fk"), "greet\n");
    const outcome = await gateway.invoke(
      call("rename_symbol", { path: "b.fk", symbol: "greet", new_name: "hello" }),
      SIGNAL,
    );
    expect(outcome.isError, outcome.content).toBe(false);
    expect(asked.map((request) => request.tool)).toEqual(["rename_symbol", "rename_symbol"]);
    // First the server's command line, then the change with every file's diff.
    expect(asked[0]?.target).toContain("fake-lsp.js");
    const preview = asked[1]?.preview;
    expect(
      preview !== undefined && "files" in preview ? preview.files?.map((f) => f.path) : [],
    ).toEqual(["a.fk", "b.fk"]);
    expect(readFileSync(join(workspace, "a.fk"), "utf8")).toBe("def hello\n");
    expect(readFileSync(join(workspace, "b.fk"), "utf8")).toBe("hello\n");
    const reviews = (outcome.details as { reviews?: { path: string }[] } | undefined)?.reviews;
    expect(reviews?.map((review) => review.path)).toEqual(["a.fk", "b.fk"]);

    // Refusing the change writes nothing.
    answer = false;
    const refused = await gateway.invoke(
      call("rename_symbol", { path: "b.fk", symbol: "hello", new_name: "again" }),
      SIGNAL,
    );
    expect(refused.isError).toBe(true);
    expect(readFileSync(join(workspace, "b.fk"), "utf8")).toBe("hello\n");
    await gateway.close();
    rmSync(outside, { recursive: true, force: true });
  });

  it("reads a workspace file without asking", async () => {
    const outcome = await gateway.invoke(call("file_read", { path: "note.txt" }), SIGNAL);
    expect(outcome.isError).toBe(false);
    expect(outcome.content).toMatch(/^\[note\.txt#[0-9a-f]{8}\]\n1: hello\n$/);
    expect(asked).toEqual([]);
  });

  it("reads a supported image as a tool image without asking", async () => {
    writeFileSync(
      join(workspace, "pixel.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const outcome = await gateway.invoke(call("file_read", { path: "pixel.png" }), SIGNAL);
    expect(outcome.isError).toBe(false);
    expect(outcome.content).toContain("image/png, 70 bytes");
    expect(outcome.images).toEqual([
      {
        mediaType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      },
    ]);
    expect(asked).toEqual([]);
    const audit = readFileSync(join(workspace, "audit.jsonl"), "utf8");
    expect(audit).not.toContain("iVBORw0KGgo");
  });

  it("returns the core's refusal for a protected file", async () => {
    const outcome = await gateway.invoke(call("file_read", { path: ".env" }), SIGNAL);
    expect(outcome.isError).toBe(true);
    expect(outcome.content).not.toContain("SECRET");
  });

  it("reads index files inside the core and answers unchanged for the same version", async () => {
    const read = await gateway.readIndexFile("note.txt");
    expect(read?.text).toBe("hello");
    expect(read?.size).toBeGreaterThan(0);
    const again = await gateway.readIndexFile("note.txt", {
      size: read?.size ?? 0,
      mtimeMs: read?.mtimeMs ?? 0,
    });
    expect(again?.unchanged).toBe(true);
    expect(again?.text).toBeUndefined();
    expect(await gateway.readIndexFile(".env")).toBeUndefined();
  });

  it("runs a command only after the host approves it", async () => {
    const outcome = await gateway.invoke(
      call("shell_run", { command: "echo ran > marker.txt" }),
      SIGNAL,
    );
    expect(asked).toMatchObject([{ tool: "shell_run", target: "echo ran > marker.txt" }]);
    expect(outcome.isError).toBe(false);
    expect(existsSync(join(workspace, "marker.txt"))).toBe(true);
  });

  it("does not run a command the host refuses", async () => {
    answer = false;
    const outcome = await gateway.invoke(
      call("shell_run", { command: "echo ran > marker.txt" }),
      SIGNAL,
    );
    expect(outcome.isError).toBe(true);
    expect(existsSync(join(workspace, "marker.txt"))).toBe(false);
    // How the person answered stays with the result, for a reopened conversation to show.
    expect(outcome.details?.confirmation).toEqual({ decision: "refused" });
  });

  it("keeps an approval and the command as the person edited it with the result", async () => {
    answer = { approved: true, command: "echo edited" };
    const outcome = await gateway.invoke(call("shell_run", { command: "echo asked" }), SIGNAL);
    expect(outcome.content).toContain("edited");
    expect(outcome.details?.confirmation).toEqual({ decision: "approved", command: "echo edited" });
  });

  it("lets the engine change real files through the core", async () => {
    const turns: ModelEvent[][] = [
      [
        {
          type: "tool_call",
          call: call("file_write", { path: "out/result.txt", content: "done" }),
        },
        { type: "finish", stopReason: "tool_calls", usage: USAGE },
      ],
      [
        { type: "text_delta", text: "ok" },
        { type: "finish", stopReason: "end", usage: USAGE },
      ],
    ];
    const model: ModelClient = {
      async *stream() {
        yield* turns.shift() ?? [];
      },
    };
    let reason: string | undefined;
    for await (const event of runAgent({ model, tools: gateway, system: "", messages: [] })) {
      if (event.type === "run_end") reason = event.reason;
    }
    expect(reason).toBe("completed");
    expect(readFileSync(join(workspace, "out/result.txt"), "utf8")).toBe("done");
    expect(readFileSync(join(workspace, "audit.jsonl"), "utf8")).toContain('"decision":"allowed"');
  });

  it("attaches the diff to a change and can undo it", async () => {
    const read = await gateway.invoke(call("file_read", { path: "note.txt" }), SIGNAL);
    const tag = /#([0-9a-f]+)\]/.exec(read.content)?.[1] ?? "";
    const outcome = await gateway.invoke(
      call("file_write", { path: "note.txt", content: "changed\n", tag }),
      SIGNAL,
    );
    const review = outcome.details?.review as { snapshot: string; diff: string; removed: number };

    expect(review.diff).toContain("-hello");
    expect(review.diff).toContain("+changed");
    expect(await gateway.rollback(review.snapshot)).toBe("rolled_back");
    expect(readFileSync(join(workspace, "note.txt"), "utf8")).toBe("hello");
  });

  it("keeps a standing approval only where commands are confined", async () => {
    const standing = new CoreGateway({
      binary: BINARY,
      workspace,
      approve: async (request) => {
        asked.push(request);
        return "session";
      },
    });
    await standing.invoke(call("shell_run", { command: "echo one" }), SIGNAL);
    await standing.invoke(call("shell_run", { command: "echo two" }), SIGNAL);
    await standing.close();

    // Where commands are confined the first answer stands for the conversation; elsewhere each command is asked.
    // The core reports confinement with each ask — on Linux it depends on whether the network-namespace
    // sandbox could be set up on this host, so the expectation follows what the core says, not the platform.
    const confined = asked[0]?.confined === true;
    expect(asked).toHaveLength(confined ? 1 : 2);
  });

  it("keeps the core's machine error classification", async () => {
    const failure: unknown = await gateway.unlockSessions("not-a-key").then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(CoreRequestError);
    expect((failure as { coreError?: unknown }).coreError).toBe("invalid_args");
  });

  it("fails pending and later calls when the core is gone", async () => {
    await gateway.close();
    await expect(gateway.list()).rejects.toThrow(/Security core (closed|exited)/);
  });

  it("re-raises a core that died, with the posture it had", async () => {
    // A deny rule is posture: if the restarted core loses it, the restart is
    // a hole, not a recovery.
    await gateway.setRules({
      project: { protected: [{ pattern: "note.txt", mode: "hidden" }] },
    });
    const before = gateway.pid;
    expect(before).toBeDefined();
    process.kill(before as number, "SIGKILL");
    // The kill is asynchronous to the gateway; the next request is what
    // re-raises the core, and it may have to wait for the death notice first.
    let denied = "";
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (gateway.pid !== before) break;
      await gateway.list().catch(() => undefined);
    }
    expect(gateway.pid).toBeDefined();
    expect(gateway.pid).not.toBe(before);
    const read = await gateway.invoke(call("file_read", { path: "note.txt" }), SIGNAL);
    denied = read.isError ? read.content : "";
    expect(denied).not.toBe("");
  }, 30_000);

  it("a deliberately closed core stays closed", async () => {
    const before = gateway.pid;
    await gateway.close();
    await expect(gateway.list()).rejects.toThrow(/Security core (closed|exited)/);
    expect(gateway.pid).toBe(before);
  });

  it("gives up after repeated crashes instead of restarting forever", async () => {
    for (let round = 0; round < 4; round += 1) {
      const pid = gateway.pid;
      if (pid === undefined) break;
      const before = pid;
      process.kill(pid, "SIGKILL");
      for (let attempt = 0; attempt < 40 && gateway.pid === before; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        await gateway.list().catch(() => undefined);
      }
    }
    await expect(gateway.list()).rejects.toThrow();
  }, 60_000);

  it("deferred submission denies pushing outright and cannot be reopened", async () => {
    await gateway.deferSubmission();
    // A git host configured afterwards — even a real one — must not reopen
    // either the submit tool or the denial of push-shaped commands.
    await gateway.setGitHost({
      host: "git.example",
      credential: async () => "unused",
      openPullRequest: async () => "https://git.example/pr/1",
    });

    const names = (await gateway.list()).map((tool) => tool.name);
    expect(names).not.toContain("git_submit");

    const pushed = await gateway.invoke(
      call("shell_run", { command: "git push origin main" }),
      SIGNAL,
    );
    expect(pushed.isError).toBe(true);
    expect(pushed.content).toContain("deferred");
    // The denial is unconditional: nobody is asked, so there is nothing a
    // scripted or confused approval answer could widen.
    expect(asked).toEqual([]);

    const submit = await gateway.invoke(call("git_submit", { title: "t", body: "b" }), SIGNAL);
    expect(submit.isError).toBe(true);
    expect(asked).toEqual([]);
  });

  it("owns an MCP stdio server and forwards its protocol lines", async () => {
    mkdirSync(join(workspace, "space dir"));
    writeFileSync(
      join(workspace, "space dir", "fake-mcp.cjs"),
      `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "notifications/initialized") return;
  const result = method === "initialize"
    ? { protocolVersion: "2024-11-05", capabilities: { tools: {} } }
    : method === "tools/list"
      ? { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: "echo: " + params.arguments.text + " / " + process.env.FAKE_SECRET }] };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});
`,
    );
    const spec = {
      id: "fake",
      name: "fake",
      command: process.execPath,
      args: [join(workspace, "space dir", "fake-mcp.cjs")],
      env: { FAKE_SECRET: "server-only" },
    };
    const client = new McpClient(
      spec,
      new CoreMcpStdio(
        gateway,
        "fake",
        mcpCommandLine(spec),
        mcpEnvironment(process.env, spec.env),
      ),
    );

    await client.start();
    expect(client.tools.map((tool) => tool.name)).toEqual(["echo"]);
    await expect(client.call("echo", { text: "hi" }, SIGNAL)).resolves.toEqual({
      content: "echo: hi / server-only",
      isError: false,
    });
    client.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const audit = readFileSync(join(workspace, "audit.jsonl"), "utf8");
    expect(audit).toContain('"mcp"');
    expect(audit).toContain("started");
    expect(audit).not.toContain("server-only");
  });

  it("tails the verified record stream forward, contiguous from zero", async () => {
    const id = randomUUID();
    await gateway.unlockSessions(randomBytes(32).toString("hex"));
    await gateway.appendSession(id, "T", 0, [
      { role: "user", content: "one" },
      {
        role: "assistant",
        content: [{ type: "text", text: "two" }],
        stopReason: "end",
        usage: USAGE,
      },
    ]);
    const first = await gateway.tailSession(id, 0, 100);
    expect(first.more).toBe(false);
    // meta plus two messages, positions contiguous from zero.
    expect(first.frames.map((item) => item.seq)).toEqual([0, 1, 2]);
    expect(first.frames[0]?.kind).toBe("meta");
    expect(first.frames[1]?.kind).toBe("message");
    // Resuming from next yields nothing until more is written.
    expect((await gateway.tailSession(id, first.next, 100)).frames).toEqual([]);
    await gateway.appendSession(id, "T", 2, [{ role: "user", content: "three" }]);
    const more = await gateway.tailSession(id, first.next, 100);
    expect(more.frames.map((item) => item.seq)).toEqual([3]);
    expect((more.frames[0]?.body as { content: string } | undefined)?.content).toBe("three");
  });

  it("rejects stale transcript offsets and replays acknowledged writes exactly once", async () => {
    const id = randomUUID();
    const writeId = randomUUID();
    await gateway.unlockSessions(randomBytes(32).toString("hex"));
    const messages = [
      { role: "user", content: "first" },
      { role: "user", content: "next" },
    ];
    const append = () =>
      gateway.appendSession(id, "T", 0, messages, undefined, undefined, { writeId });
    const first = await append();
    expect(first.count).toBe(2);
    const tail = await gateway.tailSession(id, 0, 100);
    expect(await append()).toEqual(first);
    expect(await gateway.tailSession(id, 0, 100)).toEqual(tail);
    await expect(gateway.appendSession(id, "T", 1, [])).rejects.toThrow();
    expect((await gateway.readSession(id, undefined, 100)).messages).toEqual(messages);
    const withdrawal = { writeId: randomUUID(), truncateFrom: 2, expectedRevision: first.revision };
    const withdraw = () => gateway.appendSession(id, "T", 1, [], undefined, undefined, withdrawal);
    const second = await withdraw();
    expect(second.count).toBe(1);
    expect(await withdraw()).toEqual(second);
    expect((await gateway.readSession(id, undefined, 100)).messages).toEqual(messages.slice(0, 1));
    const replacement = { role: "user", content: "replacement" };
    await gateway.appendSession(id, "T", 1, [replacement]);
    await expect(
      gateway.appendSession(id, "T", 2, messages, undefined, undefined, {
        writeId: randomUUID(),
        expectedRevision: first.revision,
      }),
    ).rejects.toThrow();
    await expect(
      gateway.appendSession(id, "T", 1, [], undefined, undefined, {
        ...withdrawal,
        writeId: randomUUID(),
      }),
    ).rejects.toThrow();
    expect((await gateway.readSession(id, undefined, 100)).messages.at(-1)).toEqual(replacement);
  });

  it("round-trips session lineage through the core store", async () => {
    const parent = randomUUID();
    const branch = randomUUID();
    await gateway.unlockSessions(randomBytes(32).toString("hex"));
    await gateway.appendSession(parent, "Parent", 0, [
      { role: "user", content: "one" },
      { role: "user", content: "two" },
    ]);
    await gateway.appendSession(branch, "Branch", 0, [], undefined, { parent, fork: 1 });

    const listed = await gateway.listSessions();
    expect(listed.find((session) => session.id === branch)).toMatchObject({ parent, fork: 1 });
    const page = await gateway.readSession(branch, undefined, 10);
    expect(page).toMatchObject({ parent, fork: 1 });
    const replay = await gateway.tailSession(branch, 0, 10);
    expect(replay.frames[0]?.body).toMatchObject({ parent, fork: 1 });
  });
});
