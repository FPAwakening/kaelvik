import type { ToolGateway } from "@kaelvik/engine";
import { describe, expect, it } from "vitest";
import { limited } from "./limits.js";

const tool = (name: string) => ({ name, description: "", parameters: {} });
const signal = new AbortController().signal;

function setup(permitted: string[]) {
  const ran: string[] = [];
  const asked: { names: readonly string[]; record: boolean }[] = [];
  const tainted: string[] = [];
  const all: ToolGateway = {
    list: async () =>
      ["file_read", "shell_run", "web_fetch", "web_search", "mcp__x__y", "todo_write"].map(tool),
    invoke: async (call) => {
      ran.push(call.name);
      return { content: "ran", isError: false };
    },
  };
  const tools = limited(all, {
    list: async () => ["file_read", "shell_run"].map(tool),
    hostTools: async (names, record = false) => {
      asked.push({ names, record });
      return names.filter((name) => permitted.includes(name));
    },
    untrusted: async (source) => {
      tainted.push(source);
    },
  });
  const invoke = (name: string) => tools.invoke({ id: "1", name, arguments: {} }, signal);
  return { tools, invoke, ran, asked, tainted };
}

describe("limited", () => {
  it("offers the core's tools as they are and only the host tools the core permits", async () => {
    const { tools, asked } = setup(["todo_write"]);
    expect((await tools.list()).map((item) => item.name)).toEqual([
      "file_read",
      "shell_run",
      "todo_write",
    ]);
    // The core is asked about the host's tools only; its own it limits itself.
    expect(asked).toEqual([
      { names: ["web_fetch", "web_search", "mcp__x__y", "todo_write"], record: false },
    ]);
  });

  it("marks outside content from web search and fetch alike, never from the core's own tools", async () => {
    const { invoke, tainted } = setup(["web_fetch", "web_search", "todo_write"]);
    await invoke("web_search");
    await invoke("web_fetch");
    await invoke("shell_run");
    await invoke("todo_write");
    expect(tainted).toEqual(["web_search", "web_fetch"]);
  });

  it("refuses a host tool the core does not permit, without running it, and has the refusal recorded", async () => {
    const { invoke, ran, asked } = setup(["todo_write"]);
    const refused = await invoke("web_fetch");
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("Denied by policy");
    expect(ran).toEqual([]);
    expect(asked).toEqual([{ names: ["web_fetch"], record: true }]);
    expect((await invoke("mcp__x__y")).isError).toBe(true);
  });

  it("runs permitted host tools and passes the core's own straight through", async () => {
    const { invoke, ran } = setup(["todo_write", "web_fetch"]);
    expect((await invoke("web_fetch")).content).toBe("ran");
    expect((await invoke("shell_run")).content).toBe("ran");
    expect(ran).toEqual(["web_fetch", "shell_run"]);
  });
});
