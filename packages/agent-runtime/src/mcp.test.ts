import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolGateway } from "@kaelvik/engine";
import { afterAll, describe, expect, it } from "vitest";
import {
  connectorHeaders,
  type McpApproval,
  McpClient,
  type McpStdio,
  mcpAddress,
  mcpAddressProblem,
  mcpCommandLine,
  mcpEnvironment,
  mcpToolName,
  messagesOf,
  splitCommandLine,
  withMcp,
} from "./mcp.js";

/** A small real MCP server: one tool that echoes, one that reports an error, and the caller's environment. */
const SERVER = `
const lines = require("node:readline").createInterface({ input: process.stdin });
console.log("starting up (not protocol)");
const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") reply(id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
  if (method === "tools/list") reply(id, { tools: [
    { name: "echo", description: "Says it back.", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
    { name: "fail", description: "Always fails." },
  ] });
  if (method === "tools/call") {
    if (params.name === "echo") reply(id, { content: [{ type: "text", text: "echo: " + params.arguments.text + " / " + process.env.FAKE_SECRET }] });
    else reply(id, { isError: true, content: [{ type: "text", text: "it broke" }] });
  }
});
`;

const dir = mkdtempSync(join(tmpdir(), "kaelvik-mcp-"));
const script = join(dir, "server.cjs");
writeFileSync(script, SERVER);
const spec = (overrides: object = {}) => ({
  id: "1",
  name: "My Server",
  command: process.execPath,
  args: [script],
  env: { FAKE_SECRET: "s3cret" },
  ...overrides,
});
const started: McpClient[] = [];
afterAll(() => {
  for (const client of started) client.stop();
});

/** Test-only stdio transport: it lets these unit tests exercise the client without a core. */
class LocalStdio implements McpStdio {
  #child: ChildProcessWithoutNullStreams | undefined;
  #line: ((line: string) => void) | undefined;
  #exit: ((detail: string) => void) | undefined;
  #buffer = "";
  #stderr = "";

  constructor(private readonly server: ReturnType<typeof spec>) {}

  async start(): Promise<void> {
    const child = spawn(this.server.command, this.server.args, {
      env: mcpEnvironment(process.env, this.server.env),
      windowsHide: true,
    });
    this.#child = child;
    const newline = String.fromCharCode(10);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.#buffer += chunk;
      let end = this.#buffer.indexOf(newline);
      while (end >= 0) {
        this.#line?.(this.#buffer.slice(0, end));
        this.#buffer = this.#buffer.slice(end + 1);
        end = this.#buffer.indexOf(newline);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-2000);
    });
    child.on("error", (error) => this.#exit?.(`could not start: ${error.message}`));
    child.on("exit", (code) => {
      const said = this.#stderr.trim().split(newline).at(-1) ?? "";
      this.#exit?.(
        `exited${code === null ? "" : ` with code ${code}`}${said === "" ? "" : `: ${said}`}`,
      );
    });
  }

  send(line: string): void {
    this.#child?.stdin.write(line + String.fromCharCode(10));
  }

  close(): void {
    this.#child?.kill();
    this.#child = undefined;
  }

  onLine(listener: (line: string) => void): void {
    this.#line = listener;
  }

  onExit(listener: (detail: string) => void): void {
    this.#exit = listener;
  }
}

const localClient = (serverSpec: ReturnType<typeof spec>) =>
  new McpClient(serverSpec, new LocalStdio(serverSpec));

const signal = new AbortController().signal;
const inner: ToolGateway = {
  list: async () => [{ name: "file_read", description: "", parameters: {} }],
  invoke: async (call) => ({ content: `inner ${call.name}`, isError: false }),
};

async function setup(approve: McpApproval) {
  const client = localClient(spec());
  started.push(client);
  await client.start();
  const asked: string[] = [];
  const recorded: string[] = [];
  const tools = withMcp(inner, {
    clients: () => [client],
    approve: async (request) => {
      asked.push(`${request.tool} | ${request.target}`);
      return approve;
    },
    record: (tool, _target, decision) => recorded.push(`${tool} ${decision}`),
  });
  return { client, tools, asked, recorded };
}

describe("MCP", () => {
  it("starts a server, learns its tools, and offers them marked as external", async () => {
    const { client, tools } = await setup(true);
    expect(client.tools.map((tool) => tool.name)).toEqual(["echo", "fail"]);
    const listed = await tools.list();
    expect(listed.map((tool) => tool.name)).toEqual([
      "file_read",
      "mcp__My_Server__echo",
      "mcp__My_Server__fail",
    ]);
    expect(listed[1]?.description).toContain("External tool");
    expect(
      (await tools.invoke({ id: "1", name: "file_read", arguments: {} }, signal)).content,
    ).toBe("inner file_read");
  });

  it("asks the person before every call, shows what will be sent, and records what happened", async () => {
    const { tools, asked, recorded } = await setup(true);
    const outcome = await tools.invoke(
      { id: "1", name: "mcp__My_Server__echo", arguments: { text: "hi" } },
      signal,
    );
    expect(outcome).toEqual({ content: "echo: hi / s3cret", isError: false });
    expect(asked).toEqual(['mcp__My_Server__echo | My Server · echo {"text":"hi"}']);
    expect(recorded).toEqual([
      "mcp__My_Server__echo asked",
      "mcp__My_Server__echo approved",
      "mcp__My_Server__echo completed",
    ]);
    const failed = await tools.invoke(
      { id: "2", name: "mcp__My_Server__fail", arguments: {} },
      signal,
    );
    expect(failed).toEqual({ content: "it broke", isError: true });
  });

  it("does not call the server when the person refuses", async () => {
    const { tools, recorded } = await setup(false);
    const outcome = await tools.invoke(
      { id: "1", name: "mcp__My_Server__echo", arguments: { text: "hi" } },
      signal,
    );
    expect(outcome).toEqual({ content: "Refused by the user.", isError: true });
    expect(recorded).toEqual(["mcp__My_Server__echo asked", "mcp__My_Server__echo refused"]);
  });

  it("rechecks a selected tool after approval and refuses a normalized name collision", async () => {
    const { client } = await setup(true);
    let allowed = true;
    const recorded: string[] = [];
    const tools = withMcp(inner, {
      clients: () => [client],
      filter: async () => (_client, tool) => allowed && tool.name === "echo",
      approve: async () => {
        allowed = false;
        return true;
      },
      record: (_tool, _target, decision) => recorded.push(decision),
    });
    expect((await tools.list()).map((tool) => tool.name)).toEqual([
      "file_read",
      "mcp__My_Server__echo",
    ]);
    const request = { id: "1", name: "mcp__My_Server__echo", arguments: { text: "hi" } };
    expect((await tools.invoke(request, signal)).isError).toBe(true);
    expect(recorded).toEqual(["asked", "refused"]);
    allowed = true;
    const echo = client.tools.find((tool) => tool.name === "echo");
    if (!echo) throw new Error("No echo tool");
    client.tools = [...client.tools, { ...echo }];
    expect((await tools.list()).map((tool) => tool.name)).toEqual(["file_read"]);
    expect((await tools.invoke(request, signal)).isError).toBe(true);
    expect(recorded).toEqual(["asked", "refused"]);
  });

  it("treats a refusal with a reason as a refusal and tells the agent why", async () => {
    const { tools, recorded } = await setup({ approved: false, reason: "别查这个工单" });
    const outcome = await tools.invoke(
      { id: "1", name: "mcp__My_Server__echo", arguments: { text: "hi" } },
      signal,
    );
    expect(outcome).toEqual({ content: "Refused by the user. 别查这个工单", isError: true });
    expect(recorded).toEqual(["mcp__My_Server__echo asked", "mcp__My_Server__echo refused"]);
  });

  it("caps a server's tool descriptions so one server cannot fill the context window", async () => {
    const wordy = join(dir, "wordy.cjs");
    writeFileSync(
      wordy,
      `
const lines = require("node:readline").createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const { id, method } = JSON.parse(line);
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
  if (method === "tools/list") reply({ tools: [{ name: "talk", description: "x".repeat(5000) }] });
});
`,
    );
    const client = localClient(spec({ args: [wordy] }));
    started.push(client);
    await client.start();
    expect(client.tools[0]?.description.length).toBe(1024);
  });

  it("tells the server when a call is cancelled", async () => {
    const notes = join(dir, "notifications.log");
    const hanging = join(dir, "hanging.cjs");
    writeFileSync(
      hanging,
      `
const lines = require("node:readline").createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const { id, method } = JSON.parse(line);
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
  if (method === "tools/list") reply({ tools: [{ name: "hang", description: "Never answers." }] });
  if (method === "notifications/cancelled") require("node:fs").appendFileSync(${JSON.stringify(dir)} + "/notifications.log", line + "\\n");
  // tools/call for "hang" is never answered.
});
`,
    );
    const client = localClient(spec({ args: [hanging] }));
    started.push(client);
    await client.start();
    const controller = new AbortController();
    const outcome = client.call("hang", {}, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    expect((await outcome).isError).toBe(true);
    // The server saw the cancellation with the call's own request id.
    const told = () => (existsSync(notes) ? readFileSync(notes, "utf8") : "");
    for (let waited = 0; waited < 30 && !told().includes("cancelled"); waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(told()).toContain("notifications/cancelled");
  });

  it("says why a server that cannot start did not, and offers none of its tools", async () => {
    const missing = localClient(spec({ command: join(dir, "no-such-program") }));
    await expect(missing.start()).rejects.toThrow();
    const crashing = localClient(
      spec({ args: ["-e", "console.error('bad config'); process.exit(3)"] }),
    );
    await expect(crashing.start()).rejects.toThrow(/exited with code 3: bad config/);
    const tools = withMcp(inner, {
      clients: () => [missing, crashing],
      approve: async () => true,
      record: () => {},
    });
    expect((await tools.list()).map((tool) => tool.name)).toEqual(["file_read"]);
    const gone = await tools.invoke(
      { id: "1", name: "mcp__My_Server__echo", arguments: {} },
      signal,
    );
    expect(gone.isError).toBe(true);
  });

  it("names tools safely and splits command lines with quotes", () => {
    expect(mcpToolName("我的 server!", "get.item")).toBe("mcp_____server___get_item");
    expect(mcpToolName("s", "x".repeat(100)).length).toBe(64);
    expect(splitCommandLine('npx -y "@scope/server name" --root "C:\\\\My Files"')).toEqual([
      "npx",
      "-y",
      "@scope/server name",
      "--root",
      "C:\\\\My Files",
    ]);
  });

  it("quotes program paths with spaces for the shell the core will use", () => {
    const spec = {
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\work dir\\server.cjs", "it's"],
    };
    expect(mcpCommandLine(spec, "win32")).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\work dir\\server.cjs" "it\'s"',
    );
    expect(mcpCommandLine(spec, "linux")).toBe(
      "'C:\\Program Files\\nodejs\\node.exe' 'C:\\work dir\\server.cjs' 'it'\"'\"'s'",
    );
  });

  it("reaches a server over HTTP, keeps its session, and sends settings as headers", async () => {
    const seen: { method: string; headers: IncomingHttpHeaders }[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        if (request.method === "DELETE") {
          seen.push({ method: "DELETE", headers: request.headers });
          response.end();
          return;
        }
        const message = JSON.parse(body) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        seen.push({ method: message.method, headers: request.headers });
        if (message.id === undefined) {
          response.writeHead(202).end();
          return;
        }
        const result =
          message.method === "initialize"
            ? { protocolVersion: "2024-11-05", capabilities: { tools: {} } }
            : message.method === "tools/list"
              ? { tools: [{ name: "echo", description: "Says it back." }] }
              : { content: [{ type: "text", text: `echo over http (${message.params?.name})` }] };
        const reply = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
        if (message.method === "tools/call") {
          // Answered as a stream of events, as Streamable HTTP servers may.
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(`: keep-alive\n\nevent: message\ndata: ${reply}\n\n`);
          return;
        }
        response.writeHead(200, {
          "content-type": "application/json",
          ...(message.method === "initialize" ? { "mcp-session-id": "abc" } : {}),
        });
        response.end(reply);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const client = new McpClient(
      spec({
        command: `http://127.0.0.1:${port}/mcp`,
        args: [],
        env: { Authorization: "Bearer t" },
      }),
    );
    try {
      await client.start();
      expect(client.running).toBe(true);
      expect(client.tools.map((tool) => tool.name)).toEqual(["echo"]);
      const outcome = await client.call("echo", { text: "hi" }, signal);
      expect(outcome).toEqual({ content: "echo over http (echo)", isError: false });
      expect(seen.map((item) => item.method)).toEqual([
        "initialize",
        "notifications/initialized",
        "tools/list",
        "tools/call",
      ]);
      expect(seen[0]?.headers.authorization).toBe("Bearer t");
      expect(seen[0]?.headers["mcp-session-id"]).toBeUndefined();
      expect(seen[3]?.headers["mcp-session-id"]).toBe("abc");
      client.stop();
      expect(client.running).toBe(false);
    } finally {
      // The close notification is deliberately fire-and-forget in the client;
      // give loopback a moment instead of depending on one fixed scheduling slice.
      for (let attempt = 0; attempt < 40 && seen.at(-1)?.method !== "DELETE"; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      server.close();
    }
    expect(seen.at(-1)?.method).toBe("DELETE");
  });

  it("asks the spec's header provider before every remote call (ADR 0082)", async () => {
    const seen: string[] = [];
    const server = createServer((request, response) => {
      seen.push(String(request.headers.authorization));
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const message = JSON.parse(body) as { id?: number; method: string };
        if (message.id === undefined) {
          response.writeHead(202).end();
          return;
        }
        const result =
          message.method === "initialize"
            ? { protocolVersion: "2024-11-05", capabilities: { tools: {} } }
            : message.method === "tools/list"
              ? { tools: [] }
              : { content: [{ type: "text", text: "ok" }] };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    let issued = 0;
    const client = new McpClient(
      spec({
        command: `http://127.0.0.1:${port}/mcp`,
        args: [],
        env: {},
        headers: async () => {
          issued += 1;
          return { Authorization: `Bearer token-${issued}` };
        },
      }),
    );
    try {
      await client.start();
      await client.call("echo", {}, signal);
      // Each request asked for fresh headers: no two calls carried the same credential.
      expect(issued).toBeGreaterThanOrEqual(3);
      expect(seen.every((header, index) => header === `Bearer token-${index + 1}`)).toBe(true);
      client.stop();
    } finally {
      server.close();
    }
  });

  it("tells HTTP addresses from programs and refuses plain http to other machines", async () => {
    expect(mcpAddress({ command: "https://mcp.example.com/mcp", args: [] })?.host).toBe(
      "mcp.example.com",
    );
    expect(mcpAddress({ command: "https://mcp.example.com/mcp", args: ["x"] })).toBeUndefined();
    expect(mcpAddress({ command: "npx", args: [] })).toBeUndefined();
    expect(mcpAddressProblem(new URL("http://localhost:3000/mcp"))).toBeUndefined();
    expect(mcpAddressProblem(new URL("http://10.0.0.2/mcp"))).toContain("https");
    const client = new McpClient(spec({ command: "http://10.0.0.2/mcp", args: [] }));
    await expect(client.start()).rejects.toThrow("https");
    expect(client.running).toBe(false);
  });

  it("reads JSON and server-sent event answers", () => {
    expect(messagesOf('{"id":1}', "application/json")).toEqual([{ id: 1 }]);
    expect(messagesOf('[{"id":1},{"id":2}]', "application/json")).toHaveLength(2);
    expect(messagesOf("", "application/json")).toEqual([]);
    expect(
      messagesOf(
        'data: {"id":3}\r\n\r\n: ping\n\ndata: nope\n\n',
        "text/event-stream; charset=utf-8",
      ),
    ).toEqual([{ id: 3 }]);
  });
});

describe("mcpEnvironment", () => {
  it("passes what programs need to start, not the host's keys and tokens", () => {
    const env = mcpEnvironment(
      {
        PATH: "/usr/bin",
        Path: "C:\\Windows",
        HOME: "/home/me",
        https_proxy: "http://proxy:3128",
        LC_ALL: "zh_CN.UTF-8",
        "ProgramFiles(x86)": "C:\\Program Files (x86)",
        OPENAI_API_KEY: "sk-secret",
        KAELVIK_GATEWAY_TOKEN: "t",
        GITHUB_TOKEN: "ghp",
        AWS_SECRET_ACCESS_KEY: "aws",
      },
      { GITHUB_TOKEN: "the server's own" },
    );
    expect(env).toEqual({
      PATH: "/usr/bin",
      Path: "C:\\Windows",
      HOME: "/home/me",
      https_proxy: "http://proxy:3128",
      LC_ALL: "zh_CN.UTF-8",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      GITHUB_TOKEN: "the server's own",
    });
  });
});

describe("connectorHeaders (ADR 0082)", () => {
  it("mints lazily, reuses the credential until it is nearly spent, then re-mints", async () => {
    const minted: string[] = [];
    let ttl = 30_000;
    const headers = connectorHeaders("erp", async (server) => {
      minted.push(server);
      return { token: `token-${minted.length}`, expiresAt: Date.now() + ttl };
    });

    // The first mint is already inside the leeway, so the next call mints again;
    // that longer-lived token is then held.
    expect(await headers()).toEqual({ authorization: "Bearer token-1" });
    ttl = 900_000;
    expect(await headers()).toEqual({ authorization: "Bearer token-2" });
    expect(await headers()).toEqual({ authorization: "Bearer token-2" });
    expect(minted).toEqual(["erp", "erp"]);
  });

  it("shares one mint between concurrent requests and does not cache a failure", async () => {
    let calls = 0;
    let fail = true;
    const headers = connectorHeaders("erp", async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (fail) throw new Error("offline");
      return { token: `token-${calls}`, expiresAt: Date.now() + 900_000 };
    });

    await expect(headers()).rejects.toThrow("offline");
    // A failed mint is not held: the next request tries again.
    fail = false;
    const [first, second] = await Promise.all([headers(), headers()]);
    expect(first).toEqual(second);
    expect(first).toEqual({ authorization: "Bearer token-2" });
    expect(calls).toBe(2);
  });
});
