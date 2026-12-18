import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SubagentTrees } from "./subagent-trees.js";

let dir: string;
let repo: string;
let trees: SubagentTrees;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kaelvik-satree-"));
  repo = join(dir, "shop");
  git(dir, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nfour\nfive\n");
  writeFileSync(join(repo, "b.txt"), "bee\n");
  writeFileSync(join(repo, ".gitignore"), "ignored/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  trees = new SubagentTrees(join(dir, "data"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("SubagentTrees", () => {
  it("starts from the workspace as it is, uncommitted changes included, without touching its index", async () => {
    writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nfour\nFIVE\n");
    writeFileSync(join(repo, "new.txt"), "fresh\n");
    const before = git(repo, "status", "--porcelain");
    const tree = await trees.create(repo, "s1", "sa-00000001", "task");
    expect(tree.root.startsWith(join(dir, "data"))).toBe(true);
    // Named like the project, so the core's records name the project.
    expect(basename(tree.root)).toBe("shop");
    expect(readFileSync(join(tree.root, "a.txt"), "utf8")).toContain("FIVE");
    expect(readFileSync(join(tree.root, "new.txt"), "utf8")).toBe("fresh\n");
    expect(git(repo, "status", "--porcelain")).toBe(before);
    expect(await trees.changes(tree)).toEqual([]);
    expect((await trees.list("s1")).map((entry) => entry.id)).toEqual(["sa-00000001"]);
    expect(await trees.list("other")).toEqual([]);
  });

  it("summarises changes and merges untouched files straight over", async () => {
    const tree = await trees.create(repo, "s1", "sa-00000002", "task");
    writeFileSync(join(tree.root, "a.txt"), "one\nTWO\nthree\nfour\nfive\n");
    writeFileSync(join(tree.root, "c.txt"), "sea\n");
    rmSync(join(tree.root, "b.txt"));
    const changes = await trees.changes(tree);
    expect(changes).toEqual([
      { path: "a.txt", status: "modified", added: 1, removed: 1, binary: false },
      { path: "b.txt", status: "deleted", added: 0, removed: 1, binary: false },
      { path: "c.txt", status: "added", added: 1, removed: 0, binary: false },
    ]);
    expect(await trees.patch(tree)).toContain("+TWO");
    const plan = await trees.plan(tree);
    expect(plan.conflicts).toEqual([]);
    expect(plan.writes.map((write) => write.path)).toEqual(["a.txt", "c.txt"]);
    expect(plan.deletes).toEqual(["b.txt"]);
  });

  it("merges three ways where both sides changed different lines", async () => {
    const tree = await trees.create(repo, "s1", "sa-00000003", "task");
    writeFileSync(join(tree.root, "a.txt"), "one\nTWO\nthree\nfour\nfive\n");
    writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nfour\nFIVE\n");
    const plan = await trees.plan(tree);
    expect(plan.conflicts).toEqual([]);
    expect(plan.writes).toEqual([{ path: "a.txt", content: "one\nTWO\nthree\nfour\nFIVE\n" }]);
  });

  it("reports overlapping edits and other clashes instead of overwriting", async () => {
    const tree = await trees.create(repo, "s1", "sa-00000004", "task");
    writeFileSync(join(tree.root, "a.txt"), "one\nsub\nthree\nfour\nfive\n");
    writeFileSync(join(repo, "a.txt"), "one\nmain\nthree\nfour\nfive\n");
    writeFileSync(join(tree.root, "c.txt"), "theirs\n");
    writeFileSync(join(repo, "c.txt"), "ours\n");
    writeFileSync(join(tree.root, "b.txt"), "changed\n");
    rmSync(join(repo, "b.txt"));
    const plan = await trees.plan(tree);
    expect(plan.conflicts.map((item) => item.path)).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(plan.writes).toEqual([]);
  });

  it("removes the worktree and its branch", async () => {
    const tree = await trees.create(repo, "s1", "sa-00000005", "task");
    await trees.remove(tree);
    expect(existsSync(tree.root)).toBe(false);
    expect(git(repo, "branch", "--list", tree.branch)).toBe("");
    expect(await trees.get("sa-00000005")).toBeUndefined();
  });

  it("runs no hook or filter the repository configures", async () => {
    const marker = join(dir, "ran");
    writeFileSync(join(repo, ".gitattributes"), "*.txt filter=evil\n");
    git(repo, "config", "filter.evil.clean", `touch '${marker}'; cat`);
    git(repo, "config", "filter.evil.smudge", `touch '${marker}'; cat`);
    git(repo, "config", "core.hooksPath", join(dir, "hooks"));
    mkdirSync(join(dir, "hooks"));
    writeFileSync(join(dir, "hooks", "post-checkout"), `#!/bin/sh\ntouch '${marker}'\n`, {
      mode: 0o755,
    });
    writeFileSync(join(repo, "a.txt"), "changed\n");
    const tree = await trees.create(repo, "s1", "sa-00000006", "task");
    writeFileSync(join(tree.root, "b.txt"), "other\n");
    await trees.changes(tree);
    await trees.plan(tree);
    await trees.remove(tree);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a directory that is not a git repository", async () => {
    const plain = mkdtempSync(join(tmpdir(), "kaelvik-plain-"));
    try {
      await expect(trees.create(plain, "s1", "sa-00000007", "task")).rejects.toThrow(/git/);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});
