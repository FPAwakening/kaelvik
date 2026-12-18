import { describe, expect, it } from "vitest";
import { fileReference, highlighted } from "./markdown.js";

describe("reply rendering", () => {
  it("highlights known languages by name or alias and escapes the code", () => {
    const html = highlighted('const a = "<b>";', "ts");
    expect(html).toContain('<span class="hljs-keyword">const</span>');
    expect(html).toContain("&lt;b&gt;");
    expect(highlighted("x", "brainfuck")).toBeUndefined();
    expect(highlighted("x", undefined)).toBeUndefined();
  });

  it("recognizes file references with optional lines", () => {
    expect(fileReference("src/order.ts:1-3")).toEqual({ path: "src/order.ts", line: "1-3" });
    expect(fileReference("README.md")).toEqual({ path: "README.md" });
    expect(fileReference("npm test")).toBeUndefined();
    expect(fileReference("../etc/passwd")).toBeUndefined();
  });
});
