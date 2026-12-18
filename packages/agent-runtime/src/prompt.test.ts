import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { environmentPrompt, gitBranch, systemPrompt } from "./prompt.js";

const project = () => mkdtempSync(join(tmpdir(), "kaelvik-prompt-"));

describe("gitBranch", () => {
  it("reads the branch from .git without running git", () => {
    const root = project();
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/feature/login\n");
    expect(gitBranch(root)).toBe("feature/login");
  });

  it("shows a detached head as its short commit and follows a worktree's pointer", () => {
    const root = project();
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "HEAD"), `${"a1b2c3d4".repeat(5)}\n`);
    expect(gitBranch(root)).toBe("a1b2c3d4");

    const tree = project();
    const gitDir = join(root, ".git", "worktrees", "side");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/side\n");
    writeFileSync(join(tree, ".git"), `gitdir: ${gitDir}\n`);
    expect(gitBranch(tree)).toBe("side");
  });

  it("is undefined outside a repository or when HEAD does not read as expected", () => {
    const root = project();
    expect(gitBranch(root)).toBeUndefined();
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "HEAD"), "something else\n");
    expect(gitBranch(root)).toBeUndefined();
  });
});

describe("environmentPrompt", () => {
  it("gives the date in the stated zone, to the day, and the branch when there is one", () => {
    const root = project();
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    // 23:30 UTC is already the next day in Shanghai.
    const now = new Date("2026-03-04T23:30:00Z");
    expect(environmentPrompt({ root, now, timeZone: "Asia/Shanghai" })).toBe(
      "\n\n# Environment\n- Today's date: 2026-03-05 (Asia/Shanghai)\n- Git branch at the start of this run: main",
    );
    expect(environmentPrompt({ root, now, timeZone: "UTC" })).toContain("2026-03-04 (UTC)");
  });

  it("leaves the branch out where there is none, and never changes the standing instructions", () => {
    const root = project();
    const section = environmentPrompt({ root, now: new Date("2026-03-04T10:00:00Z") });
    expect(section).not.toContain("Git branch");
    // The part every request shares must not carry anything that varies by day.
    const standing = systemPrompt({ platform: "Linux", tools: ["file_read"] });
    expect(standing).not.toContain("Today's date");
    expect(standing).not.toMatch(/\b20\d\d-\d\d-\d\d\b/);
  });
});
