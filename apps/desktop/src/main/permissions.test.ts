import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PermissionStore, REMEMBERED } from "./permissions.js";

const dir = () => mkdtempSync(join(tmpdir(), "kaelvik-permissions-"));

describe("PermissionStore", () => {
  it("keeps the person's and each project's rules apart, across restarts", async () => {
    const at = dir();
    const first = new PermissionStore(join(at, "permissions.json"));
    await first.load();
    expect(
      await first.set("user", {
        rules: [{ effect: "deny", kind: "command", pattern: "rm -rf" }],
        protected: [{ pattern: "secrets/", mode: "hidden" }],
      }),
    ).toBeUndefined();
    await first.set(
      { project: "/work/a" },
      { rules: [{ effect: "ask", kind: "path", pattern: "db/" }] },
    );
    const second = new PermissionStore(join(at, "permissions.json"));
    await second.load();
    expect(second.user().protected).toEqual([{ pattern: "secrets/", mode: "hidden" }]);
    expect(second.project("/work/a").rules[0]?.pattern).toBe("db/");
    expect(second.project("/work/b").rules).toEqual([]);
  });

  it("refuses malformed rules and leaves what was saved alone", async () => {
    const store = new PermissionStore(join(dir(), "permissions.json"));
    await store.load();
    expect(
      await store.set("user", { rules: [{ effect: "sometimes", kind: "tool", pattern: "x" }] }),
    ).toMatch(/effect/);
    expect(await store.set("user", { protected: [{ pattern: "/", mode: "hidden" }] })).toMatch(
      /name a path/,
    );
    expect(store.user().rules).toEqual([]);
  });

  it("turns what 'always allow' used to remember into visible rules, and remembers new ones once", async () => {
    const at = dir();
    writeFileSync(
      join(at, "approvals.json"),
      JSON.stringify({ "/work/a": ["shell_run", "bad name!"] }),
    );
    const store = new PermissionStore(join(at, "permissions.json"), join(at, "approvals.json"));
    await store.load();
    expect(store.project("/work/a").rules).toEqual([
      { effect: "allow", kind: "tool", pattern: "shell_run", note: REMEMBERED },
    ]);
    await store.remember("/work/a", { effect: "allow", kind: "command", pattern: "npm test" });
    await store.remember("/work/a", { effect: "allow", kind: "command", pattern: "npm test" });
    await store.remember("/work/a", { effect: "deny", kind: "command", pattern: "ls" });
    expect(store.project("/work/a").rules).toHaveLength(2);
    expect(
      JSON.parse(readFileSync(join(at, "permissions.json"), "utf8")).projects["/work/a"].rules,
    ).toHaveLength(2);
  });
});
