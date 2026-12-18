import { describe, expect, it } from "vitest";
import {
  commentsMessage,
  discardReview,
  editComment,
  type LineComment,
  reviewFor,
  sendReview,
  withComment,
} from "./reviewComments.js";

const at = (
  path: string,
  line: number,
  text: string,
  side: "new" | "old" = "new",
): LineComment => ({
  snapshot: "abc",
  path,
  side,
  line,
  code: `line ${line}`,
  text,
});

describe("review line comments", () => {
  it("keeps the same line independent across snapshots and sessions", () => {
    const first = at("a.ts", 1, "original");
    const second = { ...first, snapshot: "def", text: "updated" };
    editComment("A", first, "save");
    editComment("A", second, "save");
    editComment("B", first, "edit");
    expect(reviewFor("A").comments).toEqual([first, second]);
    expect(reviewFor("B").comments).toEqual([]);
    expect([...reviewFor("B").drafts.values()]).toEqual([first]);
    editComment("A", { ...second, text: "" }, "save");
    expect(reviewFor("A").comments).toEqual([first]);
    discardReview("A");
    discardReview("B");
    expect(reviewFor("B").drafts.size).toBe(0);
  });

  it("keeps rejected sends and only clears the acknowledged version", async () => {
    const first = at("a.ts", 1, "original");
    const edited = { ...first, text: "updated" };
    editComment("A", first, "save");
    const batch = reviewFor("A").comments;
    expect(await sendReview("A", batch, async () => false)).toBe(false);
    expect(reviewFor("A").status).toBe("failed");
    expect(reviewFor("A").comments).toEqual([first]);
    const pending = sendReview("A", batch, async () => true);
    expect(reviewFor("A").status).toBe("sending");
    editComment("A", edited, "save");
    expect(await pending).toBe(false);
    expect(reviewFor("A").comments).toEqual([edited]);
    expect(await sendReview("A", reviewFor("A").comments, async () => true)).toBe(true);
    expect(reviewFor("A").comments).toEqual([]);
  });

  it("keeps one comment per line, in file and line order, and drops an emptied one", () => {
    let list = withComment([], at("b.ts", 3, "x"));
    list = withComment(list, at("a.ts", 9, "y"));
    list = withComment(list, at("a.ts", 2, "z"));
    expect(list.map((c) => `${c.path}:${c.line}`)).toEqual(["a.ts:2", "a.ts:9", "b.ts:3"]);
    list = withComment(list, at("a.ts", 9, "  replaced  "));
    expect(list.find((c) => c.line === 9)?.text).toBe("replaced");
    // The same number on the other side is another line.
    list = withComment(list, at("a.ts", 9, "old side", "old"));
    expect(list.length).toBe(4);
    list = withComment(list, at("b.ts", 3, " "));
    expect(list.map((c) => `${c.path}:${c.line}`)).toEqual(["a.ts:2", "a.ts:9", "a.ts:9"]);
  });

  it("writes a message the agent can work through by number", () => {
    const text = commentsMessage([
      at("src/a.ts", 4, "这里要处理空数组"),
      { ...at("src/b.ts", 7, "别删这行\n它被别处用到", "old"), code: "" },
    ]);
    expect(text).toContain("2 条行评论");
    expect(text).toContain("1. `src/a.ts 第 4 行`");
    expect(text).toContain("`#abc`");
    expect(text).toContain("   > line 4");
    expect(text).toContain("2. `src/b.ts 第 7 行（删除前）`");
    expect(text).toContain("（空行）");
    expect(text).toContain("别删这行\n   它被别处用到");
  });
});
