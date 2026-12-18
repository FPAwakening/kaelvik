import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Message } from "@kaelvik/engine";
import { REDACTED, WITHHELD } from "@kaelvik/protocol";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildHandoff,
  HandoffError,
  packWork,
  parseHandoff,
  redactMessages,
  repositoryOf,
  secretsInDiff,
  unpackWork,
} from "./handoff.js";

const SECRET = `ghp_${"Zx12".repeat(9)}`;
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();
}

function put(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** An origin with one pushed commit, and two clones of it: the giver's and the receiver's. */
function repos() {
  const root = mkdtempSync(join(tmpdir(), "kaelvik-handoff-test-"));
  roots.push(root);
  const origin = join(root, "acme", "shop.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare", "-b", "main");
  const seed = join(root, "seed");
  git(root, "clone", "-q", origin, seed);
  put(seed, { "src/app.ts": "export const a = 1;\n", "README.md": "# shop\n" });
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "base");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const giver = join(root, "giver");
  const receiver = join(root, "receiver");
  git(root, "clone", "-q", origin, giver);
  git(root, "clone", "-q", origin, receiver);
  // The test compares file bytes; a Windows host's autocrlf is not what is tested here.
  git(giver, "config", "core.autocrlf", "false");
  git(receiver, "config", "core.autocrlf", "false");
  return { root, origin, giver, receiver };
}

describe("redactMessages", () => {
  it("masks secrets, empties protected calls with their results, and leaves pictures and host details behind", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: `use ${SECRET}`,
        images: [{ mediaType: "image/png", data: "AAAA" }],
      },
      {
        role: "assistant",
        stopReason: "tool_calls",
        usage: { input: 1, output: 1 } as never,
        content: [
          { type: "text", text: "looking" },
          { type: "tool_call", id: "a", name: "file_read", arguments: { path: ".env" } },
          { type: "tool_call", id: "b", name: "file_read", arguments: { path: "src/app.ts" } },
          {
            type: "tool_call",
            id: "c",
            name: "file_read",
            arguments: {},
            invalidArguments: '{"path":".e',
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "a",
        toolName: "file_read",
        content: "DB_PASSWORD=hunter2",
        isError: false,
      },
      {
        role: "tool",
        toolCallId: "b",
        toolName: "file_read",
        content: "export const a = 1;",
        isError: false,
        details: { review: { snapshot: "local-only" } },
      },
      {
        role: "tool",
        toolCallId: "c",
        toolName: "file_read",
        content: "protected content",
        isError: false,
      },
    ];
    const { messages: out, redaction } = redactMessages(messages);
    expect(redaction).toEqual({ secrets: 1, protectedCalls: 2, images: 1 });
    const text = JSON.stringify(out);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("AAAA");
    expect(text).not.toContain("local-only");
    expect(text).not.toContain("protected content");
    expect(out[0]).toEqual({ role: "user", content: `use ${REDACTED}` });
    expect(out[2]).toMatchObject({ content: WITHHELD });
    expect(out[3]).toMatchObject({ content: "export const a = 1;" });
    expect(out[4]).toMatchObject({ content: WITHHELD });
  });
});

describe("handoff of work in progress", () => {
  it("packs commits and uncommitted work, leaves protected files and the giver's index alone, and unpacks it as it was", async () => {
    const { giver, receiver } = repos();
    git(giver, "checkout", "-q", "-b", "feature/cart");
    put(giver, { "src/cart.ts": "export const cart = [];\n" });
    git(giver, "add", "-A");
    git(giver, "commit", "-q", "-m", "cart");
    // Uncommitted: an edit, a new file, a staged edit, and two protected files.
    put(giver, {
      "src/app.ts": "export const a = 2;\n",
      "src/new.ts": "export const fresh = true;\n",
      "README.md": "# shop (wip)\n",
      ".env": "DB_PASSWORD=hunter2\n",
      "deploy/prod/values.yaml": "replicas: 3\n",
    });
    git(giver, "add", "README.md");
    const indexBefore = git(giver, "diff", "--cached", "--name-only");

    const { git: packed, repository } = await packWork(giver, { patterns: ["deploy/prod/"] });
    expect(repository).toBe("acme/shop");
    expect(packed.snapshot).toBe(true);
    expect(packed.branch).toBe("feature/cart");
    expect(packed.withheld.sort()).toEqual([".env", "deploy/prod/values.yaml"]);
    expect(packed.head).toBe(git(giver, "rev-parse", "HEAD"));
    expect(packed.base).toBe(git(giver, "rev-parse", "origin/main"));
    // The giver's own index and branch are as they were.
    expect(git(giver, "diff", "--cached", "--name-only")).toBe(indexBefore);
    expect(git(giver, "rev-parse", "HEAD")).toBe(packed.head);

    // Through the file and back, as the receiver reads it.
    const file = buildHandoff({
      title: "购物车",
      messages: [],
      git: packed,
      repository: "acme/shop",
    });
    const read = parseHandoff(JSON.stringify(file));
    if (typeof read === "string") throw new Error(read);

    const target = join(dirname(receiver), "taken");
    const unpacked = await unpackWork(receiver, read, {
      path: target,
      branch: "kaelvik/handoff-1",
    });
    expect(unpacked.base).toBe(packed.head);
    expect(git(target, "rev-parse", "HEAD")).toBe(packed.head);
    expect(git(target, "log", "-1", "--format=%s")).toBe("cart");
    expect(readFileSync(join(target, "src/cart.ts"), "utf8")).toBe("export const cart = [];\n");
    expect(readFileSync(join(target, "src/app.ts"), "utf8")).toBe("export const a = 2;\n");
    expect(readFileSync(join(target, "src/new.ts"), "utf8")).toBe("export const fresh = true;\n");
    expect(readFileSync(join(target, "README.md"), "utf8")).toBe("# shop (wip)\n");
    expect(existsSync(join(target, ".env"))).toBe(false);
    expect(existsSync(join(target, "deploy/prod/values.yaml"))).toBe(false);
    // What was uncommitted is uncommitted again.
    const status = git(target, "status", "--porcelain");
    expect(status).toContain(" M src/app.ts");
    expect(status).toContain("?? src/new.ts");
    // No scratch refs are left behind on either side.
    expect(git(receiver, "for-each-ref", "refs/kaelvik/")).toBe("");
    expect(git(giver, "for-each-ref", "refs/kaelvik/")).toBe("");
    // The receiver's own checkout did not move.
    expect(git(receiver, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  }, 10_000);

  it("hands over a clean branch with nothing past its base as just the base", async () => {
    const { giver, receiver } = repos();
    const { git: packed } = await packWork(giver);
    expect(packed.bundle).toBe("");
    expect(packed.snapshot).toBe(false);
    const target = join(dirname(receiver), "clean");
    await unpackWork(receiver, { git: packed }, { path: target, branch: "kaelvik/handoff-2" });
    expect(git(target, "rev-parse", "HEAD")).toBe(packed.base);
  }, 30_000);

  it("refuses commits that carry a credential or a protected file, naming only where", async () => {
    const first = repos();
    put(first.giver, { "src/key.ts": `export const token = "${SECRET}";\n` });
    git(first.giver, "add", "-A");
    git(first.giver, "commit", "-q", "-m", "oops");
    const refused = await packWork(first.giver).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(HandoffError);
    expect((refused as Error).message).toContain("src/key.ts:1");
    expect((refused as Error).message).not.toContain(SECRET);

    const second = repos();
    put(second.giver, { "certs/server.pem": "not really\n" });
    git(second.giver, "add", "-A");
    git(second.giver, "commit", "-q", "-m", "cert");
    await expect(packWork(second.giver)).rejects.toThrow(/certs\/server\.pem/);

    // An uncommitted credential is refused the same way: it would ride in the snapshot.
    const third = repos();
    put(third.giver, { "src/app.ts": `const k = "${SECRET}";\n` });
    await expect(packWork(third.giver)).rejects.toThrow(/src\/app\.ts:1/);
  });

  it("refuses to unpack into another repository or one that lacks the base, before writing anything", async () => {
    const { giver, root } = repos();
    put(giver, { "src/app.ts": "export const a = 3;\n" });
    const { git: packed } = await packWork(giver);

    const stranger = join(root, "stranger");
    mkdirSync(stranger);
    git(stranger, "init", "-q", "-b", "main");
    put(stranger, { "x.txt": "x\n" });
    git(stranger, "add", "-A");
    git(stranger, "commit", "-q", "-m", "other");
    git(stranger, "remote", "add", "origin", "https://example.com/acme/other.git");
    await expect(
      unpackWork(
        stranger,
        { git: packed, repository: "acme/shop" },
        { path: join(root, "w1"), branch: "b1" },
      ),
    ).rejects.toThrow(/acme\/shop/);
    await expect(
      unpackWork(stranger, { git: packed }, { path: join(root, "w2"), branch: "b2" }),
    ).rejects.toThrow(/git fetch/);
    expect(existsSync(join(root, "w1"))).toBe(false);
    expect(existsSync(join(root, "w2"))).toBe(false);
  });
});

describe("handoff file", () => {
  it("reads back what it wrote and turns away what it did not", () => {
    const file = buildHandoff({
      title: `deploy ${SECRET}`,
      messages: [{ role: "user", content: "hi" }],
      from: "dev",
      now: 1,
    });
    expect(file.title).toBe(`deploy ${REDACTED}`);
    expect(parseHandoff(JSON.stringify(file))).toEqual(file);
    expect(parseHandoff("{")).toMatch(/无法解析/);
    expect(parseHandoff(JSON.stringify({ format: "other" }))).toMatch(/不是 Kaelvik/);
    expect(parseHandoff(JSON.stringify({ ...file, version: 9 }))).toMatch(/版本/);
    expect(parseHandoff(JSON.stringify({ ...file, messages: [{ role: "system" }] }))).toMatch(
      /不完整/,
    );
    // A message must be whole, not just carry a known role: anything malformed
    // would be stored and crash the conversation each time it is read back.
    const whole = {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      stopReason: "end",
      usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
    };
    expect(parseHandoff(JSON.stringify({ ...file, messages: [whole] }))).not.toBeTypeOf("string");
    for (const broken of [
      { role: "user" },
      { role: "user", content: 5 },
      { role: "assistant", content: "text" },
      { ...whole, content: [{ type: "text" }] },
      { ...whole, content: [{ type: "tool_call", id: "x" }] },
      { ...whole, stopReason: "done" },
      { ...whole, usage: { inputTokens: 1 } },
      { role: "tool", content: "x", toolCallId: "a" },
    ]) {
      expect(parseHandoff(JSON.stringify({ ...file, messages: [broken] }))).toMatch(/不完整/);
    }
    const validTool = {
      role: "tool",
      content: "x",
      toolCallId: "a",
      toolName: "t",
      isError: false,
    };
    expect(parseHandoff(JSON.stringify({ ...file, messages: [validTool] }))).not.toBeTypeOf(
      "string",
    );
    expect(
      parseHandoff(
        JSON.stringify({ ...file, git: { base: "nope", tip: "x", head: "y", bundle: "" } }),
      ),
    ).toMatch(/工作区/);
  });

  it("reads repository names from the usual remote shapes", () => {
    expect(repositoryOf("https://github.com/Acme/Shop.git")).toBe("acme/shop");
    expect(repositoryOf("git@github.com:acme/shop.git")).toBe("acme/shop");
    expect(repositoryOf("http://192.168.1.10:3000/git/shop.git")).toBe("git/shop");
    expect(repositoryOf("C:\\work\\acme\\shop.git")).toBe("acme/shop");
  });

  it("names the file and line of added credentials in a diff", () => {
    const diff = `diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,3 @@\n line\n+const t = "${SECRET}";\n-old\n`;
    expect(secretsInDiff(diff)).toEqual(["x.ts:2"]);
  });
});
