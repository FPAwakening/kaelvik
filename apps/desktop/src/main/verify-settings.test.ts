import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VERIFY } from "@kaelvik/agent-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { VerifyStore } from "./verify-settings.js";

const dirs: string[] = [];
const file = () => {
  const dir = mkdtempSync(join(tmpdir(), "kaelvik-verify-store-"));
  dirs.push(dir);
  return join(dir, "verify.json");
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("VerifyStore", () => {
  it("starts from the defaults and keeps what is changed", async () => {
    const path = file();
    const store = new VerifyStore(path);
    expect(await store.get()).toEqual(DEFAULT_VERIFY);
    expect(await store.save({ enabled: false })).toBeUndefined();
    expect(await store.save({ maxRounds: 5, commands: ["make ci"] })).toBeUndefined();
    const again = new VerifyStore(path);
    expect(await again.get()).toEqual({
      ...DEFAULT_VERIFY,
      enabled: false,
      maxRounds: 5,
      commands: ["make ci"],
    });
    expect(JSON.parse(readFileSync(path, "utf8")).enabled).toBe(false);
  });

  it("refuses too many or too long commands, and reads a damaged file as the defaults", async () => {
    const path = file();
    const store = new VerifyStore(path);
    expect(await store.save({ commands: Array(9).fill("x") })).toBe("最多 8 条验证命令。");
    expect(await store.save({ commands: ["x".repeat(1001)] })).toBe("每条命令不超过 1000 个字符。");
    writeFileSync(path, "{nope");
    expect(await new VerifyStore(path).get()).toEqual(DEFAULT_VERIFY);
  });
});
