import { describe, expect, it } from "vitest";
import { fuzzyMatch } from "./fuzzy.js";

describe("the settings filter", () => {
  const text = "网络白名单 network allowlist 浏览器 proxy";

  it("finds substrings and in-word subsequences, in any letter case", () => {
    expect(fuzzyMatch(text, "allow")).toBe(true);
    expect(fuzzyMatch(text, "NTWRK")).toBe(true);
    expect(fuzzyMatch(text, "白单")).toBe(true);
    expect(fuzzyMatch(text, "prxy")).toBe(true);
  });

  it("needs every token, and never stitches a match across words", () => {
    expect(fuzzyMatch(text, "网络 proxy")).toBe(true);
    expect(fuzzyMatch(text, "网络 model")).toBe(false);
    expect(fuzzyMatch(text, "kp")).toBe(false);
    expect(fuzzyMatch(text, "单网")).toBe(false);
  });

  it("matches everything on an empty query", () => {
    expect(fuzzyMatch(text, "  ")).toBe(true);
  });
});
