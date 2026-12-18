import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { conversationKey } from "./org.js";

const homes: string[] = [];
const home = () => {
  const dir = mkdtempSync(join(tmpdir(), "kaelvik-org-test-"));
  homes.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("conversationKey", () => {
  it("keeps one wrapped key across runs", () => {
    const dir = home();
    const key = conversationKey(dir);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(conversationKey(dir)).toBe(key);
    expect(readFileSync(join(dir, "conversations.key"), "utf8")).not.toContain(key);
  });

  it("never replaces a wrapped key that does not open", () => {
    const dir = home();
    conversationKey(dir);
    const path = join(dir, "conversations.key");
    writeFileSync(path, "v1.corrupt.corrupt");
    expect(() => conversationKey(dir)).toThrow(/cannot be opened/);
    expect(readFileSync(path, "utf8")).toBe("v1.corrupt.corrupt");
  });
});
