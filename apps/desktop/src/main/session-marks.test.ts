import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { conversationMarkdown, SessionMarks } from "./session-marks.js";

describe("session marks", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kaelvik-marks-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("renames, pins and archives, and keeps it across restarts", async () => {
    const marks = new SessionMarks(join(dir, "marks.json"));
    await marks.set("a", { title: "  修复   库存 ", pinned: true });
    await marks.set("a", { archived: true });
    expect(await new SessionMarks(join(dir, "marks.json")).all()).toEqual({
      a: { title: "修复 库存", pinned: true, archived: true },
    });
  });

  it("drops a mark once nothing is left in it, and ignores what is not understood", async () => {
    const marks = new SessionMarks(join(dir, "marks.json"));
    await marks.set("a", { pinned: true, evil: "x" });
    await marks.set("a", { pinned: false, title: "" });
    expect(await marks.all()).toEqual({});
  });

  it("keeps a meeting review on reopen without accepting it in editable marks", async () => {
    const file = join(dir, "marks.json");
    const marks = new SessionMarks(file);
    await marks.reviewed("a", "discarded");
    await marks.set("a", { meetingReview: "merged", pinned: true });
    expect((await new SessionMarks(file).all()).a).toEqual({
      meetingReview: "discarded",
      pinned: true,
    });
  });
});

describe("conversation export", () => {
  it("writes what was asked, answered and done, without attachments' content", () => {
    const text = conversationMarkdown(
      "改库存",
      [
        {
          role: "user",
          content: '看看这个\n\n<attached-file name="a.ts">\nsecret body\n</attached-file>',
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: "我先读文件。" },
            { type: "tool_call", id: "1", name: "file_read", arguments: { path: "a.ts" } },
          ],
          stopReason: "tool_calls",
          usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
        },
        {
          role: "tool",
          toolCallId: "1",
          toolName: "file_read",
          content: "```x```",
          isError: false,
        },
      ],
      new Date(0),
    );
    expect(text).toMatch(/^# 改库存/);
    expect(text).toContain("（附件：a.ts）");
    expect(text).not.toContain("secret body");
    expect(text).toContain('- file_read {"path":"a.ts"}');
    expect(text).toContain("````\n```x```\n````");
  });

  it("carries the exporter's mark, visibly and in the fingerprint comment", () => {
    const text = conversationMarkdown("改库存", [], new Date(0), {
      by: "Alice (alice)",
      id: "abc-123",
    });
    expect(text).toContain("<!-- kaelvik-export id=abc-123 by=Alice (alice) at=1970-01-01");
    expect(text).toContain("Alice (alice)");
    expect(text).toContain("abc-123");
  });

  it("writes no attribution when nobody is signed in, but still marks the export", () => {
    const text = conversationMarkdown("t", [], new Date(0), { id: "x" });
    expect(text).toContain("<!-- kaelvik-export id=x at=1970-01-01");
    expect(text).not.toContain("by=");
  });
});
