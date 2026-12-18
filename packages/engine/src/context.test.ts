import { describe, expect, it } from "vitest";
import { buildView, compact, elide, estimateTokens, needsCompaction } from "./context.js";
import { ModelError } from "./errors.js";
import { runAgent } from "./loop.js";
import { RecordingGateway, ScriptedModel, text, toolCalls, USAGE } from "./testing/fakes.js";
import type { AgentEvent, Message } from "./types.js";

const SIGNAL = new AbortController().signal;
const filler = (label: string) => `${label} ${"x".repeat(600)}`;

/** user, then (assistant tool call + tool result) pairs, about 200 tokens per message. */
function history(pairs: number): Message[] {
  const messages: Message[] = [{ role: "user", content: filler("task") }];
  for (let index = 0; index < pairs; index++) {
    const id = `c${index}`;
    messages.push({
      role: "assistant",
      content: [{ type: "tool_call", id, name: "file_read", arguments: { path: `f${index}.ts` } }],
      stopReason: "tool_calls",
      // Zero stands for a provider that did not meter the request, so these
      // geometry tests still exercise the whole-conversation estimate.
      usage: { ...USAGE, inputTokens: 0 },
    });
    messages.push({
      role: "tool",
      toolCallId: id,
      toolName: "file_read",
      content: filler(`out${index}`),
      isError: false,
    });
  }
  return messages;
}

describe("context", () => {
  it("counts CJK text as at least one token per character", () => {
    expect(estimateTokens([{ role: "user", content: "修复库存扣减" }])).toBeGreaterThanOrEqual(6);
  });

  it("uses the last real input usage and estimates only what was added since", () => {
    const messages = history(8).map((message) =>
      message.role === "assistant" ? { ...message, usage: { ...USAGE, inputTokens: 10 } } : message,
    );

    // The transcript's text is far beyond this small window, but the metered
    // request was small and only one small reply and result were added since.
    expect(needsCompaction(messages, "sys", { maxInputTokens: 2000 })).toBe(false);

    const full = messages.map((message) =>
      message.role === "assistant"
        ? { ...message, usage: { ...USAGE, inputTokens: 1400 } }
        : message,
    );
    expect(needsCompaction(full, "sys", { maxInputTokens: 2000 })).toBe(true);
  });

  it("uses reserve tokens instead of a fixed share of the window", () => {
    const messages = [{ role: "user" as const, content: "x".repeat(300) }];

    expect(needsCompaction(messages, "", { maxInputTokens: 200, reserveTokens: 120 })).toBe(true);
    expect(needsCompaction(messages, "", { maxInputTokens: 200, reserveTokens: 20 })).toBe(false);
  });

  it("does not reuse input usage measured before a checkpoint rewrote the view", () => {
    const messages = history(2).map((message) =>
      message.role === "assistant" ? { ...message, usage: { ...USAGE, inputTokens: 10 } } : message,
    );
    const checkpoint = { summary: "SUM", upTo: 1, requests: [], at: messages.length };
    const view = buildView(messages, checkpoint);

    expect(needsCompaction(view, "sys", { maxInputTokens: 200 }, checkpoint)).toBe(true);

    const after: Message = {
      role: "assistant",
      content: [{ type: "text", text: "small" }],
      stopReason: "end",
      usage: { ...USAGE, inputTokens: 10 },
    };
    const continued = [...messages, after];
    const continuedView = buildView(continued, checkpoint);
    expect(needsCompaction(continuedView, "sys", { maxInputTokens: 200 }, checkpoint)).toBe(false);
  });

  it("shows the summary followed by the messages after the checkpoint", () => {
    const messages = history(3);
    const view = buildView(messages, { summary: "SUM", upTo: 5, requests: [] });

    expect(view[0]).toEqual({ role: "user", content: "SUM" });
    expect(view.slice(1)).toEqual(messages.slice(5));
  });

  it("shortens an oversized tool result in the view but not in the transcript", () => {
    const big: Message = {
      role: "tool",
      toolCallId: "c",
      toolName: "t",
      content: "y".repeat(50_000),
      isError: false,
    };
    const [shown] = buildView([big], undefined);

    expect(shown?.role === "tool" && shown.content.length).toBeLessThan(41_000);
    expect(big.content).toHaveLength(50_000);
  });

  it("summarizes the older part and never starts the kept tail on a tool result", async () => {
    const messages = history(8);
    const model = new ScriptedModel([text("did things")]);
    const { checkpoint, fallback } = await compact(
      model,
      messages,
      undefined,
      { maxInputTokens: 2000 },
      SIGNAL,
    );

    expect(fallback).toBe(false);
    expect(checkpoint.summary).toContain("did things");
    expect(checkpoint.requests).toHaveLength(1);
    expect(checkpoint.summary).toContain("task xxx");
    expect(checkpoint.upTo).toBeGreaterThan(0);
    expect(messages[checkpoint.upTo]?.role).not.toBe("tool");
    expect(model.requests[0]?.tools).toEqual([]);
  });

  it("keeps only as much of the newest conversation as asked when compacting on request", async () => {
    const messages = history(8);
    const wide = await compact(
      new ScriptedModel([text("a")]),
      messages,
      undefined,
      { maxInputTokens: 200_000 },
      SIGNAL,
    );
    // A big window keeps everything verbatim: nothing to summarize.
    expect(wide.checkpoint.upTo).toBe(0);

    const asked = await compact(
      new ScriptedModel([text("b")]),
      messages,
      undefined,
      { maxInputTokens: 200_000, keepTokens: 500 },
      SIGNAL,
    );
    expect(asked.checkpoint.upTo).toBeGreaterThan(messages.length - 6);
    expect(messages[asked.checkpoint.upTo]?.role).not.toBe("tool");
  });

  it("carries the previous summary into the next one", async () => {
    const model = new ScriptedModel([text("newer")]);
    const previous = { summary: "OLDER", upTo: 3, requests: ["first ask"] };
    const { checkpoint } = await compact(
      model,
      history(8),
      previous,
      { maxInputTokens: 2000 },
      SIGNAL,
    );

    expect(checkpoint.requests).toEqual(["first ask"]);

    const sent = model.requests[0]?.messages ?? [];
    // One plain-text message: a slice of tool calls and results is not sent as such.
    expect(sent).toHaveLength(1);
    expect(sent[0]?.role).toBe("user");
    expect(sent[0]?.content).toMatch(/^<conversation>\n## User\nOLDER\n/);
    expect(sent[0]?.content).toContain("[called file_read with");
  });

  it("never sends tool calls or results to the summarizer, so no protocol can refuse the request", async () => {
    const model = new ScriptedModel([text("sum")]);
    await compact(model, history(8), undefined, { maxInputTokens: 2000 }, SIGNAL);
    const sent = model.requests[0]?.messages ?? [];
    expect(sent.every((message) => message.role === "user")).toBe(true);
    expect(model.requests[0]?.tools).toEqual([]);
  });

  it("keeps the start and the end of an oversized tool result in view", () => {
    const big = `HEAD${"x".repeat(60_000)}TAIL`;
    const [view] = buildView(
      [{ role: "tool", toolCallId: "a", toolName: "shell_run", content: big, isError: false }],
      undefined,
    );
    expect(view?.content).toMatch(/^HEAD/);
    expect(view?.content).toMatch(/TAIL$/);
    expect(view?.content).toContain(`${big.length - 40_000} characters omitted from the middle`);
    expect(elide("short", 10)).toBe("short");
  });

  it("retries a summary the output cap cut off, asking for half the length", async () => {
    const truncated = [
      { type: "text_delta" as const, text: "half a thou" },
      { type: "finish" as const, stopReason: "length" as const, usage: USAGE },
    ];
    const model = new ScriptedModel([truncated, text("short and whole")]);
    const { checkpoint, fallback } = await compact(
      model,
      history(8),
      undefined,
      { maxInputTokens: 2000 },
      SIGNAL,
    );

    expect(fallback).toBe(false);
    expect(checkpoint.summary).toContain("short and whole");
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.messages[0]?.content).toContain("at most half the length");
  });

  it("uses even a twice-truncated summary rather than dropping the older conversation", async () => {
    const truncated = [
      { type: "text_delta" as const, text: "cut off" },
      { type: "finish" as const, stopReason: "length" as const, usage: USAGE },
    ];
    const model = new ScriptedModel([truncated, truncated]);
    const { fallback, checkpoint } = await compact(
      model,
      history(8),
      undefined,
      { maxInputTokens: 2000 },
      SIGNAL,
    );
    expect(fallback).toBe(false);
    expect(checkpoint.summary).toContain("cut off");
  });

  it("names the skills whose instructions the summary drops, so they can be read again", async () => {
    const messages: Message[] = [
      { role: "user", content: filler("task") },
      {
        role: "assistant",
        content: [
          { type: "tool_call", id: "s1", name: "skill", arguments: { name: "order-reconcile" } },
        ],
        stopReason: "tool_calls",
        usage: { ...USAGE, inputTokens: 0 },
      },
      {
        role: "tool",
        toolCallId: "s1",
        toolName: "skill",
        content: filler("guidance"),
        isError: false,
      },
      ...history(6).slice(1),
    ];
    const model = new ScriptedModel([text("did things")]);
    const { checkpoint } = await compact(
      model,
      messages,
      undefined,
      { maxInputTokens: 2000 },
      SIGNAL,
    );
    expect(checkpoint.skills).toContain("order-reconcile");
    expect(checkpoint.summary).toContain("order-reconcile");
    expect(checkpoint.summary).toContain("skill tool");
  });

  it("clips old tool results hard instead of compacting when nothing else is big", async () => {
    const big = "z".repeat(6_000);
    // One old exchange, then the current question with fresh work of its own.
    const messages: Message[] = [{ role: "user", content: "first task" }];
    for (let index = 0; index < 4; index++) {
      const id = `c${index}`;
      messages.push({
        role: "assistant",
        content: [{ type: "tool_call", id, name: "file_read", arguments: {} }],
        stopReason: "tool_calls",
        usage: { ...USAGE, inputTokens: 0 },
      });
      messages.push({
        role: "tool",
        toolCallId: id,
        toolName: "file_read",
        content: big,
        isError: false,
      });
    }
    // Fresh work after the newest question keeps the generous ceiling.
    messages.push({ role: "user", content: "and now?" });
    const id = "now";
    messages.push({
      role: "assistant",
      content: [{ type: "tool_call", id, name: "file_read", arguments: {} }],
      stopReason: "tool_calls",
      usage: { ...USAGE, inputTokens: 0 },
    });
    messages.push({
      role: "tool",
      toolCallId: id,
      toolName: "file_read",
      content: big,
      isError: false,
    });
    const view = buildView(messages, undefined, { maxInputTokens: 12_000 });
    const old = view.find((message) => message.role === "tool");
    expect(old?.role === "tool" && old.content.length).toBeLessThan(2_100);
    // The current exchange is never hard-clipped.
    const newest = view.at(-1);
    expect(newest?.role === "tool" && newest.content.length).toBeGreaterThan(2_100);
    expect(needsCompaction(view, "", { maxInputTokens: 12_000 })).toBe(false);
  });

  it("falls back to the recent tail when the summary fails", async () => {
    const model = new ScriptedModel([[new Error("summarizer down")]]);
    const { checkpoint, fallback } = await compact(
      model,
      history(8),
      undefined,
      { maxInputTokens: 2000 },
      SIGNAL,
    );

    expect(fallback).toBe(true);
    expect(checkpoint.summary).toContain("could not be summarized");
    expect(checkpoint.summary).toContain("task xxx");
    expect(checkpoint.upTo).toBeGreaterThan(0);
  });

  it("retries a transient summarizer failure before falling back", async () => {
    const model = new ScriptedModel([
      [new Error("connection dropped")],
      [
        { type: "text_delta", text: "recovered summary" },
        { type: "finish", stopReason: "end", usage: USAGE },
      ],
    ]);
    const { checkpoint, fallback } = await compact(
      model,
      history(8),
      undefined,
      { maxInputTokens: 2000 },
      SIGNAL,
    );
    expect(fallback).toBe(false);
    expect(checkpoint.summary).toContain("recovered summary");
    expect(checkpoint.unsummarizedFrom).toBeUndefined();
  });

  it("salvages files, commands and failures into the fallback digest", async () => {
    const model = new ScriptedModel([
      [new Error("down")],
      [new Error("down")],
      [new Error("down")],
    ]);
    const messages: Message[] = [
      { role: "user", content: "fix the build" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "I will update the config now" },
          { type: "tool_call", id: "c1", name: "file_write", arguments: { path: "src/config.ts" } },
        ],
        stopReason: "tool_calls",
        usage: { ...USAGE, inputTokens: 0 },
      },
      {
        role: "tool",
        toolCallId: "c1",
        toolName: "file_write",
        content: `written ${"x".repeat(4000)}`,
        isError: false,
      },
      {
        role: "assistant",
        content: [
          { type: "tool_call", id: "c2", name: "shell_run", arguments: { command: "pnpm build" } },
        ],
        stopReason: "tool_calls",
        usage: { ...USAGE, inputTokens: 0 },
      },
      {
        role: "tool",
        toolCallId: "c2",
        toolName: "shell_run",
        content: `error: type mismatch in config ${"x".repeat(4000)}`,
        isError: true,
      },
    ];
    const { checkpoint, fallback } = await compact(
      model,
      messages,
      undefined,
      { maxInputTokens: 2000 },
      SIGNAL,
    );
    expect(fallback).toBe(true);
    expect(checkpoint.summary).toContain("src/config.ts");
    expect(checkpoint.summary).toContain("pnpm build");
    expect(checkpoint.summary).toContain("type mismatch");
    expect(checkpoint.summary).toContain("I will update the config");
    expect(checkpoint.unsummarizedFrom).toBe(0);
  });

  it("heals a fallback on the next compaction, summarizing what was dropped", async () => {
    const inputs: string[] = [];
    let call = 0;
    const model = {
      stream: async function* (request: { messages: readonly { content: unknown }[] }) {
        call += 1;
        inputs.push(JSON.stringify(request.messages));
        if (call <= 3) throw new Error("summarizer down");
        yield { type: "text_delta" as const, text: "healed summary" };
        yield { type: "finish" as const, stopReason: "end" as const, usage: USAGE };
      },
    };
    // Small messages, so the summary input fits the share of the window it is
    // allowed and nothing is trimmed away: what healing reaches is then exact.
    const small = (label: string) => `${label} ${"x".repeat(240)}`;
    const messages: Message[] = [{ role: "user", content: small("task") }];
    for (let index = 0; index < 12; index++) {
      const id = `c${index}`;
      messages.push({
        role: "assistant",
        content: [
          { type: "tool_call", id, name: "file_read", arguments: { path: `f${index}.ts` } },
        ],
        stopReason: "tool_calls",
        usage: { ...USAGE, inputTokens: 0 },
      });
      messages.push({
        role: "tool",
        toolCallId: id,
        toolName: "file_read",
        content: small(`out${index}`),
        isError: false,
      });
    }
    const first = await compact(model, messages, undefined, { maxInputTokens: 2000 }, SIGNAL);
    expect(first.fallback).toBe(true);
    expect(first.checkpoint.unsummarizedFrom).toBe(0);
    // Work carried on after the failure, so the next compaction has new ground too.
    messages.push({
      role: "assistant",
      content: [{ type: "tool_call", id: "c12", name: "file_read", arguments: { path: "f12.ts" } }],
      stopReason: "tool_calls",
      usage: { ...USAGE, inputTokens: 0 },
    });
    messages.push({
      role: "tool",
      toolCallId: "c12",
      toolName: "file_read",
      content: small("out12"),
      isError: false,
    });

    const second = await compact(
      model,
      messages,
      first.checkpoint,
      { maxInputTokens: 2000 },
      SIGNAL,
    );
    expect(second.fallback).toBe(false);
    expect(second.checkpoint.unsummarizedFrom).toBeUndefined();
    expect(second.checkpoint.summary).toContain("healed summary");
    // The healing input reached back to the dropped region: the earliest file,
    // which a summary chained on the fallback note alone would never spell out.
    const healingInput = inputs.at(-1) ?? "";
    expect(healingInput).toContain("f0.ts");
    expect(healingInput).toContain("f5.ts");
  });
});

describe("runAgent with a context limit", () => {
  async function run(model: ScriptedModel, messages: Message[]) {
    const events: AgentEvent[] = [];
    const options = { model, tools: new RecordingGateway(["file_read"]), system: "sys", messages };
    for await (const event of runAgent({ ...options, context: { maxInputTokens: 2000 } })) {
      events.push(event);
    }
    return events;
  }

  it("compacts before the request, keeps the transcript whole and reports the checkpoint", async () => {
    const messages = history(8);
    const model = new ScriptedModel([text("SUMMARY"), text("done")]);
    const events = await run(model, messages);
    const end = events.at(-1);

    expect(events.map((event) => event.type)).toContain("compaction");
    expect(model.requests[1]?.messages[0]).toMatchObject({
      role: "user",
      content: expect.stringContaining("SUMMARY"),
    });
    expect(model.requests[1]?.messages.length).toBeLessThan(messages.length);
    expect(end?.type === "run_end" && end.messages.slice(0, messages.length)).toEqual(messages);
    expect(end?.type === "run_end" && end.checkpoint?.upTo).toBeGreaterThan(0);
  });

  it("compacts once and retries when the model reports a context-length error", async () => {
    const model = new ScriptedModel([
      [new ModelError("maximum context length exceeded", { contextLength: true })],
      text("SUMMARY"),
      text("done"),
    ]);
    const events: AgentEvent[] = [];
    for await (const event of runAgent({
      model,
      tools: new RecordingGateway(["file_read"]),
      system: "sys",
      messages: history(8),
      context: { maxInputTokens: 10_000 },
    })) {
      events.push(event);
    }

    expect(events.map((event) => event.type)).toContain("compaction");
    expect(events.map((event) => event.type)).not.toContain("retry");
    expect(model.requests).toHaveLength(3);
    expect(model.requests[1]?.tools).toEqual([]);
    expect(model.requests[2]?.messages[0]).toMatchObject({
      role: "user",
      content: expect.stringContaining("SUMMARY"),
    });
    expect(events.at(-1)).toMatchObject({ type: "run_end", reason: "completed" });
  });

  it("does not retry forever when the compacted request still overflows", async () => {
    const overflowing = () =>
      new ModelError("maximum context length exceeded", { contextLength: true });
    const model = new ScriptedModel([[overflowing()], text("SUMMARY"), [overflowing()]]);
    const events: AgentEvent[] = [];
    for await (const event of runAgent({
      model,
      tools: new RecordingGateway(["file_read"]),
      system: "sys",
      messages: history(8),
      context: { maxInputTokens: 10_000 },
    })) {
      events.push(event);
    }

    expect(events.filter((event) => event.type === "compaction")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "run_end", reason: "error" });
  });

  it("does not compact a conversation that fits", async () => {
    const model = new ScriptedModel([
      toolCalls({ id: "a", name: "file_read", arguments: {} }),
      text("done"),
    ]);
    const events = await run(model, [{ role: "user", content: "hi" }]);

    expect(events.map((event) => event.type)).not.toContain("compaction");
    expect(model.requests).toHaveLength(2);
  });
});
