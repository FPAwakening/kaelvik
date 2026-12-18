import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", ...args], {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
  }).trim();

const SECRET = `ghp_${"Kq34".repeat(9)}`;
const lastIsTool = (body) => body.messages.at(-1)?.role === "tool";
const userTexts = (body) =>
  body.messages
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content),
    );

describe("handing a conversation to a colleague (ADR 0062)", () => {
  let box;
  let model;
  let app;
  let handoff;
  let plan = () => ({ text: "好的。" });
  before(async () => {
    box = sandbox({ "app.txt": "v1\n" });
    // A pushed base the colleague also has: an origin next to the project.
    const origin = join(dirname(box.workspace), "acme", "shop.git");
    mkdirSync(origin, { recursive: true });
    git(origin, "init", "-q", "--bare", "-b", "main");
    git(box.workspace, "init", "-q", "-b", "main");
    git(box.workspace, "config", "core.autocrlf", "false");
    git(box.workspace, "add", "-A");
    git(box.workspace, "commit", "-qm", "start");
    git(box.workspace, "remote", "add", "origin", origin);
    git(box.workspace, "push", "-q", "-u", "origin", "main");
    handoff = join(dirname(box.workspace), "handoff.json");
    model = await startModel((body) => plan(body));
    app = await launch(box, model, { KAELVIK_E2E_HANDOFF_FILE: handoff });
    await app.resize(1280, 860);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("writes one redacted file with the work, and takes it over into a worktree that carries on", async () => {
    plan = (body) =>
      lastIsTool(body)
        ? { text: "改好了。" }
        : { calls: [{ name: "file_write", arguments: { path: "notes.txt", content: "v2\n" } }] };
    await app.say(`把 notes.txt 写成 v2，部署令牌是 ${SECRET}`, { approve: true });
    assert.equal(readFileSync(join(box.workspace, "notes.txt"), "utf8"), "v2\n");
    // A protected file sits uncommitted next to the work.
    writeFileSync(join(box.workspace, ".env"), "DB_PASSWORD=hunter2\n");
    const indexBefore = git(box.workspace, "diff", "--cached", "--name-only");

    const exported = await app.ev("window.kaelvik.exportHandoff()");
    assert.equal(exported?.ok, true, exported?.message);
    assert.match(exported.message, /隐去 1 处疑似密钥/);
    assert.match(exported.message, /\.env/);
    const file = JSON.parse(readFileSync(handoff, "utf8"));
    assert.equal(file.format, "kaelvik.handoff");
    assert.equal(file.repository, "acme/shop");
    assert.equal(file.git.snapshot, true);
    assert.deepEqual(file.git.withheld, [".env"]);
    const text = JSON.stringify(file);
    assert.ok(!text.includes(SECRET), "the token stays behind");
    assert.ok(!text.includes("hunter2"), "the protected file stays behind");
    assert.ok(text.includes("把 notes.txt 写成 v2"), "the conversation goes");
    // The giver's checkout and index are as they were.
    assert.equal(git(box.workspace, "diff", "--cached", "--name-only"), indexBefore);
    assert.equal(git(box.workspace, "for-each-ref", "refs/kaelvik/"), "");

    // The colleague's side: the same repository, the file taken over from the session list.
    await app.ev(`document.querySelector('[aria-label="导入交接文件"]').click()`);
    await app.until(
      `[...document.querySelectorAll(".thread .msg")].some((m) => m.innerText.includes("把 notes.txt 写成 v2"))`,
    );
    await app.until(
      `[...document.querySelectorAll("button, a, span, div")].some((e) => e.textContent?.startsWith("交接："))`,
    );
    const trees = JSON.parse(readFileSync(join(box.data, "worktrees", "worktrees.json"), "utf8"));
    const taken = trees.find((tree) => tree.branch.startsWith("kaelvik/handoff-"));
    assert.ok(taken !== undefined, "a worktree was made for the handoff");
    assert.equal(readFileSync(join(taken.path, "notes.txt"), "utf8"), "v2\n");
    assert.equal(existsSync(join(taken.path, ".env")), false);
    // The change is uncommitted there, on top of the shared commit.
    assert.match(git(taken.path, "status", "--porcelain"), /\?\? notes\.txt/);
    assert.equal(git(taken.path, "rev-parse", "HEAD"), git(box.workspace, "rev-parse", "HEAD"));

    // Carrying on: the model sees the conversation so far, redacted.
    plan = () => ({ text: "接着做。" });
    const before = model.requests.length;
    await app.say("继续");
    const asked = model.requests.slice(before).at(-1);
    const texts = userTexts(asked).join("\n");
    assert.ok(texts.includes("把 notes.txt 写成 v2"), "the earlier request is in context");
    assert.ok(!texts.includes(SECRET), "and the token is not");
    assert.ok(texts.includes("继续"));

    const audit = readFileSync(join(box.data, "audit.jsonl"), "utf8");
    assert.match(audit, /handed over/);
    assert.match(audit, /took over/);
    assert.deepEqual(app.errors, []);
  });

  it("refuses a file for another repository without making anything", async () => {
    const file = JSON.parse(readFileSync(handoff, "utf8"));
    writeFileSync(handoff, JSON.stringify({ ...file, repository: "acme/other" }));
    const before = JSON.parse(readFileSync(join(box.data, "worktrees", "worktrees.json"), "utf8"));
    const result = await app.ev("window.kaelvik.importHandoff()");
    assert.equal(result?.ok, false);
    assert.match(result.message, /acme\/other/);
    const after = JSON.parse(readFileSync(join(box.data, "worktrees", "worktrees.json"), "utf8"));
    assert.equal(after.length, before.length);
  });
});
