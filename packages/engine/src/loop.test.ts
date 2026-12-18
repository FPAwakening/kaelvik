import { describe, expect, it } from "vitest";
import { ModelError } from "./errors.js";
import { CONTINUE_PROMPT, type RunOptions, runAgent, Steering } from "./loop.js";
import {
  RecordingGateway,
  ScriptedModel,
  type ScriptedTurn,
  text,
  toolCalls,
  USAGE,
} from "./testing/fakes.js";
import type { AgentEvent, Message, ToolCall, UserMessage } from "./types.js";

const READ: ToolCall = { id: "c1", name: "file.read", arguments: { path: "a.txt" } };
const WRITE: ToolCall = { id: "c2", name: "file.write", arguments: { path: "b.txt" } };
const USER: Message = { role: "user", content: "hi" };

async function run(options: Omit<RunOptions, "system" | "messages">) {
  const events: AgentEvent[] = [];
  const retry = { sleep: async () => {}, random: () => 0 };
  for await (const event of runAgent({ system: "sys", messages: [USER], retry, ...options })) {
    events.push(event);
  }
  const last = events.at(-1);
  if (last?.type !== "run_end") {
    throw new Error("run did not finish with run_end");
  }
  return { events, end: last, types: events.map((event) => event.type) };
}

function toolResults(messages: readonly Message[]) {
  return messages.filter((message) => message.role === "tool");
}

describe("runAgent", () => {
  it("completes when the model answers without tools", async () => {
    const model = new ScriptedModel([text("hello")]);
    const { end, types } = await run({ model, tools: new RecordingGateway([]) });

    expect(types).toEqual(["turn_start", "text_delta", "assistant_message", "run_end"]);
    expect(end.reason).toBe("completed");
    expect(end.usage).toEqual(USAGE);
    expect(end.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "hello" }],
    });
    expect(model.requests[0]).toMatchObject({ system: "sys", messages: [USER] });
  });

  it("stores the finished protocol content, including reasoning, in order", async () => {
    const thinking = {
      type: "thinking" as const,
      text: "first think",
      source: "openai-compatible" as const,
      wire: { reasoning_content: "first think" },
    };
    const model = {
      stream: async function* () {
        yield { type: "thinking_delta" as const, text: "first think" };
        yield { type: "text_delta" as const, text: "answer" };
        yield {
          type: "finish" as const,
          stopReason: "end" as const,
          usage: USAGE,
          content: [thinking, { type: "text" as const, text: "answer" }],
        };
      },
    };
    const { end } = await run({ model, tools: new RecordingGateway([]) });
    expect(end.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [thinking, { type: "text", text: "answer" }],
    });
  });

  it("executes tool calls through the gateway and feeds results back", async () => {
    const model = new ScriptedModel([toolCalls(READ), text("done")]);
    const tools = new RecordingGateway(["file.read"], () => ({
      content: "contents",
      isError: false,
    }));
    const { end, types } = await run({ model, tools });

    expect(tools.invoked).toEqual([READ]);
    expect(types).toEqual([
      "turn_start",
      "assistant_message",
      "tool_start",
      "tool_end",
      "turn_end",
      "turn_start",
      "text_delta",
      "assistant_message",
      "run_end",
    ]);
    expect(model.requests[1]?.messages.at(-1)).toEqual({
      role: "tool",
      toolCallId: "c1",
      toolName: "file.read",
      content: "contents",
      isError: false,
    });
    expect(end.reason).toBe("completed");
    expect(end.usage.inputTokens).toBe(USAGE.inputTokens * 2);
  });

  it("keeps pictures a tool produced with its result", async () => {
    const model = new ScriptedModel([toolCalls(READ), text("seen")]);
    const image = { mediaType: "image/jpeg", data: "QUJD" };
    const tools = new RecordingGateway(["file.read"], () => ({
      content: "screenshot",
      images: [image],
      isError: false,
    }));
    const { end } = await run({ model, tools });

    expect(toolResults(end.messages)).toMatchObject([{ content: "screenshot", images: [image] }]);
    expect(model.requests[1]?.messages.at(-1)).toMatchObject({ images: [image] });
  });

  it("hides tools that need vision only from a model explicitly unable to see", async () => {
    const definition = {
      name: "browser_screenshot",
      description: "screenshot",
      parameters: { type: "object" },
      requiresVision: true,
    };
    const tools = {
      list: async () => [definition],
      invoke: async () => ({ content: "", isError: false }),
    };
    const blind = new ScriptedModel([text("ok")]);
    blind.vision = false;
    await run({ model: blind, tools });
    expect(blind.requests[0]?.tools).toEqual([]);

    const unknown = new ScriptedModel([text("ok")]);
    await run({ model: unknown, tools });
    expect(unknown.requests[0]?.tools).toEqual([definition]);
  });

  it("does not let a deferred-catalog call bypass the vision filter", async () => {
    const screenshot = {
      name: "browser_screenshot",
      description: "screenshot",
      parameters: { type: "object" },
      requiresVision: true,
    };
    const search = {
      name: "tool_search",
      description: "find tools",
      parameters: { type: "object" },
    };
    let invoked = false;
    const tools = {
      list: async () => [search, screenshot],
      invoke: async () => {
        invoked = true;
        return { content: "", isError: false };
      },
    };
    const blind = new ScriptedModel([
      toolCalls({ id: "shot", name: "browser_screenshot", arguments: {} }),
      text("ok"),
    ]);
    blind.vision = false;
    const { end } = await run({ model: blind, tools });
    expect(invoked).toBe(false);
    expect(toolResults(end.messages)[0]?.content).toContain("cannot read");
  });

  it("returns a gateway refusal to the model and keeps going", async () => {
    const model = new ScriptedModel([toolCalls(WRITE), text("understood")]);
    const tools = new RecordingGateway(["file.write"], () => ({
      content: "Denied by policy.",
      isError: true,
    }));
    const { end } = await run({ model, tools });

    expect(toolResults(end.messages)).toMatchObject([
      { content: "Denied by policy.", isError: true },
    ]);
    expect(end.reason).toBe("completed");
  });

  it("turns a gateway exception into an error result", async () => {
    const model = new ScriptedModel([toolCalls(READ), text("ok")]);
    const tools = new RecordingGateway(["file.read"], () => {
      throw new Error("disk failure");
    });
    const { end } = await run({ model, tools });

    expect(toolResults(end.messages)).toMatchObject([{ content: "disk failure", isError: true }]);
    expect(end.reason).toBe("completed");
  });

  it("does not invoke tools the gateway did not list", async () => {
    const model = new ScriptedModel([toolCalls(WRITE), text("ok")]);
    const tools = new RecordingGateway(["file.read"]);
    const { end } = await run({ model, tools });

    expect(tools.invoked).toEqual([]);
    expect(toolResults(end.messages)).toMatchObject([
      { content: 'Unknown tool "file.write".', isError: true },
    ]);
  });

  it("still rejects a genuinely unknown call when tool_search is present", async () => {
    const model = new ScriptedModel([toolCalls(WRITE), text("ok")]);
    const tools = new RecordingGateway(["file.read", "tool_search"]);
    const { end } = await run({ model, tools });

    expect(tools.invoked).toEqual([]);
    expect(toolResults(end.messages)).toMatchObject([
      { content: 'Unknown tool "file.write".', isError: true },
    ]);
  });

  it("invokes a deferred catalog entry without offering its schema", async () => {
    const model = new ScriptedModel([toolCalls(WRITE), text("ok")]);
    const hidden = {
      name: "file.write",
      description: "write",
      parameters: { type: "object" },
      deferred: true,
    };
    const search = { name: "tool_search", description: "find", parameters: { type: "object" } };
    const invoked: string[] = [];
    const tools = {
      list: async () => [search, hidden],
      invoke: async (call: ToolCall) => {
        invoked.push(call.name);
        return { content: "ok", isError: false };
      },
    };
    const { end } = await run({ model, tools });

    expect(model.requests[0]?.tools?.map((tool) => tool.name)).toEqual(["tool_search"]);
    expect(invoked).toEqual(["file.write"]);
    expect(toolResults(end.messages)).toMatchObject([{ content: "ok", isError: false }]);
  });

  it("does not invoke a call whose arguments were not valid JSON", async () => {
    const broken: ToolCall = { ...READ, arguments: {}, invalidArguments: "{oops" };
    const model = new ScriptedModel([toolCalls(broken), text("ok")]);
    const tools = new RecordingGateway(["file.read"]);
    const { end } = await run({ model, tools });

    expect(tools.invoked).toEqual([]);
    expect(toolResults(end.messages)).toMatchObject([{ isError: true }]);
  });

  it("stops at the turn limit", async () => {
    const model = new ScriptedModel([toolCalls(READ), toolCalls(READ), toolCalls(READ)]);
    const { end } = await run({ model, tools: new RecordingGateway(["file.read"]), maxTurns: 2 });

    expect(end.reason).toBe("max_turns");
    expect(model.requests).toHaveLength(2);
  });

  it("gives every pending call a result when aborted between tools", async () => {
    const controller = new AbortController();
    const model = new ScriptedModel([toolCalls(READ, WRITE)]);
    const tools = new RecordingGateway(["file.read", "file.write"], () => {
      controller.abort();
      return { content: "contents", isError: false };
    });
    const { end } = await run({ model, tools, signal: controller.signal });

    expect(end.reason).toBe("aborted");
    expect(tools.invoked).toEqual([READ]);
    expect(toolResults(end.messages)).toMatchObject([
      { toolCallId: "c1", isError: false },
      { toolCallId: "c2", content: "Cancelled before execution.", isError: true },
    ]);
  });

  it("does not call the model when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const model = new ScriptedModel([text("never")]);
    const { end, types } = await run({
      model,
      tools: new RecordingGateway([]),
      signal: controller.signal,
    });

    expect(types).toEqual(["run_end"]);
    expect(end.reason).toBe("aborted");
    expect(model.requests).toHaveLength(0);
  });

  it("reports a model failure as an error end", async () => {
    const model = new ScriptedModel([[{ type: "text_delta", text: "par" }, new Error("boom")]]);
    const { end } = await run({ model, tools: new RecordingGateway([]) });

    expect(end).toMatchObject({ reason: "error", error: "boom" });
    expect(end.messages).toEqual([USER]);
  });

  it("reports a stream without a finish event as an error", async () => {
    const model = new ScriptedModel([[{ type: "text_delta", text: "par" }]]);
    const { end } = await run({ model, tools: new RecordingGateway([]) });

    expect(end.reason).toBe("error");
  });

  it("drops tool calls from a response cut off by the output limit", async () => {
    const model = new ScriptedModel([
      [
        { type: "text_delta", text: "partial" },
        { type: "tool_call", call: READ },
        { type: "finish", stopReason: "length", usage: USAGE },
      ],
    ]);
    const tools = new RecordingGateway(["file.read"]);
    const { end } = await run({ model, tools, maxContinuations: 0 });

    expect(end.reason).toBe("length");
    expect(tools.invoked).toEqual([]);
    expect(end.messages.at(-1)).toMatchObject({ content: [{ type: "text", text: "partial" }] });
  });

  it("asks a cut-off reply to continue, and the run carries on to the end", async () => {
    const cut: ScriptedTurn = [
      { type: "text_delta", text: "first half" },
      { type: "tool_call", call: READ },
      { type: "finish", stopReason: "length", usage: USAGE },
    ];
    const model = new ScriptedModel([cut, toolCalls(READ), text("done")]);
    const tools = new RecordingGateway(["file.read"]);
    const { end } = await run({ model, tools });

    expect(end.reason).toBe("completed");
    // The truncated call was not run; the one asked for again was.
    expect(tools.invoked).toEqual([READ]);
    const second = model.requests[1]?.messages ?? [];
    expect(second.at(-2)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "first half" }],
    });
    expect(second.at(-1)).toEqual({ role: "user", content: CONTINUE_PROMPT, continuation: true });
  });

  it("ends with a resumable length stop once the continuations run out", async () => {
    const cut: ScriptedTurn = [
      { type: "text_delta", text: "more" },
      { type: "finish", stopReason: "length", usage: USAGE },
    ];
    const model = new ScriptedModel([cut, cut, cut]);
    const { end } = await run({ model, tools: new RecordingGateway([]), maxContinuations: 2 });

    expect(end.reason).toBe("length");
    expect(model.requests).toHaveLength(3);
    // The transcript ends on the model's reply, so it can be sent again as it is.
    expect(end.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "length" });
  });

  it("retries a retryable failure in the same turn and discards the partial text", async () => {
    const model = new ScriptedModel([
      [{ type: "text_delta", text: "par" }, new ModelError("dropped", { retryable: true })],
      text("whole"),
    ]);
    const { end, events } = await run({ model, tools: new RecordingGateway([]) });

    expect(events.find((event) => event.type === "retry")).toEqual({
      type: "retry",
      attempt: 1,
      delayMs: 1000,
      reason: "dropped",
    });
    expect(end.reason).toBe("completed");
    expect(end.messages.at(-1)).toMatchObject({ content: [{ type: "text", text: "whole" }] });
    expect(model.requests[1]?.messages).toEqual([USER]);
  });

  it("waits as long as the server asked, up to the cap", async () => {
    const waits: number[] = [];
    const model = new ScriptedModel([
      [new ModelError("slow down", { retryable: true, retryAfterMs: 7000 })],
      [new ModelError("slow down", { retryable: true, retryAfterMs: 90_000 })],
      text("ok"),
    ]);
    const sleep = async (ms: number) => {
      waits.push(ms);
    };
    const { end } = await run({
      model,
      tools: new RecordingGateway([]),
      retry: { sleep, random: () => 0 },
    });

    expect(waits).toEqual([7000, 30_000]);
    expect(end.reason).toBe("completed");
  });

  it("gives up after the retry budget with the last error", async () => {
    const failure = () => [new ModelError("unavailable", { retryable: true })];
    const model = new ScriptedModel([failure(), failure(), failure()]);
    const { end } = await run({
      model,
      tools: new RecordingGateway([]),
      retry: { maxRetries: 2, sleep: async () => {}, random: () => 0 },
    });

    expect(end).toMatchObject({ reason: "error", error: "unavailable" });
    expect(model.requests).toHaveLength(3);
  });

  it("moves to a backup model after the retry budget and reports the switch", async () => {
    const failure = () => [new ModelError("unavailable", { retryable: true })];
    const primary = new ScriptedModel([failure(), failure(), failure()]);
    const backup = new ScriptedModel([text("from backup")]);
    backup.name = "backup-model";
    const { end, events } = await run({
      model: primary,
      fallbacks: [backup],
      tools: new RecordingGateway([]),
      retry: { maxRetries: 2, sleep: async () => {}, random: () => 0 },
    });

    expect(events.find((event) => event.type === "model_fallback")).toEqual({
      type: "model_fallback",
      model: "backup-model",
    });
    expect(end.reason).toBe("completed");
    expect(end.messages.at(-1)).toMatchObject({
      content: [{ type: "text", text: "from backup" }],
    });
    expect(primary.requests).toHaveLength(3);
    expect(backup.requests).toHaveLength(1);
  });

  it("ends with the last error when every fallback fails too", async () => {
    const failure = () => [new ModelError("unavailable", { retryable: true })];
    const model = new ScriptedModel([failure(), failure()]);
    const backup = new ScriptedModel([failure()]);
    const { end } = await run({
      model,
      fallbacks: [backup],
      tools: new RecordingGateway([]),
      retry: { maxRetries: 0, sleep: async () => {}, random: () => 0 },
    });

    expect(end).toMatchObject({ reason: "error", error: "unavailable" });
    expect(model.requests).toHaveLength(1);
    expect(backup.requests).toHaveLength(1);
  });

  it("does not retry a failure that cannot succeed", async () => {
    const model = new ScriptedModel([[new ModelError("bad key", { status: 401 })], text("never")]);
    const { end } = await run({ model, tools: new RecordingGateway([]) });

    expect(end).toMatchObject({ reason: "error", error: "bad key" });
    expect(model.requests).toHaveLength(1);
  });

  it("stops waiting when aborted during a retry delay", async () => {
    const controller = new AbortController();
    const model = new ScriptedModel([
      [new ModelError("dropped", { retryable: true })],
      text("never"),
    ]);
    const sleep = async () => {
      controller.abort();
      throw new Error("aborted");
    };
    const { end } = await run({
      model,
      tools: new RecordingGateway([]),
      signal: controller.signal,
      retry: { sleep, random: () => 0 },
    });

    expect(end.reason).toBe("aborted");
    expect(model.requests).toHaveLength(1);
  });

  describe("calls that may run together", () => {
    const call = (id: string, name: string): ToolCall => ({ id, name, arguments: {} });
    /** A gateway whose calls finish only when the test lets them, recording what overlapped. */
    function gate() {
      const running = new Set<string>();
      const overlaps: string[] = [];
      const release = new Map<string, () => void>();
      return {
        overlaps,
        release,
        tools: {
          list: async () =>
            ["look", "change"].map((name) => ({ name, description: "", parameters: {} })),
          invoke: async (invoked: ToolCall) => {
            if (running.size > 0) overlaps.push(`${[...running].join("+")}+${invoked.id}`);
            running.add(invoked.id);
            await new Promise<void>((done) => release.set(invoked.id, done));
            running.delete(invoked.id);
            return { content: `done ${invoked.id}`, isError: false };
          },
        },
      };
    }
    /** Lets calls finish in the given order, each as soon as it has started. */
    async function finishInOrder(release: Map<string, () => void>, order: string[]) {
      for (const id of order) {
        while (!release.has(id)) await new Promise((tick) => setTimeout(tick, 1));
        release.get(id)?.();
      }
    }

    it("runs neighbouring look-only calls at once, and records results in the order asked", async () => {
      const { tools, overlaps, release } = gate();
      const model = new ScriptedModel([
        toolCalls(call("a", "look"), call("b", "look"), call("c", "look")),
        text("done"),
      ]);
      const finishing = finishInOrder(release, ["c", "a", "b"]);
      const { events, end } = await run({ model, tools, parallel: (c) => c.name === "look" });
      await finishing;
      expect(overlaps).toEqual(["a+b", "a+b+c"]);
      // Reported as each finished...
      const ended = events.flatMap((event) => (event.type === "tool_end" ? [event.call.id] : []));
      expect(ended).toEqual(["c", "a", "b"]);
      // ...but the transcript keeps the model's order, which is what the model must be sent back.
      expect(toolResults(end.messages).map((message) => message.toolCallId)).toEqual([
        "a",
        "b",
        "c",
      ]);
    });

    it("never runs a call that changes things alongside anything else", async () => {
      const { tools, overlaps, release } = gate();
      const model = new ScriptedModel([
        toolCalls(call("a", "look"), call("w", "change"), call("b", "look"), call("c", "look")),
        text("done"),
      ]);
      const finishing = finishInOrder(release, ["a", "w", "b", "c"]);
      const { end } = await run({ model, tools, parallel: (c) => c.name === "look" });
      await finishing;
      // Only the two looks after the change overlapped; the change ran with nothing else in flight.
      expect(overlaps).toEqual(["b+c"]);
      expect(toolResults(end.messages).map((message) => message.toolCallId)).toEqual([
        "a",
        "w",
        "b",
        "c",
      ]);
    });

    it("runs everything one at a time when nothing is said to be safe together", async () => {
      const { tools, overlaps, release } = gate();
      const model = new ScriptedModel([
        toolCalls(call("a", "look"), call("b", "look")),
        text("done"),
      ]);
      const finishing = finishInOrder(release, ["a", "b"]);
      await run({ model, tools });
      await finishing;
      expect(overlaps).toEqual([]);
    });
  });

  it("asks the budget gate before each request and ends 'budget' when it says stop", async () => {
    const model = new ScriptedModel([toolCalls(READ), text("done")]);
    const tools = new RecordingGateway(["file.read"], () => ({
      content: "contents",
      isError: false,
    }));
    const seen: number[] = [];
    const { end, types } = await run({
      model,
      tools,
      budget: async (used) => {
        seen.push(used.inputTokens);
        // The first request is free; the turn after a 10-token request is not.
        return used.inputTokens > 0 ? "cap reached" : undefined;
      },
    });
    expect(end.reason).toBe("budget");
    expect(end.error).toBe("cap reached");
    expect(seen).toEqual([0, 10]);
    expect(types).toContain("tool_end");
    // A gate that always says stop ends before the first request.
    const none = await run({
      model: new ScriptedModel([text("hi")]),
      tools: new RecordingGateway([]),
      budget: async () => "no spend today",
    });
    expect(none.end.reason).toBe("budget");
    expect(none.types).not.toContain("turn_start");
  });

  it("takes a message sent mid-run in after the tool results, without stopping the tool", async () => {
    const model = new ScriptedModel([toolCalls(READ), text("changed course")]);
    const waiting: UserMessage[] = [];
    const tools = new RecordingGateway(["file.read"], () => {
      // The person writes while the tool is running; the tool still finishes.
      waiting.push({ role: "user", content: "use b.txt instead" });
      return { content: "contents", isError: false };
    });
    const { end } = await run({
      model,
      tools,
      incoming: async () => waiting.splice(0),
    });
    expect(end.reason).toBe("completed");
    expect(end.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
      "assistant",
    ]);
    expect(toolResults(end.messages)[0]).toMatchObject({ content: "contents", isError: false });
    // The next request carried the result and the new direction together.
    expect(model.requests[1]?.messages.at(-1)).toEqual({
      role: "user",
      content: "use b.txt instead",
    });
  });

  it("answers a message sent during the final reply instead of finishing, and checks the work only after", async () => {
    const model = new ScriptedModel([text("all done"), text("and that too")]);
    const waiting: UserMessage[] = [{ role: "user", content: "one more thing" }];
    const rounds: number[] = [];
    const { end, types } = await run({
      model,
      tools: new RecordingGateway([]),
      incoming: async () => waiting.splice(0),
      verify: {
        maxRounds: 1,
        // biome-ignore lint/correctness/useYield: a verifier with nothing to report
        async *check({ round }) {
          rounds.push(round);
          return { status: "skipped" as const };
        },
      },
    });
    expect(end.reason).toBe("completed");
    expect(model.requests).toHaveLength(2);
    expect(end.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    // The transcript was whole, and stored, at the point the message joined it.
    expect(types.filter((type) => type === "turn_end")).toHaveLength(1);
    // Verification ran once, on the reply that really ended the run.
    expect(rounds).toEqual([1]);
  });

  it("leaves messages with the host when the run is stopped, and survives a host that cannot hand them over", async () => {
    const controller = new AbortController();
    let asked = 0;
    const stopped = await run({
      model: new ScriptedModel([toolCalls(READ)]),
      tools: new RecordingGateway(["file.read"], () => {
        controller.abort();
        return { content: "contents", isError: false };
      }),
      signal: controller.signal,
      incoming: async () => {
        asked += 1;
        return [{ role: "user", content: "never taken" }];
      },
    });
    expect(stopped.end.reason).toBe("aborted");
    expect(asked).toBe(0);
    expect(stopped.end.messages.some((message) => message.content === "never taken")).toBe(false);

    const failing = await run({
      model: new ScriptedModel([text("done")]),
      tools: new RecordingGateway([]),
      incoming: async () => {
        throw new Error("queue unavailable");
      },
    });
    expect(failing.end.reason).toBe("completed");
  });

  it("cuts the reply short when the person steers a message in", async () => {
    const steering = new Steering();
    const requests: string[] = [];
    let call = 0;
    const model = {
      stream: async function* (request: { messages: readonly Message[] }, signal: AbortSignal) {
        call += 1;
        requests.push(JSON.stringify(request.messages));
        if (call === 1) {
          yield { type: "text_delta" as const, text: "partial" };
          setTimeout(() => steering.trip(), 5);
          await new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("cut off")), { once: true });
          });
          return;
        }
        yield { type: "text_delta" as const, text: "after steer" };
        yield { type: "finish" as const, stopReason: "end" as const, usage: USAGE };
      },
    };
    const { events, end, types } = await run({
      model,
      tools: new RecordingGateway([]),
      interrupt: steering,
      incoming: (() => {
        let pending: UserMessage[] = [{ role: "user", content: "steered in" }];
        return async () => {
          const taken = pending;
          pending = [];
          return taken;
        };
      })(),
    });
    expect(end.reason).toBe("completed");
    expect(types).toContain("interrupted");
    // The partial reply is committed as the turn it was, then the steered message follows.
    const roles = end.messages.map((message) => message.role);
    expect(roles).toEqual(["user", "assistant", "user", "assistant"]);
    const partial = end.messages[1];
    expect(partial?.role === "assistant" && partial.content[0]).toMatchObject({
      type: "text",
      text: "partial",
    });
    expect(end.messages[2]).toMatchObject({ role: "user", content: "steered in" });
    // The model's second request carries the interruption, so it can decide the course.
    expect(requests[1]).toContain("partial");
    expect(requests[1]).toContain("steered in");
  });

  it("answers unparsed calls without executing them when the reply is cut short", async () => {
    const steering = new Steering();
    let call = 0;
    const model = {
      stream: async function* (_request: unknown, signal: AbortSignal) {
        call += 1;
        if (call === 1) {
          yield { type: "tool_call" as const, call: READ };
          setTimeout(() => steering.trip(), 5);
          await new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("cut off")), { once: true });
          });
          return;
        }
        yield { type: "text_delta" as const, text: "done" };
        yield { type: "finish" as const, stopReason: "end" as const, usage: USAGE };
      },
    };
    const tools = new RecordingGateway(["file.read"]);
    const { end } = await run({
      model,
      tools,
      interrupt: steering,
      incoming: (() => {
        let pending: UserMessage[] = [{ role: "user", content: "stop that" }];
        return async () => {
          const taken = pending;
          pending = [];
          return taken;
        };
      })(),
    });
    // The parsed call is in the transcript with an interruption result, never executed.
    expect(tools.invoked).toEqual([]);
    const results = toolResults(end.messages);
    expect(results).toHaveLength(1);
    expect(results[0]?.isError).toBe(true);
    expect(results[0]?.content).toContain("Interrupted");
  });

  it("cuts a running tool call short when the person steers a message in", async () => {
    const steering = new Steering();
    let call = 0;
    const model = {
      stream: async function* () {
        call += 1;
        if (call === 1) {
          yield { type: "tool_call" as const, call: READ };
          yield { type: "tool_call" as const, call: WRITE };
          yield { type: "finish" as const, stopReason: "tool_calls" as const, usage: USAGE };
          return;
        }
        yield { type: "text_delta" as const, text: "changed course" };
        yield { type: "finish" as const, stopReason: "end" as const, usage: USAGE };
      },
    };
    const tools = new RecordingGateway(["file.read", "file.write"], async (invoked, signal) => {
      if (invoked.name === "file.read") {
        setTimeout(() => steering.trip(), 5);
        return await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("command killed")), {
            once: true,
          });
        });
      }
      return { content: "should never run", isError: false };
    });
    const { end, types } = await run({
      model,
      tools,
      parallel: () => false,
      interrupt: steering,
      incoming: (() => {
        let pending: UserMessage[] = [{ role: "user", content: "actually, wait" }];
        return async () => {
          const taken = pending;
          pending = [];
          return taken;
        };
      })(),
    });
    expect(end.reason).toBe("completed");
    expect(types).toContain("interrupted");
    // The hanging call was cut short; the queued one was answered, never executed.
    expect(tools.invoked.map((invoked) => invoked.name)).toEqual(["file.read"]);
    const results = toolResults(end.messages);
    expect(results).toHaveLength(2);
    expect(results[0]?.isError).toBe(true);
    expect(results[1]?.content).toContain("Interrupted before execution");
    // The model saw the interruption and the message, then decided the course.
    expect(end.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "changed course" }],
    });
  });

  it("does not interrupt a run whose steering was never tripped", async () => {
    const steering = new Steering();
    const { end, types } = await run({
      model: new ScriptedModel([text("hello")]),
      tools: new RecordingGateway([]),
      interrupt: steering,
    });
    expect(end.reason).toBe("completed");
    expect(types).not.toContain("interrupted");
  });
});
