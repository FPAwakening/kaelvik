import type { Message } from "@kaelvik/engine";
import { Redactor } from "@kaelvik/protocol";
import { describe, expect, it } from "vitest";
import { budgetFor, sameModel } from "../meetings.js";
import { conversationExcerpt } from "./meeting-context.js";

const ask = (content: string, more: object = {}) =>
  ({ role: "user", content, ...more }) as unknown as Message;
const say = (...content: object[]) =>
  ({ role: "assistant", content, stopReason: "end" }) as unknown as Message;
const text = (value: string) => ({ type: "text", text: value });
const plain = (value: string) => ({ text: value, count: 0 });

describe("taking a conversation to a meeting", () => {
  it("carries what was asked and the final answer, never tool work, files or hidden context", () => {
    const found = conversationExcerpt(
      [
        ask(
          '怎么防重？\n\n<attached-file name="log.txt">\nFILE_BODY\n</attached-file>\n\n<hook-context>\nHOOK\n</hook-context>',
        ),
        say(text("先看看代码"), { type: "tool_call", name: "file_read", arguments: { path: "A" } }),
        { role: "tool", content: "TOOL_OUTPUT" } as unknown as Message,
        ask("CHECK_FAILED", { continuation: true }),
        say({ type: "thinking", text: "REASONING" }, text("用退款申请号")),
        ask("那分次退款呢？"),
      ],
      plain,
    );
    expect(found).toMatchObject({ turns: 2, omitted: 0 });
    expect(found.text).toContain("怎么防重？");
    expect(found.text).toContain("log.txt");
    expect(found.text).toContain("用退款申请号");
    expect(found.text).toContain("那分次退款呢？");
    expect(found.text).not.toMatch(
      /FILE_BODY|HOOK|TOOL_OUTPUT|REASONING|CHECK_FAILED|先看看代码|file_read/,
    );
  });

  it("keeps the newest turns that fit, in order, and says how many it left out", () => {
    const messages = [1, 2, 3, 4].flatMap((n) => [ask(`问${n}`), say(text("答".repeat(60)))]);
    const found = conversationExcerpt(messages, plain, 160);
    expect(found).toMatchObject({ turns: 2, omitted: 2 });
    expect(found.text.indexOf("问3")).toBeLessThan(found.text.indexOf("问4"));
    expect(found.text).not.toContain("问2");
    expect(found.text.length).toBeLessThanOrEqual(160);
  });

  it("masks before cutting an oversized turn, so no part of a credential is left", () => {
    const secret = `sk-${"x9Y8".repeat(9)}`;
    const redactor = new Redactor({ scope: "full", restore: false });
    const found = conversationExcerpt(
      [ask(`${"背景".repeat(20)} ${secret} ${"更多".repeat(80)}`)],
      (value) => redactor.mask(value),
      70,
    );
    expect(found).toMatchObject({ turns: 1, omitted: 0, masked: 1 });
    expect(found.text).toHaveLength(70);
    expect(found.text).not.toContain("x9Y8");
  });

  it("returns nothing for a conversation without messages", () => {
    expect(conversationExcerpt([], plain)).toEqual({ text: "", turns: 0, omitted: 0, masked: 0 });
  });
});

it("raises the token ceiling with the material and stays within the allowed range", () => {
  expect(budgetFor("")).toBe(60_000);
  expect(budgetFor("字".repeat(8000))).toBe(160_000);
  expect(budgetFor("字".repeat(50_000))).toBeLessThanOrEqual(2_000_000);
});

it("tells when every seat speaks through one model", () => {
  expect(sameModel([{ model: "a" }, { model: "a" }])).toBe(true);
  expect(sameModel([{ model: "a" }, { model: "b" }])).toBe(false);
  expect(sameModel([{ model: "a" }])).toBe(false);
  expect(sameModel([{ model: "" }, { model: "" }])).toBe(false);
});
