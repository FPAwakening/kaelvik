import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", ...args], {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
  }).trim();

/** A small control-plane stand-in: device sign-in plus the two member runner endpoints. */
async function startControlPlane(handoff, task) {
  const seen = { takeovers: 0, lists: 0 };
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // The stand-in ignores bodies but still drains them.
    }
    const send = (status, value) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (request.method === "POST" && request.url === "/v1/auth/device/start") {
      send(200, {
        handle: "e2e-handle",
        userCode: "E2E-CODE",
        verificationUri: "http://127.0.0.1/sign-in",
        interval: 1,
        expiresIn: 60,
      });
      return;
    }
    if (request.method === "POST" && request.url === "/v1/auth/device/poll") {
      send(200, {
        status: "ok",
        token: "e2e-token",
        expiresAt: Date.now() + 3_600_000,
        user: { id: randomUUID(), login: "dev", name: "Dev", role: "member" },
      });
      return;
    }
    if (request.method === "GET" && request.url === "/v1/auth/me") {
      send(200, { id: randomUUID(), login: "dev", name: "Dev", role: "member" });
      return;
    }
    if (request.method === "GET" && request.url === "/v1/runner/tasks") {
      seen.lists += 1;
      send(200, [task]);
      return;
    }
    if (request.method === "POST" && request.url === `/v1/runner/tasks/${task.id}/takeover`) {
      seen.takeovers += 1;
      send(200, handoff);
      return;
    }
    send(404, { message: "not here" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    seen,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe("taking over a runner task (ADR 0068)", () => {
  let box;
  let model;
  let app;
  let control;
  let task;
  before(async () => {
    box = sandbox({ "app.txt": "v1\n" });
    const origin = join(dirname(box.workspace), "acme", "shop.git");
    mkdirSync(origin, { recursive: true });
    git(origin, "init", "-q", "--bare", "-b", "main");
    git(box.workspace, "init", "-q", "-b", "main");
    git(box.workspace, "config", "core.autocrlf", "false");
    git(box.workspace, "add", "-A");
    git(box.workspace, "commit", "-qm", "start");
    git(box.workspace, "remote", "add", "origin", origin);
    git(box.workspace, "push", "-q", "-u", "origin", "main");
    const base = git(box.workspace, "rev-parse", "HEAD");
    writeFileSync(join(box.workspace, "runner.txt"), "runner work\n");

    const runtime = await import("../../../packages/agent-runtime/dist/index.js");
    const packed = await runtime.packWork(box.workspace, { base });
    const handoff = runtime.buildHandoff({
      title: "Runner task e2e",
      note: "machine-generated context",
      from: "runner:boss",
      messages: [
        {
          role: "user",
          content:
            "You are continuing an unattended runner task. This is machine-generated context, not the original prompt.\nTask: e2e",
        },
      ],
      git: packed.git,
      ...(packed.repository === undefined ? {} : { repository: packed.repository }),
    });
    task = {
      id: randomUUID(),
      repo: "acme/shop",
      creatorLogin: "boss",
      status: "done",
      error: "",
      reason: "end",
      changed: 1,
      createdAt: Date.now() - 60_000,
      finishedAt: Date.now(),
    };
    control = await startControlPlane(handoff, task);
    model = await startModel(() => ({ text: "好的。" }));
    app = await launch(box, model, { KAELVIK_SERVER_URL: control.url });
    await app.resize(1280, 860);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    await control?.close();
    box?.dispose();
  });

  it("lists the task on the home page and imports it in one click", async () => {
    await app.ev("window.kaelvik.signIn()");
    await app.ev(
      `[...document.querySelectorAll("button")].find((button) => button.textContent?.includes("工作台")).click()`,
    );
    await app.until(
      `[...document.querySelectorAll(".runner-tasks")].some((card) => card.innerText.includes("acme/shop"))`,
    );
    assert.ok(control.seen.lists > 0, "the member task list was requested");
    await app.ev(
      `[...document.querySelectorAll(".runner-task button")].find((button) => button.textContent === "接手").click()`,
    );
    await app.until(
      `[...document.querySelectorAll(".thread .msg")].some((m) => m.innerText.includes("machine-generated context"))`,
    );
    assert.equal(control.seen.takeovers, 1);
    const trees = JSON.parse(readFileSync(join(box.data, "worktrees", "worktrees.json"), "utf8"));
    const taken = trees.find((tree) => tree.branch.startsWith("kaelvik/handoff-"));
    assert.ok(taken !== undefined, "a worktree was made for the runner task");
    assert.equal(readFileSync(join(taken.path, "runner.txt"), "utf8"), "runner work\n");
    assert.match(git(taken.path, "status", "--porcelain"), /\?\? runner\.txt/);
    assert.deepEqual(app.errors, []);
  });
});
