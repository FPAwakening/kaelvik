import type { Message } from "@kaelvik/engine";
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../shared.js";
import { itemsFrom, reduce, type State, turnsOf } from "./transcript.js";

describe("verification evidence", () => {
  it("binds reused provider call IDs to their own snapshot, even across a repair round", () => {
    const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 };
    const edit = (snapshot: string): Message[] => [
      {
        role: "assistant",
        usage,
        stopReason: "tool_calls",
        content: [
          { type: "tool_call", id: "call_0", name: "file_write", arguments: { path: "a.ts" } },
        ],
      },
      {
        role: "tool",
        toolCallId: "call_0",
        toolName: "file_write",
        content: snapshot,
        isError: false,
        details: { review: { path: "a.ts", snapshot } },
      },
    ];
    const items = itemsFrom(
      [
        { role: "user", content: "old" },
        ...edit("before"),
        { role: "user", content: "new" },
        ...edit("first"),
        {
          role: "user",
          content: "fix",
          continuation: true,
          verification: { status: "failed", round: 1, maxRounds: 1, final: false, commands: [] },
        },
        ...edit("second"),
        {
          role: "assistant",
          content: [],
          stopReason: "end",
          usage,
          verification: { status: "passed", round: 2, maxRounds: 1, final: true, commands: [] },
        },
      ],
      { start: 30, sessionId: "A" },
    );
    const turns = turnsOf(items, 0);
    expect(turns).toHaveLength(2);
    expect(turns[0]?.rest).toMatchObject([
      {
        kind: "tool",
        review: { snapshot: "before" },
        output: "before",
        source: { sessionId: "A", index: 32 },
      },
    ]);
    expect(turns[1]?.rest).toMatchObject([
      { kind: "tool", review: { snapshot: "first" }, source: { index: 35 } },
      { kind: "verify", state: "retrying" },
      { kind: "tool", review: { snapshot: "second" }, source: { index: 38 } },
      { kind: "verify", state: "passed" },
    ]);
  });

  it("adds a final report even if progress was missed, without replacing a previous turn", () => {
    const state: State = {
      items: [
        { kind: "user", text: "first" },
        { kind: "verify", round: 1, maxRounds: 1, state: "passed", commands: [] },
        { kind: "user", text: "second" },
      ],
      busy: true,
      queue: [],
      contextUsed: 0,
    };
    const next = reduce(state, {
      type: "event",
      event: {
        type: "verify",
        round: 1,
        maxRounds: 1,
        step: {
          phase: "end",
          report: { status: "blocked", round: 1, maxRounds: 1, final: true, commands: [] },
        },
      },
    });
    expect(next.items.slice(0, 3)).toEqual(state.items);
    expect(next.items.at(-1)).toMatchObject({ kind: "verify", state: "blocked" });
  });
});

describe("a message sent into a run in progress", () => {
  const start: State = { items: [], busy: true, queue: [], contextUsed: 0 };
  const call = { id: "c1", name: "shell_run", arguments: { command: "npm test" } };
  const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  const on = (state: State, event: SessionEvent): State => reduce(state, { type: "event", event });

  it("shows at once, names the step it waits behind, and settles when the run reads it", () => {
    let state = on(start, { type: "tool_start", call });
    state = on(state, { type: "steer_pending", id: "q1", text: "also update the README" });
    const waiting = state.items.at(-1);
    expect(waiting).toMatchObject({ kind: "user", text: "also update the README" });
    expect(waiting?.kind === "user" && waiting.pending?.id).toBe("q1");
    // The command it is waiting behind is named, so a long one does not look like silence.
    expect(waiting?.kind === "user" && waiting.pending?.behind).toContain("npm test");
    // When it was sent is kept, so the wait counts from then rather than from delivery.
    expect(waiting?.kind === "user" && typeof waiting.pending?.enqueuedAt).toBe("number");
    // It is in the thread, so it is not also in the waiting strip.
    state = on(state, { type: "queue", items: [{ id: "q1", label: "x", steer: true }] });
    expect(state.queue).toEqual([]);

    state = on(state, { type: "steer_delivered", id: "q1" });
    const taken = state.items.at(-1);
    expect(taken?.kind === "user" && taken.pending).toBeUndefined();
    expect(taken?.kind === "user" && typeof taken.startedAt).toBe("number");
    expect(taken).toMatchObject({ kind: "user", text: "also update the README" });
  });

  it("says a reply is being written when no tool is running, and leaves the thread if never read", () => {
    let state = on(start, { type: "steer_pending", id: "q2", text: "wait" });
    const waiting = state.items.at(-1);
    expect(waiting?.kind === "user" && waiting.pending?.behind).not.toContain("npm test");
    state = on(state, {
      type: "run_end",
      reason: "aborted",
      messages: [],
      usage,
      paused: true,
    });
    expect(state.items.some((item) => item.kind === "user" && item.text === "wait")).toBe(false);
    // The host hands it back as an ordinary queued message.
    state = on(state, { type: "queue", items: [{ id: "q2", label: "wait" }] });
    expect(state.queue).toEqual([{ id: "q2", label: "wait" }]);
  });

  it("keeps what the run is still writing above the waiting message, in one piece", () => {
    let state = on(start, { type: "text_delta", text: "first half, " });
    state = on(state, { type: "steer_pending", id: "q3", text: "and then this" });
    state = on(state, { type: "text_delta", text: "second half." });
    // The reply was not split in two around the message, and the message is still last.
    expect(state.items.map((item) => item.kind)).toEqual(["assistant", "user"]);
    expect(state.items[0]).toMatchObject({ kind: "assistant", text: "first half, second half." });
    state = on(state, { type: "steer_delivered", id: "q3" });
    state = on(state, { type: "text_delta", text: "the answer to it" });
    expect(state.items.map((item) => item.kind)).toEqual(["assistant", "user", "assistant"]);
    expect(state.items[2]).toMatchObject({ kind: "assistant", text: "the answer to it" });
  });
});
