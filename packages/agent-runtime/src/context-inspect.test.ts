import type { Checkpoint, Message } from "@kaelvik/engine";
import { describe, expect, it } from "vitest";
import { inspectContext } from "./context-inspect.js";

describe("local context inspector", () => {
  const tool: Message = {
    role: "tool",
    toolName: "result",
    toolCallId: "t",
    isError: false,
    content: `${"A".repeat(2000)}TAIL`,
    details: { private: "HIDDEN" },
    images: [{ mediaType: "image/png", data: "PRIVATEIMAGE" }],
  };
  const messages: Message[] = [
    { role: "user", content: "first" },
    tool,
    {
      role: "assistant",
      stopReason: "end",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      content: [
        { type: "thinking", text: "PRIVATE", source: "openai-responses", wire: { secret: "WIRE" } },
        { type: "tool_call", name: "shell_run", id: "c", arguments: { command: "SENSITIVE" } },
        { type: "text", text: "VISIBLE" },
      ],
    },
    { role: "user", continuation: true, content: "INTERNAL" },
  ];
  const cp: Checkpoint = { upTo: 4, requests: [], summary: "summary" };
  it("paginates the original visible text and omits hidden fields and synthetic messages", () => {
    expect(inspectContext(messages, cp, "1")).toContain("/context 1 2000");
    expect(inspectContext(messages, cp, "1")).not.toMatch(/TAIL|HIDDEN|PRIVATEIMAGE/);
    expect(inspectContext(messages, cp, "1 2000")).toContain("TAIL");
    expect(inspectContext(messages, cp, "2")).toContain("VISIBLE");
    expect(inspectContext(messages, cp, "2")).not.toMatch(/PRIVATE|WIRE|SENSITIVE/);
    expect(inspectContext(messages, cp, "3")).not.toContain("INTERNAL");
    expect(inspectContext(messages, undefined, "1 2000")).not.toContain("TAIL");
    expect(inspectContext([], cp, "1 2000")).not.toContain("TAIL");
  });
  it("validates input, bounds listings and escapes embedded terminal controls", () => {
    const entries = Array.from({ length: 20 }, () => ({ ...tool, content: "x\u001b[31m" }));
    const all = { ...cp, upTo: 20 };
    expect(inspectContext(entries, all, "list")).toContain("/context list 12");
    expect(inspectContext(entries, all, "list 12")).toContain("/context list 4");
    for (const query of ["0 -1", "2 99999999999999999999999", "../../1", "1 0 other"])
      expect(inspectContext(entries, all, query)).not.toContain("31m");
    expect(inspectContext(entries, all, "0")).toContain("\\u001b[31m");
  });

  it("reports known coverage gaps and omitted requests after another tool reduction", () => {
    const recovered: Checkpoint = {
      ...cp,
      unsummarizedFrom: 0,
      omittedRequests: 2,
      reduced: [1],
      receipt: {
        kind: "tools",
        from: 1,
        upTo: 2,
        omittedMessages: 0,
        omittedChars: 100,
        beforeTokens: 1000,
        afterTokens: 900,
        limit: 950,
        fallback: false,
        lossy: true,
      },
    };
    const listing = inspectContext(messages, recovered, "list");
    expect(listing).toContain("摘要输入或输出不完整");
    expect(listing).toContain("2 条旧用户原话");
    expect(inspectContext(messages, recovered, "1 2000")).toContain("TAIL");
  });

  it("pages by UTF-16 positions without splitting supplementary characters", () => {
    const value = `${"a".repeat(1999)}😀关键记录${String.fromCharCode(0xd800)}`;
    const large: Message = { ...tool, content: value };
    const first = inspectContext([large], { ...cp, upTo: 1 }, "0");
    expect(first).toContain("/context 0 1999");
    expect(first).not.toContain(String.fromCharCode(0xd83d));
    const second = inspectContext([large], { ...cp, upTo: 1 }, "0 1999");
    expect(second).toContain("😀关键记录\\ud800");
    expect(inspectContext([large], { ...cp, upTo: 1 }, "0 2000")).not.toContain("关键记录");
    expect(large.content).toBe(value);
  });

  it("retrieves the initial ceiling excerpt even without a summary or extra reduction", () => {
    const content = `${"a".repeat(25_000)}关键记录${"b".repeat(20_000)}`;
    const result: Message = { ...tool, isError: true, content };
    expect(inspectContext([result], undefined, "0 25000")).toContain("关键记录");
    expect(result.content).toBe(content);
  });
});
