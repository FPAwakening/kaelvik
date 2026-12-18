import type { AgentEvent, ToolCall } from "@kaelvik/engine";
import { describe, expect, it } from "vitest";
import { RunMeter } from "./run-meter.js";

const USAGE = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 };
const call = (id: string): ToolCall => ({ id, name: "file_read", arguments: {} });
const said: AgentEvent = {
  type: "assistant_message",
  message: { role: "assistant", content: [], stopReason: "end", usage: USAGE },
};
const done = { content: "ok", isError: false };

/** Feeds events to a meter at the given instants. */
function timed(steps: readonly (readonly [at: number, event: AgentEvent])[], end: number) {
  let now = 0;
  const meter = new RunMeter(() => now);
  for (const [at, event] of steps) {
    now = at;
    meter.observe(event);
  }
  now = end;
  return meter.timing();
}

describe("RunMeter", () => {
  it("splits a model request into waiting, reasoning and writing", () => {
    const timing = timed(
      [
        [0, { type: "turn_start", turn: 1 }],
        [300, { type: "thinking_delta", text: "hm" }],
        [900, { type: "text_delta", text: "a" }],
        [1500, said],
      ],
      1600,
    );

    expect(timing).toMatchObject({ waitMs: 300, thinkMs: 600, outputMs: 600, modelCalls: 1 });
    expect(timing.totalMs).toBe(1600);
  });

  it("counts a reply of tool calls only as waiting", () => {
    const timing = timed(
      [
        [0, { type: "turn_start", turn: 1 }],
        [700, said],
      ],
      700,
    );

    expect(timing).toMatchObject({ waitMs: 700, thinkMs: 0, outputMs: 0 });
  });

  it("counts tools running at once as one stretch", () => {
    const timing = timed(
      [
        [0, { type: "tool_start", call: call("a") }],
        [0, { type: "tool_start", call: call("b") }],
        [400, { type: "tool_end", call: call("a"), outcome: done }],
        [1000, { type: "tool_end", call: call("b"), outcome: done }],
        [2000, { type: "tool_start", call: call("c") }],
        [2100, { type: "tool_end", call: call("c"), outcome: done }],
      ],
      2100,
    );

    expect(timing).toMatchObject({ toolMs: 1100, toolCalls: 3 });
  });

  it("starts the wait again when a request is retried", () => {
    const timing = timed(
      [
        [0, { type: "turn_start", turn: 1 }],
        [200, { type: "text_delta", text: "half" }],
        [500, { type: "retry", attempt: 1, delayMs: 1000, reason: "busy" }],
        [1700, { type: "text_delta", text: "whole" }],
        [2000, said],
      ],
      2000,
    );

    expect(timing).toMatchObject({ waitMs: 1200, outputMs: 300, modelCalls: 1 });
  });
});
