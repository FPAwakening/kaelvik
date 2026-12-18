import type {
  ModelClient,
  ModelEvent,
  ModelRequest,
  ToolDefinition,
  ToolGateway,
} from "@kaelvik/engine";
import { describe, expect, it } from "vitest";
import { withSubagent } from "./subagent.js";

const usage = { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 };
const names = ["file_read", "file_list", "file_search", "file_find", "file_write", "shell_run"];

interface FakeLimits {
  list(): Promise<readonly ToolDefinition[]>;
  hostTools(names: readonly string[], record?: boolean): Promise<string[]>;
  untrusted?(source: string): Promise<void>;
}
function setup(turns: ModelEvent[][], limits?: FakeLimits) {
  const invoked: string[] = [];
  const inner: ToolGateway = {
    list: async () => names.map((name) => ({ name, description: "", parameters: {} })),
    invoke: async (call) => {
      invoked.push(call.name);
      return { content: `result of ${call.name}`, isError: false };
    },
  };
  const requests: ModelRequest[] = [];
  const client: ModelClient = {
    async *stream(request) {
      requests.push(request);
      yield* turns[requests.length - 1] ?? [];
    },
  };
  const tools = withSubagent(inner, {
    model: () => ({ client, name: "fast-model" }),
    platform: "Linux",
    maxInputTokens: 100_000,
    ...(limits === undefined ? {} : { limits }),
  });
  const explore = (task: unknown) =>
    tools.invoke(
      { id: "1", name: "explore", arguments: { task } as never },
      new AbortController().signal,
    );
  return { tools, explore, invoked, requests };
}

const call = (name: string): ModelEvent => ({
  type: "tool_call",
  call: { id: name, name, arguments: {} },
});
const finish = (stopReason: "end" | "tool_calls"): ModelEvent => ({
  type: "finish",
  stopReason,
  usage,
});

describe("explore", () => {
  it("passes its own calls through the conversation's limits and marks outside content there", async () => {
    const untrusted: string[] = [];
    const checked: string[][] = [];
    const limits: FakeLimits = {
      list: async () => [
        { name: "file_read", description: "", parameters: {} },
        { name: "file_search", description: "", parameters: {} },
      ],
      hostTools: async (names) => {
        checked.push([...names]);
        return [...names];
      },
      untrusted: async (source) => {
        untrusted.push(source);
      },
    };
    const innerTools = ["file_read", "kb_search"];
    const turns: ModelEvent[][] = [
      [call("kb_search"), finish("tool_calls")],
      [{ type: "text_delta", text: "found it" }, finish("end")],
    ];
    // Rebuild the fixture with kb_search among the inner tools.
    const invoked: string[] = [];
    const inner: ToolGateway = {
      list: async () => innerTools.map((name) => ({ name, description: "", parameters: {} })),
      invoke: async (call) => {
        invoked.push(call.name);
        return { content: `result of ${call.name}`, isError: false };
      },
    };
    const client: ModelClient = {
      async *stream() {
        yield* turns.shift() ?? [];
      },
    };
    const { withSubagent } = await import("./subagent.js");
    const tools = withSubagent(inner, {
      model: () => ({ client, name: "fast-model" }),
      platform: "Linux",
      maxInputTokens: 100_000,
      limits,
    });
    const outcome = await tools.invoke(
      { id: "1", name: "explore", arguments: { task: "look" } as never },
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({ isError: false });
    expect(invoked).toEqual(["kb_search"]);
    // The host tool was permission-checked against the conversation's core, and reading it marked the window there.
    expect(checked.length).toBeGreaterThan(0);
    expect(untrusted).toEqual(["kb_search"]);
  });

  it("is offered beside the other tools, which keep working", async () => {
    const { tools, invoked } = setup([]);
    expect((await tools.list()).map((tool) => tool.name)).toEqual([...names, "explore"]);
    await tools.invoke({ id: "1", name: "shell_run", arguments: {} }, new AbortController().signal);
    expect(invoked).toEqual(["shell_run"]);
  });

  it("runs a separate conversation with only the reading tools and returns its answer", async () => {
    const { explore, invoked, requests } = setup([
      [call("file_search"), finish("tool_calls")],
      [{ type: "text_delta", text: "It is in src/a.ts:12." }, finish("end")],
    ]);
    const outcome = await explore("Find where totals are computed.");
    expect(outcome).toMatchObject({ content: "It is in src/a.ts:12.", isError: false });
    expect(outcome.details).toMatchObject({ subagent: { model: "fast-model", steps: 1 } });
    expect(invoked).toEqual(["file_search"]);
    // It starts from the task alone, is told what it is, and is not offered anything that changes things.
    expect(requests[0]?.messages).toEqual([
      { role: "user", content: "Find where totals are computed." },
    ]);
    expect(requests[0]?.system).toContain("You are a subagent");
    expect(requests[0]?.tools.map((tool) => tool.name)).toEqual([
      "file_read",
      "file_list",
      "file_search",
      "file_find",
    ]);
  });

  it("cannot change anything even if its model asks to, and cannot start another subagent", async () => {
    const { explore, invoked } = setup([
      [call("file_write"), call("explore"), finish("tool_calls")],
      [{ type: "text_delta", text: "done" }, finish("end")],
    ]);
    await explore("try to write");
    expect(invoked).toEqual([]);
  });

  it("reports a subagent that produced nothing as a failure, and refuses an empty task", async () => {
    const { explore } = setup([[finish("end")]]);
    expect((await explore("anything")).isError).toBe(true);
    expect(await explore("  ")).toMatchObject({ isError: true, content: "explore needs a task." });
  });
});

describe("subagent", () => {
  const spec = {
    name: "reviewer",
    description: "reviews changes",
    tools: ["file_read", "shell_run"],
    body: "You review code.",
    source: "project",
  };

  it("is offered with the specialists listed, beside explore", async () => {
    const { tools } = setup([]);
    const named = (name: string) =>
      tools.invoke(
        { id: "1", name: "subagent", arguments: { agent: name, task: "do it" } as never },
        new AbortController().signal,
      );
    const withAgents = withSubagent(
      {
        list: async () => names.map((name) => ({ name, description: "", parameters: {} })),
        invoke: async () => ({ content: "", isError: false }),
      },
      {
        model: () => ({ client: { async *stream() {} }, name: "" }),
        platform: "",
        maxInputTokens: 1,
      },
      [spec],
    );
    expect((await withAgents.list()).map((tool) => tool.name)).toEqual([
      ...names,
      "explore",
      "subagent",
    ]);
    const bad = await withAgents.invoke(
      { id: "1", name: "subagent", arguments: { agent: "nobody", task: "x" } as never },
      new AbortController().signal,
    );
    expect(bad.isError).toBe(true);
    void named;
    void tools;
  });

  it("gives the specialist only the tools its front matter names", async () => {
    const invoked: string[] = [];
    const inner: ToolGateway = {
      list: async () => names.map((name) => ({ name, description: "", parameters: {} })),
      invoke: async (call) => {
        invoked.push(call.name);
        return { content: `result of ${call.name}`, isError: false };
      },
    };
    const turns = [
      [call("file_write"), finish("tool_calls")],
      [{ type: "text_delta", text: "done" } as ModelEvent, finish("end")],
    ];
    const requests: ModelRequest[] = [];
    const client: ModelClient = {
      async *stream(request) {
        requests.push(request);
        yield* turns[requests.length - 1] ?? [];
      },
    };
    const tools = withSubagent(
      inner,
      { model: () => ({ client, name: "m" }), platform: "", maxInputTokens: 100_000 },
      [spec],
    );
    // Its system prompt is the file's body, and its tool list is only what it may use.
    const outcome = await tools.invoke(
      { id: "1", name: "subagent", arguments: { agent: "reviewer", task: "check it" } as never },
      new AbortController().signal,
    );
    const offered = requests[0]?.tools?.map((tool) => tool.name) ?? [];
    expect(offered).toEqual(["file_read", "shell_run"]);
    expect(invoked).toEqual([]);
    expect(outcome.content).toBe("done");
    expect((requests[0]?.messages ?? []).length).toBeGreaterThan(0);
  });

  it("marks writable specialists and never runs one directly on the workspace", async () => {
    const invoked: string[] = [];
    const writer = { ...spec, name: "fixer", writable: true };
    const tools = withSubagent(
      {
        list: async () => names.map((name) => ({ name, description: "", parameters: {} })),
        invoke: async (call) => {
          invoked.push(call.name);
          return { content: "", isError: false };
        },
      },
      {
        model: () => ({ client: { async *stream() {} }, name: "" }),
        platform: "",
        maxInputTokens: 1,
      },
      [spec, writer],
    );
    const tool = (await tools.list()).find((item) => item.name === "subagent");
    expect(tool?.description).toContain("- fixer (writable: works in its own git worktree");
    expect(tool?.description).toContain("- reviewer: reviews changes");
    // Without writable subagents in front of it, a writable specialist is refused, not run here.
    const outcome = await tools.invoke(
      { id: "1", name: "subagent", arguments: { agent: "fixer", task: "fix" } as never },
      new AbortController().signal,
    );
    expect(outcome.isError).toBe(true);
    expect(outcome.content).toContain("writable subagents are switched off");
    expect(invoked).toEqual([]);
  });
});
