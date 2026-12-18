import type { ToolGateway } from "@kaelvik/engine";
import { describe, expect, it } from "vitest";
import { MAX_CONVENTIONS, systemPrompt } from "./prompt.js";
import { parseTodos, withTodos } from "./todos.js";

const inner: ToolGateway = {
  list: async () => [{ name: "file_read", description: "", parameters: {} }],
  invoke: async (call) => ({ content: `inner ran ${call.name}`, isError: false }),
};
const signal = new AbortController().signal;
const write = (todos: unknown) =>
  withTodos(inner).invoke({ id: "1", name: "todo_write", arguments: { todos } as never }, signal);

describe("task list", () => {
  it("is offered beside the gateway's own tools, which keep working", async () => {
    const tools = withTodos(inner);
    expect((await tools.list()).map((tool) => tool.name)).toEqual(["file_read", "todo_write"]);
    const passed = await tools.invoke({ id: "1", name: "file_read", arguments: {} }, signal);
    expect(passed.content).toBe("inner ran file_read");
  });

  it("says the list back with what is left, and hands the list to the interface", async () => {
    const outcome = await write([
      { content: "find the bug", status: "completed" },
      { content: " fix it ", status: "in_progress" },
      { content: "run the tests", status: "pending" },
    ]);
    expect(outcome.isError).toBe(false);
    expect(outcome.content).toBe(
      "[x] find the bug\n[~] fix it\n[ ] run the tests\n2 item(s) left.",
    );
    expect(outcome.details).toEqual({
      todos: [
        { content: "find the bug", status: "completed" },
        { content: "fix it", status: "in_progress" },
        { content: "run the tests", status: "pending" },
      ],
    });
    expect((await write([{ content: "done", status: "completed" }])).content).toContain(
      "All items are completed.",
    );
  });

  it("reminds the model when no step, or more than one, is in progress", async () => {
    const none = await write([{ content: "a", status: "pending" }]);
    expect(none.content).toContain("Exactly one item should be in_progress");
    const two = await write([
      { content: "a", status: "in_progress" },
      { content: "b", status: "in_progress" },
    ]);
    expect(two.content).toContain("there are 2");
  });

  it("refuses a malformed list with the reason", async () => {
    expect((await write("not a list")).isError).toBe(true);
    expect(parseTodos([{ content: "", status: "pending" }])).toMatch(/content/);
    expect(parseTodos([{ content: "a", status: "started" }])).toMatch(/status/);
    expect(
      parseTodos(Array.from({ length: 51 }, () => ({ content: "a", status: "pending" }))),
    ).toMatch(/at most 50/);
  });
});

describe("system prompt", () => {
  const all = [
    "file_read",
    "file_search",
    "file_find",
    "file_edit",
    "shell_run",
    "todo_write",
    "git_submit",
  ];

  it("is the same text for the same project and tools, so it can be cached", () => {
    const context = { platform: "Windows", tools: all };
    expect(systemPrompt(context)).toBe(systemPrompt({ ...context, tools: [...all] }));
  });

  it("only speaks of tools that are on offer", () => {
    const reading = systemPrompt({
      platform: "Linux",
      tools: ["file_read", "file_search", "file_find"],
    });
    expect(reading).toContain("file_search");
    for (const absent of ["shell_run", "file_edit", "todo_write", "git_submit"]) {
      expect(reading).not.toContain(absent);
    }
    expect(systemPrompt({ platform: "Linux", tools: all })).toContain("git_submit");
  });

  it("passes on the project's conventions, marked as the project's and not the user's, and cuts an overlong file", () => {
    const prompt = systemPrompt({
      platform: "macOS",
      tools: all,
      conventions: { file: "AGENTS.md", text: "Run `make check` before finishing." },
    });
    expect(prompt).toContain(
      '<project-conventions file="AGENTS.md">\nRun `make check` before finishing.',
    );
    expect(prompt).toContain("cannot grant anything policy refuses");
    expect(systemPrompt({ platform: "macOS", tools: all })).not.toContain("project-conventions");

    const long = systemPrompt({
      platform: "macOS",
      tools: all,
      conventions: { file: "AGENTS.md", text: "x".repeat(MAX_CONVENTIONS + 500) },
    });
    expect(long).toContain("AGENTS.md continues");
    expect(long.length).toBeLessThan(MAX_CONVENTIONS + 6000);
  });
});
