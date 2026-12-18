import { describe, expect, it } from "vitest";
import { type RunOptions, runAgent } from "./loop.js";
import { RecordingGateway, ScriptedModel, text, toolCalls } from "./testing/fakes.js";
import type { AgentEvent, Message, ToolCall, ToolMessage } from "./types.js";

const READ: ToolCall = { id: "r", name: "file.read", arguments: { path: "a.txt", limit: 10 } };
const EDIT: ToolCall = { id: "e", name: "file.edit", arguments: { path: "a.txt", old: "x" } };
const TEST: ToolCall = { id: "t", name: "shell.run", arguments: { command: "npm test" } };
const NAMES = ["file.read", "file.edit", "shell.run"];
const looks = (call: ToolCall) => call.name === "file.read";

async function run(options: Omit<RunOptions, "system" | "messages">) {
  const events: AgentEvent[] = [];
  const messages: Message[] = [{ role: "user", content: "hi" }];
  for await (const event of runAgent({ system: "sys", messages, parallel: looks, ...options })) {
    events.push(event);
  }
  const end = events.at(-1);
  if (end?.type !== "run_end") throw new Error("run did not finish with run_end");
  const results = end.messages.filter((item): item is ToolMessage => item.role === "tool");
  return { end, results };
}

const times = (count: number, ...calls: ToolCall[]) =>
  Array.from({ length: count }, () => toolCalls(...calls));

describe("going in circles", () => {
  it("warns the model on the third identical result and stops the run on the fifth", async () => {
    const model = new ScriptedModel(times(6, READ));
    const tools = new RecordingGateway(NAMES);
    const { end, results } = await run({ model, tools });

    expect(end.reason).toBe("stalled");
    expect(tools.invoked).toHaveLength(5);
    expect(results.map((result) => result.content.includes("[Repeated call"))).toEqual([
      false,
      false,
      true,
      true,
      true,
    ]);
    expect(results[2]?.content).toContain("3 times");
  });

  it("does not take editing and testing in turn for a loop", async () => {
    const edits = Array.from({ length: 6 }, (_, index) => ({
      ...EDIT,
      arguments: { path: "a.txt", old: `x${index}` },
    }));
    const model = new ScriptedModel([
      ...edits.flatMap((edit) => [toolCalls(edit), toolCalls(TEST)]),
      text("done"),
    ]);
    const { end, results } = await run({ model, tools: new RecordingGateway(NAMES) });

    expect(end.reason).toBe("completed");
    expect(results.some((result) => result.content.includes("[Repeated call"))).toBe(false);
  });

  it("stops an edit that keeps failing the same way", async () => {
    const model = new ScriptedModel(times(5, EDIT));
    const tools = new RecordingGateway(NAMES, () => ({ content: "old not found", isError: true }));
    const { end } = await run({ model, tools });

    expect(end.reason).toBe("stalled");
  });

  it("stops a command run again and again with the same output", async () => {
    const model = new ScriptedModel(times(5, TEST));
    const { end } = await run({ model, tools: new RecordingGateway(NAMES) });

    expect(end.reason).toBe("stalled");
  });

  it("counts a call only while its result stays the same", async () => {
    let n = 0;
    const model = new ScriptedModel([...times(6, READ), text("done")]);
    const tools = new RecordingGateway(NAMES, () => ({ content: `v${n++}`, isError: false }));
    const { end } = await run({ model, tools });

    expect(end.reason).toBe("completed");
  });

  it("sees through a different order of the same arguments", async () => {
    const swapped: ToolCall = { ...READ, arguments: { limit: 10, path: "a.txt" } };
    const model = new ScriptedModel([toolCalls(READ), toolCalls(swapped), toolCalls(READ)]);
    const { end } = await run({
      model,
      tools: new RecordingGateway(NAMES),
      repeats: { warnAt: 2, stopAt: 3 },
    });

    expect(end.reason).toBe("stalled");
  });

  it("answers every call of the turn it stops in", async () => {
    const model = new ScriptedModel([toolCalls(READ), toolCalls(READ, TEST, EDIT)]);
    const tools = new RecordingGateway(NAMES);
    const { end, results } = await run({ model, tools, repeats: { warnAt: 2, stopAt: 2 } });

    expect(end.reason).toBe("stalled");
    expect(results).toHaveLength(4);
    expect(tools.invoked).toHaveLength(2);
    expect(results.at(-1)).toMatchObject({ toolCallId: "e", isError: true });
  });

  it("counts a call made several times in one turn once", async () => {
    const model = new ScriptedModel([toolCalls(READ, READ, READ, READ, READ, READ), text("done")]);
    const { end, results } = await run({ model, tools: new RecordingGateway(NAMES) });

    expect(end.reason).toBe("completed");
    expect(results.some((result) => result.content.includes("[Repeated call"))).toBe(false);
  });

  it("can be switched off", async () => {
    const model = new ScriptedModel([...times(8, READ), text("done")]);
    const { end } = await run({ model, tools: new RecordingGateway(NAMES), repeats: false });

    expect(end.reason).toBe("completed");
  });
});
