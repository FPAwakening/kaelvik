import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git, Worktrees } from "./worktrees.js";

describe("worktrees", () => {
  let dir: string;
  let repo: string;
  let store: Worktrees;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "kaelvik-wt-"));
    repo = join(dir, "repo");
    await git(dir, ["init", "-q", "-b", "main", repo]);
    await git(repo, ["config", "user.email", "t@example.com"]);
    await git(repo, ["config", "user.name", "t"]);
    await git(repo, ["config", "core.autocrlf", "false"]);
    writeFileSync(join(repo, "a.txt"), "one\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-q", "-m", "init"]);
    store = new Worktrees(join(dir, "data"));
  });
  afterEach(async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        return;
      } catch (error) {
        if (attempt === 9) throw error;
        await delay(100);
      }
    }
  });

  it("branches a worktree outside the project and finds it again", async () => {
    const entry = await store.create(repo, "1234abcd-ef");
    expect(entry.branch).toBe("kaelvik/1234abcd");
    expect(entry.path.startsWith(join(dir, "data"))).toBe(true);
    expect(readFileSync(join(entry.path, "a.txt"), "utf8")).toBe("one\n");
    expect((await new Worktrees(join(dir, "data")).of("1234abcd-ef"))?.path).toBe(entry.path);
  });

  it("applies edits and new files to the project, and leaves it alone on a conflict", async () => {
    const entry = await store.create(repo, "s1");
    writeFileSync(join(entry.path, "a.txt"), "two\n");
    writeFileSync(join(entry.path, "b.txt"), "new\n");
    const { files } = await store.apply(entry);
    expect(files.sort()).toEqual(["a.txt", "b.txt"]);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("two\n");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("new\n");

    const other = await store.create(repo, "s2");
    writeFileSync(join(other.path, "a.txt"), "three\n");
    writeFileSync(join(repo, "a.txt"), "mine\n");
    await expect(store.apply(other)).rejects.toThrow(/冲突/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("mine\n");
  });

  it("never runs what the repository's configuration names", async () => {
    // The repository is agent-writable: a hooks path or a fsmonitor command in
    // its config must not execute when the app uses git for its own work.
    const marker = join(dir, "hook-ran");
    const hooks = join(dir, "hooks");
    await git(repo, ["config", "core.hooksPath", hooks]);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(hooks, { recursive: true });
    const hook = join(hooks, "post-checkout");
    writeFileSync(hook, `#!/bin/sh\necho x > "${marker}"\n`);
    const entry = await store.create(repo, "guarded");
    expect(entry.path !== "").toBe(true);
    const { existsSync } = await import("node:fs");
    expect(existsSync(marker)).toBe(false);
  });

  it("removes the worktree and its branch", async () => {
    const entry = await store.create(repo, "s3");
    await store.remove(entry);
    expect(await store.of("s3")).toBeUndefined();
    expect(await git(repo, ["branch", "--list", entry.branch])).toBe("");
  });

  it("explains when the project is not a repository", async () => {
    await expect(store.create(dir, "x")).rejects.toThrow(/不是 git 仓库/);
  });
});
