import { describe, expect, it } from "vitest";
import { canonical, folded, lineDiff } from "./diff";

describe("lineDiff", () => {
  it("marks added and removed lines around common ones", () => {
    expect(lineDiff("a\nb\nc", "a\nx\nc")).toEqual([
      { kind: "same", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "added", text: "x" },
      { kind: "same", text: "c" },
    ]);
  });
  it("handles empty sides", () => {
    expect(lineDiff("", "a")).toEqual([{ kind: "added", text: "a" }]);
    expect(lineDiff("a", "")).toEqual([{ kind: "removed", text: "a" }]);
    expect(lineDiff("", "")).toEqual([]);
  });
});

describe("canonical", () => {
  it("ignores key order and undefined fields", () => {
    expect(canonical({ b: 1, a: { d: 2, c: undefined } })).toBe(canonical({ a: { d: 2 }, b: 1 }));
  });
});

describe("folded", () => {
  it("collapses unchanged runs away from changes", () => {
    const lines = lineDiff(
      Array.from({ length: 20 }, (_, n) => `l${n}`).join("\n"),
      Array.from({ length: 20 }, (_, n) => (n === 10 ? "changed" : `l${n}`)).join("\n"),
    );
    const out = folded(lines, 2);
    expect(out[0]).toEqual({ kind: "gap", count: 8 });
    expect(out.filter((line) => line.kind !== "gap" && line.kind !== "same")).toHaveLength(2);
    expect(out.at(-1)).toEqual({ kind: "gap", count: 7 });
  });
});
