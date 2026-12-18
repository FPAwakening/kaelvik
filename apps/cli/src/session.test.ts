import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadSession, saveSession, sessionPath } from "./session.js";

const home = mkdtempSync(join(tmpdir(), "kaelvik-session-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("saved sessions", () => {
  it("round-trips the conversation for the same project only", () => {
    const path = sessionPath(home, "/work/a");
    expect(sessionPath(home, "/work/b")).not.toBe(path);
    saveSession(path, "/work/a", [
      { role: "user", content: "你好" },
      { role: "user", content: "继续" },
    ]);
    expect(loadSession(path, "/work/a")).toHaveLength(2);
    // Someone else's file renamed into place does not get loaded for another project.
    expect(loadSession(path, "/work/b")).toBeUndefined();
    // No temporary file left behind, and only the owner can read it.
    expect(readdirSync(dirname(path))).toEqual([path.split(/[\\/]/).at(-1)]);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o077).toBe(0);
  });

  it("ignores missing or damaged files", () => {
    expect(loadSession(join(home, "none.json"), "/work/a")).toBeUndefined();
    const broken = join(home, "broken.json");
    writeFileSync(broken, "{not json");
    expect(loadSession(broken, "/work/a")).toBeUndefined();
    writeFileSync(broken, JSON.stringify({ workspace: "/work/a", messages: [{ role: "x" }] }));
    expect(loadSession(broken, "/work/a")).toBeUndefined();
  });
});
