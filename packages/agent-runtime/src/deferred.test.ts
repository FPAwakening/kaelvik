import type { AssistantMessage, Message, ToolGateway } from "@kaelvik/engine";
import { describe, expect, it } from "vitest";
import { replayedTools, withDeferredTools } from "./deferred.js";

const signal = new AbortController().signal;
const tool = (name: string, description = "") => ({ name, description, parameters: {} });
const toolResult = (toolName: string, content: string): Message => ({
  role: "tool",
  toolCallId: "t1",
  toolName,
  content,
  isError: false,
});
const assistant = (...names: string[]): AssistantMessage => ({
  role: "assistant",
  content: names.map((name, index) => ({
    type: "tool_call" as const,
    id: `c${index}`,
    name,
    arguments: {},
  })),
  stopReason: "tool_calls",
  usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
});

const shown = async (tools: ToolGateway) =>
  (await tools.list()).filter((one) => one.deferred !== true).map((one) => one.name);

function gateway(names: readonly string[]): ToolGateway & { ran: string[] } {
  const ran: string[] = [];
  return {
    ran,
    list: async () => names.map((name) => tool(name, `description of ${name}`)),
    invoke: async (call) => {
      ran.push(call.name);
      return { content: `ran ${call.name}`, isError: false };
    },
  };
}

describe("deferred tools", () => {
  it("keeps everyday tools visible and hides the rest behind tool_search", async () => {
    const inner = gateway(["file_read", "shell_run", "browser_open", "go_to_definition"]);
    const tools = withDeferredTools(inner);
    expect(await shown(tools)).toEqual(["file_read", "shell_run", "tool_search"]);
    expect((await tools.list()).find((one) => one.name === "browser_open")?.deferred).toBe(true);
  });

  it("activates tools found by a query and passes them through once active", async () => {
    const inner = gateway(["file_read", "web_fetch"]);
    const tools = withDeferredTools(inner);
    const outcome = await tools.invoke(
      { id: "1", name: "tool_search", arguments: { query: "web_fetch" } },
      signal,
    );
    expect(outcome.isError).toBe(false);
    expect(outcome.content).toContain("Activated: web_fetch");
    expect(await shown(tools)).toContain("web_fetch");
    expect(
      (await tools.invoke({ id: "2", name: "web_fetch", arguments: {} }, signal)).content,
    ).toBe("ran web_fetch");
  });

  it("passes exact use of a deferred tool through and activates it for later turns", async () => {
    const inner = gateway(["web_fetch"]);
    const tools = withDeferredTools(inner);
    const outcome = await tools.invoke({ id: "1", name: "web_fetch", arguments: {} }, signal);
    expect(outcome.content).toBe("ran web_fetch");
    expect(inner.ran).toEqual(["web_fetch"]);
    expect(await shown(tools)).toContain("web_fetch");
  });

  it("refuses a name the catalog does not contain", async () => {
    const tools = withDeferredTools(gateway(["web_fetch"]));
    const outcome = await tools.invoke({ id: "1", name: "not_real", arguments: {} }, signal);
    expect(outcome.isError).toBe(true);
    expect(outcome.content).toContain('Unknown tool "not_real"');
  });

  it("can keep activation in state shared by wrappers rebuilt for later runs", async () => {
    const active: string[] = [];
    const first = withDeferredTools(gateway(["web_fetch"]), { active });
    await first.invoke(
      { id: "1", name: "tool_search", arguments: { names: ["web_fetch"] } },
      signal,
    );
    const second = withDeferredTools(gateway(["web_fetch"]), { active });
    expect(await shown(second)).toContain("web_fetch");
  });

  it("activates the browser, language-server, job and delegate families together", async () => {
    const inner = gateway([
      "browser_open",
      "browser_click",
      "go_to_definition",
      "hover",
      "shell_output",
      "shell_stop",
      "delegate",
      "subagent_merge",
    ]);
    const tools = withDeferredTools(inner);
    await tools.invoke(
      { id: "1", name: "tool_search", arguments: { names: ["browser_open"] } },
      signal,
    );
    let names = await shown(tools);
    expect(names).toContain("browser_click");
    await tools.invoke(
      { id: "2", name: "tool_search", arguments: { names: ["shell_output"] } },
      signal,
    );
    names = await shown(tools);
    expect(names).toContain("shell_stop");
  });

  it("drops the oldest activations when the budget is full", async () => {
    const inner = gateway(["alpha", "beta", "gamma"]);
    const tools = withDeferredTools(inner, { maxActive: 2 });
    await tools.invoke(
      { id: "1", name: "tool_search", arguments: { names: ["alpha", "beta"] } },
      signal,
    );
    const outcome = await tools.invoke(
      { id: "2", name: "tool_search", arguments: { names: ["gamma"] } },
      signal,
    );
    expect(outcome.content).toContain("No longer shown");
    const names = await shown(tools);
    expect(names).not.toContain("alpha");
    expect(names).toContain("beta");
    expect(names).toContain("gamma");
  });

  it("passes through names the underlying gateway does not defer", async () => {
    const inner = gateway(["file_read"]);
    const tools = withDeferredTools(inner);
    expect(
      (await tools.invoke({ id: "1", name: "file_read", arguments: {} }, signal)).content,
    ).toBe("ran file_read");
  });

  it("rebuilds activations from a stored transcript so reopened conversations keep their tools", async () => {
    // The model asked for browser control earlier; the result line still says what
    // was activated, and a later direct call kept its family awake.
    const history: Message[] = [
      toolResult(
        "tool_search",
        "Activated: browser_open, browser_screenshot. These tools are available from your next reply.\nActivation does not approve anything; policy and confirmations still apply.",
      ),
      assistant("file_read"),
      assistant("browser_scroll"),
      toolResult("browser_scroll", "Now at 0, 0 of a 100 x 100 page."),
    ];
    const active = replayedTools(history);
    expect(active).toEqual(expect.arrayContaining(["browser_open", "browser_screenshot"]));
    // The direct browser_scroll call is the newest activation and brings its family along.
    expect(active).toContain("browser_scroll");
    // file_read is an everyday tool, never activated.
    expect(active).not.toContain("file_read");
    const tools = withDeferredTools(gateway(["browser_open", "browser_screenshot"]), { active });
    expect(await shown(tools)).toEqual(
      expect.arrayContaining(["browser_open", "browser_screenshot"]),
    );
  });

  it("replays the activation budget and skips tool_search calls that activated nothing", () => {
    const history: Message[] = [
      toolResult(
        "tool_search",
        "Activated: alpha, beta. These tools are available from your next reply.",
      ),
      toolResult("tool_search", 'No deferred tool matched "nope". Deferred tools include: gamma.'),
      toolResult(
        "tool_search",
        "Activated: gamma. These tools are available from your next reply.",
      ),
    ];
    expect(replayedTools(history, { maxActive: 2 })).toEqual(["beta", "gamma"]);
  });
});
