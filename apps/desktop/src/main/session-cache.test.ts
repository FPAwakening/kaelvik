import type { Message } from "@kaelvik/engine";
import { describe, expect, it } from "vitest";
import { CLIPPED_PATTERN } from "../shared.js";
import { CLIP, charsOf, clipForView, Recent } from "./session-cache.js";

describe("what is kept of recent conversations", () => {
  const sized = () => new Recent<string>(10, 3, (value) => value.length);

  it("lets the least recently used go once over the budget or the count", () => {
    const kept = sized();
    kept.put("a", "aaaa");
    kept.put("b", "bbbb");
    expect(kept.get("a")).toBe("aaaa"); // a is now the most recent
    kept.put("c", "cccc"); // 12 > 10: b, the oldest, goes
    expect(kept.get("b")).toBeUndefined();
    expect(kept.get("a")).toBe("aaaa");
    expect(kept.used).toBe(8);
    kept.put("d", "d");
    kept.put("e", "e"); // four entries > 3: the oldest (c) goes
    expect(kept.size).toBe(3);
    expect(kept.get("c")).toBeUndefined();
  });

  it("does not keep what is too big on its own, and hands an entry over only once", () => {
    const kept = sized();
    kept.put("big", "x".repeat(11));
    expect(kept.size).toBe(0);
    kept.put("a", "aa");
    expect(kept.take("a")).toBe("aa");
    expect(kept.take("a")).toBeUndefined();
    expect(kept.used).toBe(0);
  });

  it("replaces an entry put again instead of counting it twice", () => {
    const kept = sized();
    kept.put("a", "aaaa");
    kept.put("a", "aaaaaa");
    expect(kept.used).toBe(6);
    expect(kept.size).toBe(1);
  });
});

describe("tool results as the window is given them", () => {
  const tool = (id: string, content: string): Message => ({
    role: "tool",
    toolCallId: id,
    toolName: "file_read",
    content,
    isError: false,
  });

  it("cuts down only long results, keeping their beginning and end and saying how much is left out", () => {
    const long = `BEGIN${"x".repeat(50_000)}END`;
    const { messages, clipped } = clipForView([
      { role: "user", content: "看看" },
      tool("short", "ok"),
      tool("long", long),
    ]);
    expect(clipped).toEqual(["long"]);
    expect(messages[1]).toEqual(tool("short", "ok"));
    const shown = messages[2]?.role === "tool" ? messages[2].content : "";
    expect(shown.length).toBeLessThan(CLIP + 100);
    expect(shown.startsWith("BEGIN")).toBe(true);
    expect(shown.endsWith("END")).toBe(true);
    expect(CLIPPED_PATTERN.test(shown)).toBe(true);
    expect(shown).toMatch(/省略了 \d+ 个字符/);
  });

  it("counts text, pictures and parts when sizing what is kept", () => {
    expect(
      charsOf([
        { role: "user", content: "abc", images: [{ mediaType: "image/png", data: "QUJD" }] },
        tool("t", "12345"),
      ]),
    ).toBe(3 + 4 + 100 + 5 + 100);
  });
});
