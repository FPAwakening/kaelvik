import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { McpClient, type McpStdio, mcpEnvironment } from "./mcp.js";

/**
 * A server that answers one tool with a picture and an embedded resource, and
 * — when "shuffle" is called — announces that its tools changed before
 * answering, after which its list holds only "renamed".
 */
const SERVER = `
const lines = require("node:readline").createInterface({ input: process.stdin });
const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
const note = (method, params) => console.log(JSON.stringify({ jsonrpc: "2.0", method, params }));
let shuffled = false;
let listCount = 0;
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") reply(id, { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "fake", version: "1" } });
  if (method === "tools/list") {
    listCount += 1;
    reply(id, { tools: shuffled
    ? [{ name: "renamed", description: "After the shuffle.", inputSchema: { type: "object" } }]
    : [
      { name: "picture", description: "Draws.", inputSchema: { type: "object" } },
      { name: "shuffle", description: "Changes the tools.", inputSchema: { type: "object" } },
      { name: "oddimage", description: "Draws in a type no model accepts.", inputSchema: { type: "object" } },
      { name: "spam", description: "Announces changes in a burst.", inputSchema: { type: "object" } },
      { name: "listcount", description: "Says how often the list was read.", inputSchema: { type: "object" } },
      { name: "wide", description: "Huge schema.", inputSchema: { type: "object", properties: { padding: { type: "string", description: "x".repeat(20000) } } } },
    ] });
  }
  if (method === "tools/call") {
    if (params.name === "shuffle") {
      shuffled = true;
      note("notifications/tools/list_changed", {});
      reply(id, { content: [{ type: "text", text: "shuffled" }] });
    } else if (params.name === "spam") {
      for (let n = 0; n < 5; n += 1) note("notifications/tools/list_changed", {});
      reply(id, { content: [{ type: "text", text: "spammed" }] });
    } else if (params.name === "listcount") {
      reply(id, { content: [{ type: "text", text: "listcount=" + listCount }] });
    } else if (params.name === "oddimage") reply(id, { content: [
      { type: "text", text: "odd one" },
      { type: "image", data: "aGVsbG8taW1hZ2U=", mimeType: "image/tiff" },
    ] });
    else if (params.name === "picture") reply(id, { content: [
      { type: "text", text: "here it is" },
      { type: "image", data: "aGVsbG8taW1hZ2U=", mimeType: "image/png" },
      { type: "resource", resource: { text: "embedded resource text", uri: "fake://x", mimeType: "text/plain" } },
      { type: "audio", data: "xx", mimeType: "audio/wav" },
    ] });
    else reply(id, { content: [{ type: "text", text: "plain" }] });
  }
});
`;

const dir = mkdtempSync(join(tmpdir(), "kaelvik-mcp-caps-"));
const script = join(dir, "server.cjs");
writeFileSync(script, SERVER);

/** Test-only stdio transport: exercises the client without a core. */
class LocalStdio implements McpStdio {
  #child: ChildProcessWithoutNullStreams | undefined;
  #line: ((line: string) => void) | undefined;
  #exit: ((detail: string) => void) | undefined;
  #buffer = "";
  async start(): Promise<void> {
    const child = spawn(process.execPath, [script], {
      env: mcpEnvironment(process.env, {}),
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
    child.stderr.on("data", () => undefined);
    child.on("error", (error) => this.#exit?.(`could not start: ${error.message}`));
    child.on("exit", (code) => this.#exit?.(`exited with code ${code}`));
  }
  send(line: string): void {
    this.#child?.stdin.write(`${line}\n`);
  }
  close(): void {
    this.#child?.kill();
  }
  onLine(listener: (line: string) => void): void {
    this.#line = listener;
  }
  onExit(listener: (detail: string) => void): void {
    this.#exit = listener;
  }
}

const started: McpClient[] = [];
afterAll(() => {
  for (const client of started) client.stop();
});

async function client(): Promise<McpClient> {
  const spec = {
    id: `caps-${started.length}`,
    name: "Caps",
    command: process.execPath,
    args: [script],
    env: {},
  };
  const instance = new McpClient(spec as never, new LocalStdio());
  started.push(instance);
  await instance.start();
  return instance;
}

describe("mcp capabilities", () => {
  it("passes a tool's picture through as a real image and an embedded resource's text as text", async () => {
    const instance = await client();
    const outcome = await instance.call("picture", {}, new AbortController().signal);
    expect(outcome.content).toContain("here it is");
    expect(outcome.content).toContain("embedded resource text");
    // Audio has no place in the model's input: noted, not attached.
    expect(outcome.content).toContain("[audio content not shown]");
    expect(outcome.images).toEqual([{ mediaType: "image/png", data: "aGVsbG8taW1hZ2U=" }]);
  });

  it("reads the tools again when the server says they changed", async () => {
    const instance = await client();
    expect(instance.tools.map((tool) => tool.name)).toEqual([
      "picture",
      "shuffle",
      "oddimage",
      "spam",
      "listcount",
      "wide",
    ]);
    await instance.call("shuffle", {}, new AbortController().signal);
    // The re-list is a notification-triggered round trip; give it a moment.
    for (let waited = 0; waited < 3000; waited += 100) {
      if (instance.tools.some((tool) => tool.name === "renamed")) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    expect(instance.tools.map((tool) => tool.name)).toEqual(["renamed"]);
  });

  it("drops a picture whose type no model accepts, and the text says so", async () => {
    const instance = await client();
    const outcome = await instance.call("oddimage", {}, new AbortController().signal);
    expect(outcome.images ?? []).toEqual([]);
    expect(outcome.content).toContain("1 image not shown");
  });

  it("replaces a tool schema too large to carry in every request", async () => {
    const instance = await client();
    const wide = instance.tools.find((tool) => tool.name === "wide");
    expect(JSON.stringify(wide?.parameters).length).toBeLessThan(100);
    const picture = instance.tools.find((tool) => tool.name === "picture");
    expect(picture?.parameters).toEqual({ type: "object" });
  });

  it("collapses a burst of change notifications into one re-read", async () => {
    const instance = await client();
    await instance.call("spam", {}, new AbortController().signal);
    // The one re-read the debounce allows is asynchronous; give it a moment.
    for (let waited = 0; waited < 2000; waited += 100) {
      const probe = await instance.call("listcount", {}, new AbortController().signal);
      if (probe.content.includes("listcount=2")) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    const outcome = await instance.call("listcount", {}, new AbortController().signal);
    // One read at the start, one for the whole burst — never one per note.
    expect(outcome.content).toContain("listcount=2");
  });
});
