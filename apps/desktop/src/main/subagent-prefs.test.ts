import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SUBAGENT_DEFAULTS, SubagentPrefsStore, subagentLimit } from "./subagent-prefs.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("subagent preferences", () => {
  it("default to offering writable subagents, three at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kaelvik-prefs-"));
    dirs.push(dir);
    expect(await new SubagentPrefsStore(join(dir, "p.json")).load()).toEqual(SUBAGENT_DEFAULTS);
  });

  it("keep what was saved, within bounds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kaelvik-prefs-"));
    dirs.push(dir);
    const file = join(dir, "p.json");
    const store = new SubagentPrefsStore(file);
    await store.load();
    expect(await store.save({ writable: false, max: 99 })).toEqual({ writable: false, max: 8 });
    expect(await new SubagentPrefsStore(file).load()).toEqual({ writable: false, max: 8 });
    writeFileSync(file, JSON.stringify({ writable: "yes", max: -2 }));
    expect(await new SubagentPrefsStore(file).load()).toEqual({ writable: true, max: 3 });
    expect(subagentLimit("2")).toBe(2);
    expect(subagentLimit(0)).toBe(3);
  });
});
