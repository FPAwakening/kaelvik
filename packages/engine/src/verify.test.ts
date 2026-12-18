import { describe, expect, it } from "vitest";
import { type RunOptions, runAgent } from "./loop.js";
import { RecordingGateway, ScriptedModel, text, toolCalls } from "./testing/fakes.js";
import type { AgentEvent, Message, ToolCall } from "./types.js";
import type { Verifier, VerifyReport, VerifyVerdict } from "./verify.js";

const EDIT: ToolCall = { id: "e1", name: "file_edit", arguments: { path: "a.ts" } };
const EDIT2: ToolCall = { id: "e2", name: "file_edit", arguments: { path: "a.ts" } };
const USER: Message = { role: "user", content: "fix it" };

async function run(options: Omit<RunOptions, "system" | "messages">) {
  const events: AgentEvent[] = [];
  for await (const event of runAgent({ system: "sys", messages: [USER], ...options })) {
    events.push(event);
  }
  const last = events.at(-1);
  if (last?.type !== "run_end") throw new Error("no run_end");
  return { events, end: last };
}

function report(status: VerifyReport["status"], round: number, final: boolean): VerifyReport {
  return { status, round, maxRounds: 2, commands: [], final };
}

/** A verifier that answers from a script, one verdict per check. */
function scripted(verdicts: VerifyVerdict[]) {
  const seen: { round: number; results: number }[] = [];
  const verifier: Verifier = {
    maxRounds: 2,
    async *check({ round, results }) {
      seen.push({ round, results: results.length });
      const verdict = verdicts.shift() ?? { status: "skipped" };
      if (verdict.status === "checked") yield { phase: "start", commands: ["npm test"] };
      return verdict;
    },
  };
  return { verifier, seen };
}

describe("automatic verification", () => {
  it("hands a failure back to the model and finishes once the checks pass", async () => {
    const model = new ScriptedModel([
      toolCalls(EDIT),
      text("done"),
      toolCalls(EDIT2),
      text("fixed"),
    ]);
    const { verifier, seen } = scripted([
      { status: "checked", report: report("failed", 1, false), feedback: "[tests failed] boom" },
      { status: "checked", report: report("passed", 2, true) },
    ]);
    const { events, end } = await run({
      model,
      tools: new RecordingGateway(["file_edit"]),
      verify: verifier,
    });

    expect(seen).toEqual([
      { round: 1, results: 1 },
      { round: 2, results: 1 },
    ]);
    // The failure reached the model as a message it was asked to act on.
    const third = model.requests[2]?.messages.at(-1);
    expect(third).toMatchObject({
      role: "user",
      content: "[tests failed] boom",
      continuation: true,
    });
    expect(end.reason).toBe("completed");
    expect(end.verification?.status).toBe("passed");
    expect(end.messages.at(-1)).toMatchObject({
      role: "assistant",
      verification: { status: "passed" },
    });
    const phases = events.flatMap((event) => (event.type === "verify" ? [event.step.phase] : []));
    expect(phases).toEqual(["start", "end", "start", "end"]);
  });

  it("stops when the verifier says the rounds are used up", async () => {
    const model = new ScriptedModel([toolCalls(EDIT), text("done")]);
    const { verifier } = scripted([
      { status: "checked", report: { ...report("failed", 1, true), note: "已停下" } },
    ]);
    const { end } = await run({
      model,
      tools: new RecordingGateway(["file_edit"]),
      verify: verifier,
    });
    expect(model.requests).toHaveLength(2);
    expect(end.reason).toBe("completed");
    expect(end.verification).toMatchObject({ status: "failed", final: true, note: "已停下" });
  });

  it("emits nothing when the verifier skips", async () => {
    const model = new ScriptedModel([text("hello")]);
    const { verifier, seen } = scripted([]);
    const { events, end } = await run({ model, tools: new RecordingGateway([]), verify: verifier });
    expect(seen).toEqual([{ round: 1, results: 0 }]);
    expect(events.some((event) => event.type === "verify")).toBe(false);
    expect(end.verification).toBeUndefined();
    expect(end.messages.at(-1)).not.toHaveProperty("verification");
  });

  it("only shows the verifier the tool results of this run", async () => {
    const earlier: Message[] = [
      USER,
      {
        role: "assistant",
        content: [{ type: "tool_call", ...EDIT }],
        stopReason: "tool_calls",
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      },
      { role: "tool", toolCallId: "e1", toolName: "file_edit", content: "ok", isError: false },
      { role: "user", content: "and now?" },
    ];
    const model = new ScriptedModel([text("nothing to do")]);
    const { verifier, seen } = scripted([]);
    for await (const _event of runAgent({
      system: "sys",
      messages: earlier,
      model,
      tools: new RecordingGateway([]),
      verify: verifier,
    })) {
      // drain
    }
    expect(seen).toEqual([{ round: 1, results: 0 }]);
  });

  it("turns a verifier that throws into a final blocked report", async () => {
    const model = new ScriptedModel([toolCalls(EDIT), text("done")]);
    const verifier: Verifier = {
      maxRounds: 1,
      // biome-ignore lint/correctness/useYield: it fails before yielding anything
      async *check() {
        throw new Error("no shell");
      },
    };
    const { end } = await run({
      model,
      tools: new RecordingGateway(["file_edit"]),
      verify: verifier,
    });
    expect(end.verification).toMatchObject({ status: "blocked", final: true });
    expect(end.verification?.note).toContain("no shell");
  });

  it("ends as aborted when stopped during verification", async () => {
    const controller = new AbortController();
    const model = new ScriptedModel([toolCalls(EDIT), text("done")]);
    const verifier: Verifier = {
      maxRounds: 1,
      async *check() {
        yield { phase: "start", commands: ["npm test"] };
        controller.abort();
        return { status: "checked", report: report("failed", 1, false), feedback: "x" };
      },
    };
    const { end } = await run({
      model,
      tools: new RecordingGateway(["file_edit"]),
      verify: verifier,
      signal: controller.signal,
    });
    expect(end.reason).toBe("aborted");
  });
});
