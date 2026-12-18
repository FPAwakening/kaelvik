import type { ToolCall, ToolGateway } from "@kaelvik/engine";
import { describe, expect, it } from "vitest";
import { withMemory } from "./memory.js";

const signal = () => new AbortController().signal;
const remember = (tools: ToolGateway, text: string) =>
  tools.invoke({ id: "1", name: "remember", arguments: { text } }, signal());

function fake(content: string | undefined): { tools: ToolGateway; calls: ToolCall[] } {
  const calls: ToolCall[] = [];
  return {
    calls,
    tools: withMemory(
      {
        list: async () =>
          ["file_read", "file_edit", "file_write"].map((name) => ({
            name,
            description: "",
            parameters: {},
          })),
        invoke: async (call) => {
          calls.push(call);
          if (call.name === "file_read" && content === undefined) {
            return { content: "no such file", isError: true };
          }
          if (call.name === "file_read") {
            return {
              content: `[.kaelvik/AGENTS.md#abcd1234]\n${content}`,
              isError: false,
            };
          }
          return { content: "ok", isError: false };
        },
      },
      ".kaelvik/AGENTS.md",
    ),
  };
}

describe("remember", () => {
  it("is offered only where files can be edited, and takes one line", async () => {
    const { tools } = fake(undefined);
    expect((await tools.list()).map((tool) => tool.name)).toContain("remember");
    expect((await remember(tools, "two\nlines")).isError).toBe(true);
    const bare = withMemory(
      { list: async () => [], invoke: async () => ({ content: "", isError: false }) },
      "x",
    );
    expect((await bare.list()).map((tool) => tool.name)).not.toContain("remember");
  });

  it("creates the instructions file when there is none", async () => {
    const { tools, calls } = fake(undefined);
    await remember(tools, "tests run with pnpm test");
    const write = calls.find((call) => call.name === "file_write");
    expect(write?.arguments.content).toContain("## Memory\n- tests run with pnpm test");
  });

  it("appends to an existing file under its version tag", async () => {
    const { tools, calls } = fake("1: # 项目约定\n2: ## Memory\n3: - earlier");
    await remember(tools, "build with pnpm build");
    const edit = calls.find((call) => call.name === "file_edit");
    expect(edit?.arguments.tag).toBe("abcd1234");
    expect(edit?.arguments.edits).toEqual([
      { start_line: 4, end_line: 3, content: "- build with pnpm build\n" },
    ]);
  });

  it("adds the heading to a file that lacks it", async () => {
    const { tools, calls } = fake("1: # 项目约定\n2: use pnpm");
    await remember(tools, "npm is blocked");
    const edit = calls.find((call) => call.name === "file_edit");
    expect(edit?.arguments.edits).toEqual([
      { start_line: 3, end_line: 2, content: "\n## Memory\n- npm is blocked\n" },
    ]);
  });
});
