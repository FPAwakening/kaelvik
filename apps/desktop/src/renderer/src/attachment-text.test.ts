import { describe, expect, it, vi } from "vitest";
import { MAX_SPREADSHEET_BYTES } from "../../attachment-limits.js";
import { attachmentsFrom, extractSpreadsheet } from "../../main/attachments.js";
import {
  excerptAttachment,
  findText,
  isSpreadsheet,
  openText,
  PAGE_BYTES,
  readPage,
  spreadsheetSource,
} from "./attachment-text.js";

describe("spreadsheet attachments", () => {
  it("only sends dropped bytes to the parser and returns searchable UTF-8 text", async () => {
    const file = new File(["binary\0data"], "产品进货台账-字段取值逻辑.XLS");
    expect(isSpreadsheet(file)).toBe(true);
    expect(isSpreadsheet(new File([], "账单.xlsx"))).toBe(true);
    expect(isSpreadsheet(new File([], "账单.xls.exe"))).toBe(false);
    const text = `=== 明细 ===\n${"A1\t货号\n".repeat(40_000)}B1\t合计金额`;
    const parse = vi.fn(async () => ({ text }));
    const source = await spreadsheetSource(file, parse);
    expect(parse).toHaveBeenCalledWith(await file.arrayBuffer());
    if ("error" in source) throw new Error(source.error);
    const page = await openText(source);
    if (!page || typeof page === "string") throw new Error("expected a page");
    expect(page.text).toContain("明细");
    const hit = await findText(source, "合计金额", 0, new AbortController().signal);
    if (!hit) throw new Error("expected a hit");
    const selected = excerptAttachment(source.name, hit);
    expect(selected).toMatchObject({
      name: file.name,
      text: expect.stringMatching(/^\[Partial spreadsheet text: bytes [^\]]+\]\n/),
    });
    expect(JSON.stringify(selected)).not.toMatch(/binary|明细/);
  });

  it("rejects paths and oversized files before invoking the parser", async () => {
    expect(await extractSpreadsheet("unused", "/tmp/ledger.xls")).toEqual({ error: "invalid" });
    const file = new File([], "large.xls");
    Object.defineProperty(file, "size", { value: MAX_SPREADSHEET_BYTES + 1 });
    const parse = vi.fn();
    expect(await spreadsheetSource(file, parse)).toEqual({ error: "limit" });
    expect(parse).not.toHaveBeenCalled();
  });
});

describe("text attachments", () => {
  it("decodes GBK text and full-width punctuation even for small attachments", async () => {
    const data = Buffer.from("d6d0cec4a3aca1a3a3a1a3bfa1bea1bfa3a4", "hex");
    expect(await openText(new File([data], "cn.txt"))).toBe("中文，。！？【】￥");
  });

  it("recognizes a Chinese log after an ASCII header and aligns the tail inside a GBK pair", async () => {
    const line = Buffer.from("b5daa3b3d0d0a3bab9cad5cfa3acb8b4cebba1a3", "hex");
    const file = new File(
      ["0".repeat(1_000_000), "\n", line, "Z".repeat(PAGE_BYTES - line.length + 1)],
      "cn.log",
    );
    const part = await openText(file);
    if (!part || typeof part === "string") throw new Error("expected a page");
    expect(part.encoding).toBe("gb18030");
    expect(part.text.startsWith("３行：故障，复位。")).toBe(true);
    expect(part.text).not.toContain("�");
    expect(part.end).toBe(file.size);
  });

  it("preserves GB18030 2- and 4-byte characters and punctuation over successive pages", async () => {
    const phrase = Buffer.from("95328236a3acb9cad5cf9439fc36", "hex");
    const content = Buffer.concat(Array(30000).fill(phrase));
    const file = new File(["a", content], "mixed.txt");
    const part = await openText(file);
    if (!part || typeof part === "string") throw new Error("expected a page");
    let result = part.text;
    let offset = part.end;
    while (offset < file.size) {
      const page = await readPage(file, offset, part.encoding, { aligned: true });
      if (!page) throw new Error("expected readable page");
      expect(page.start).toBe(offset);
      expect(page.end).toBeGreaterThan(offset);
      result += page.text;
      offset = page.end;
    }
    expect(result).toBe(`a${"𠀀，故障😀".repeat(30000)}`);
  });

  it("searches decoded GBK at a block split, never its ASCII trail bytes", async () => {
    const keyword = Buffer.from("b6a9b5a5a3acd2ecb3a3a3a1", "hex");
    const file = new File(
      ["a".repeat(512 * 1024 - 1), keyword, Buffer.from("8140", "hex"), keyword, "z".repeat(40000)],
      "gb.log",
    );
    const signal = new AbortController().signal;
    const first = await findText(file, "订单，异常！", 0, signal, "gb18030");
    expect(first?.match?.at).toBe(512 * 1024 - 1);
    expect(first?.text.slice(first.match?.index)).toMatch(/^订单，异常！丂订单，异常！/);
    const next = await findText(file, "订单，异常！", first?.match?.next ?? 0, signal, "gb18030");
    expect(next?.match?.at).toBe(512 * 1024 - 1 + keyword.length + 2);
    expect(await findText(file, "@", 0, signal, "gb18030")).toBeNull();
  });

  it.each(["utf-16le", "utf-16be"] as const)(
    "reads BOM-marked %s without splitting emoji",
    async (encoding) => {
      const text = `${"字".repeat(PAGE_BYTES / 2 - 2)}😀【断点】${"结尾。".repeat(80000)}`;
      const bytes = Buffer.from(`\ufeff${text}`, "utf16le");
      if (encoding === "utf-16be") bytes.swap16();
      const file = new File([bytes], "unicode.txt");
      const part = await openText(file);
      if (!part || typeof part === "string") throw new Error("expected a page");
      expect(part.encoding).toBe(encoding);
      expect(part.text).toBe(text.slice(0, PAGE_BYTES / 2));
      const match = await findText(file, "😀【断点】", 0, new AbortController().signal, encoding);
      expect(match?.match?.at).toBe(PAGE_BYTES - 2);
      expect(match?.text.slice(match.match?.index)).toMatch(/^😀【断点】/);
      expect(match?.match?.next).toBe(PAGE_BYTES + 2);
    },
  );
  it("counts characters, not bytes, and rejects binary data", async () => {
    const text = "界".repeat(200_000);
    expect(await openText(new File([text], "note.txt"))).toBe(text);
    expect(await openText(new File(["abc\0", text], "x.bin"))).toBeNull();
  });

  it("only probes the start and reads the tail of a large log, with no File on IPC", async () => {
    const file = new File(["start", "文".repeat(500_000), "end"], "app.LOG.1");
    const slice = vi.spyOn(file, "slice");
    const part = await openText(file);
    if (!part || typeof part === "string") throw new Error("expected excerpt");
    expect(slice.mock.calls.map(([start, end]) => [start, end])).toEqual([
      [0, 8192],
      [file.size - PAGE_BYTES, file.size + 3],
    ]);
    expect(part.text).toMatch(/^文+end$/);
    const item = excerptAttachment(file.name, part);
    expect(attachmentsFrom([item])).toEqual([item]);
    expect(JSON.stringify(item)).not.toMatch(/start|"file":/);
  });

  it("can page through UTF-8 text without losing or duplicating characters", async () => {
    const text = "a界🪵b".repeat(26_000) + "z".repeat(100_000);
    const file = new File([text], "file.txt");
    let part = await openText(file);
    let result = "";
    while (part && typeof part !== "string") {
      result += part.text;
      if (part.end >= file.size) break;
      part = await readPage(file, part.end);
    }
    expect(result).toBe(text);
  });

  it("uses offsets beyond 4 GiB without materializing the file", async () => {
    const size = 2 ** 32 + 543_210;
    const file = new File([], "server.log");
    Object.defineProperty(file, "size", { value: size });
    vi.spyOn(file, "slice").mockImplementation((start = 0, end = size) => {
      const count = Math.min(end, size) - start;
      if (count > PAGE_BYTES + 3) throw new Error("oversized read");
      return new Blob(["x".repeat(count - 3), end >= size ? "END" : "abc"]);
    });
    const part = await openText(file);
    expect(part).toMatchObject({
      start: size - PAGE_BYTES,
      end: size,
      text: expect.stringMatching(/END$/),
    });
  });

  it("finds literal matches across block boundaries, searches again and can abort", async () => {
    const value = "异常[.*]";
    const file = new File(
      ["a".repeat(512 * 1024 - 1), value, " middle ", value, "b".repeat(50_000)],
      "a.log",
    );
    const controller = new AbortController();
    const first = await findText(file, value, 0, controller.signal);
    expect(first?.match?.at).toBe(512 * 1024 - 1);
    expect(first?.text.slice(first?.match?.index)).toMatch(/^异常\[\.\*\]/);
    const next = await findText(file, value, 512 * 1024, controller.signal);
    expect(next?.match?.at).toBeGreaterThan(512 * 1024);
    expect(await findText(file, "no match", 0, controller.signal)).toBeNull();
    controller.abort();
    await expect(findText(file, value, 0, controller.signal)).rejects.toThrow();
  });
});
