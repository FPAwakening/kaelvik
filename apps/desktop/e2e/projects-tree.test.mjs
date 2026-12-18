import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { launch, sandbox, startModel } from "./harness.mjs";

const desktop = join(dirname(fileURLToPath(import.meta.url)), "..");
const rows = `document.querySelectorAll(".item.project")`;
const row = (name) =>
  `[...${rows}].find((r) => r.querySelector(".clip").firstChild.textContent.trim() === ${JSON.stringify(name)})`;
const workspaceOf = (app) => app.ev(`window.kaelvik.info().then((i) => i.workspace)`);
const pages = async (port) =>
  (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter((p) => p.type === "page");
/** The window is on `path` and done switching to it. */
const on = (path) =>
  `window.kaelvik.info().then((i) => i.workspace === ${JSON.stringify(path)} && !document.querySelector(".switch-skeleton"))`;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

describe("projects as a tree, switched without losing work", () => {
  let box;
  let other;
  let doomed;
  let model;
  let app;
  // The first message of a conversation takes its time; the rest come back at once.
  let slow = 0;
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    other = join(box.data, "..", "project-b");
    doomed = join(box.data, "..", "project-gone");
    mkdirSync(other);
    mkdirSync(doomed);
    writeFileSync(
      join(box.data, "workspace.json"),
      JSON.stringify({ path: box.workspace, recent: [box.workspace, other, doomed] }),
    );
    model = await startModel(() => {
      if (slow > 0) {
        const delay = slow;
        slow = 0;
        return { text: "后台做完了", delay };
      }
      return { text: "好的" };
    });
    app = await launch(box, model);
    await app.until(`${rows}.length === 3`);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("folds with the arrow and opens with the name, separately", async () => {
    await app.until(`document.querySelector(".project-sessions") !== null`);
    await app.ev(`${row("project-b")}.querySelector(".fold").click()`);
    await app.until(`document.querySelector(".project-sessions.other") !== null`);
    // Unfolding another project does not open it.
    assert.equal(await workspaceOf(app), box.workspace);
    assert.match(
      await app.ev(`document.querySelector(".project-sessions.other").textContent`),
      /还没有会话记录/,
    );
    await app.ev(`${row("project-b")}.querySelector(".fold").click()`);
    await app.until(`document.querySelector(".project-sessions.other") === null`);
  });

  it("asks before switching away from a running conversation, and keeps it going in the background", async () => {
    slow = 7000;
    await app.say("在后台慢慢做", { wait: false });
    await app.until(`window.kaelvik.workspaceBusy().then((b) => b.length === 1)`);
    await app.ev(`${row("project-b")}.querySelector(".clip").click()`);
    await app.until(`!!document.querySelector(".confirm-switch")`);
    const buttons = await app.ev(
      `[...document.querySelectorAll(".confirm-switch .actions button")].map((b) => b.textContent)`,
    );
    assert.deepEqual(buttons, ["留在后台继续", "停止并切换", "取消"]);
    await app.shot("03-confirm-switch");
    await app.ev(`document.querySelector(".confirm-switch .btn.primary").click()`);
    await app.until(on(other));
    // The project left behind shows its conversation still at work.
    await app.until(`!!${row("project")}?.querySelector(".state-dot.running")`, 4000);
    await app.ev(`${row("project")}.querySelector(".fold").click()`);
    await app.until(`!!document.querySelector(".project-sessions.other .state-dot.running")`);
    await app.shot("02-tree-background-running");
    // Opening it from the tree while it works brings this window back to it as it is,
    // and its answer arrives here.
    await app.ev(`document.querySelector(".project-sessions.other .session-link").click()`);
    await app.until(on(box.workspace));
    await app.until(
      `[...document.querySelectorAll(".thread .msg.assistant")].some((m) => m.innerText.includes("后台做完了"))`,
    );
    assert.equal(model.requests.length >= 1, true);
    await app.settle();
  });

  it("stops the running conversation when asked to", async () => {
    slow = 8000;
    await app.say("这次停下", { wait: false });
    await app.until(`window.kaelvik.workspaceBusy().then((b) => b.length === 1)`);
    await app.ev(`${row("project-b")}.querySelector(".clip").click()`);
    await app.until(`!!document.querySelector(".confirm-switch")`);
    await app.ev(`document.querySelector(".confirm-switch .btn.end").click()`);
    await app.until(on(other));
    await app.sleep(500);
    assert.equal(
      await app.ev(`!!document.querySelector(".item.project .state-dot.running")`),
      false,
    );
    assert.deepEqual(await app.ev(`window.kaelvik.workspaceBusy()`), []);
  });

  it("opens projects from one searchable switcher on Ctrl+O", async () => {
    await app.ev(
      `window.dispatchEvent(new KeyboardEvent("keydown", { key: "o", ctrlKey: true, bubbles: true }))`,
    );
    await app.until(`!!document.querySelector(".switcher")`);
    await app.setValue(`document.querySelector(".switcher input")`, "proj");
    const names = await app.ev(
      `[...document.querySelectorAll(".switcher .project-option b")].map((b) => b.textContent)`,
    );
    assert.ok(names.includes("project") && names.includes("project-b"), names.join(","));
    assert.match(
      await app.ev(`document.querySelector(".switcher .add-project").textContent`),
      /添加项目目录/,
    );
    await app.shot("04-switcher");
    await app.setValue(`document.querySelector(".switcher input")`, "project");
    await app.until(
      `document.querySelector(".switcher .project-option.on b")?.textContent === "project"`,
    );
    await app.ev(
      `document.querySelector(".switcher input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`,
    );
    await app.shot("01-switch-pending");
    await app.until(`!document.querySelector(".switcher")`);
    await app.until(on(box.workspace));
  });

  it("says why a project could not be opened, and stays where it was", async () => {
    rmSync(doomed, { recursive: true, force: true });
    await app.ev(`${row("project-gone")}.querySelector(".clip").click()`);
    await app.until(`!!document.querySelector(".toast")`);
    assert.match(
      await app.ev(`document.querySelector(".toast").textContent`),
      /没能切换到「project-gone」：.*目录已不存在/,
    );
    assert.equal(await workspaceOf(app), box.workspace);
    await app.shot("05-switch-failed");
    await app.ev(`document.querySelector(".toast .btn").click()`);
  });

  it("opens another window in the same process, and a second start hands over to it", async () => {
    assert.equal((await pages(app.port)).length, 1);
    await app.ev(`window.kaelvik.spawnProject(${JSON.stringify(other)})`);
    for (let n = 0; n < 50 && (await pages(app.port)).length < 2; n += 1) await sleep(200);
    assert.equal((await pages(app.port)).length, 2, "the new window belongs to this process");
    // Starting the app again with the data directory in use opens a window here and exits.
    const electron = createRequire(join(desktop, "package.json"))("electron");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name !== "ELECTRON_RUN_AS_NODE"),
    );
    const third = join(box.data, "..", "project-c");
    mkdirSync(third);
    const second = spawn(electron, [".", third], {
      cwd: desktop,
      stdio: "ignore",
      env: { ...env, KAELVIK_USER_DATA: box.data, KAELVIK_NO_ENV_FILE: "1" },
    });
    const code = await Promise.race([
      new Promise((done) => second.on("exit", (c) => done(c ?? 0))),
      sleep(15000).then(() => "still running"),
    ]);
    if (code === "still running") second.kill("SIGKILL");
    assert.notEqual(code, "still running", "a second start should hand over and quit");
    for (let n = 0; n < 50 && (await pages(app.port)).length < 3; n += 1) await sleep(200);
    assert.equal((await pages(app.port)).length, 3);
    // Every window sees the others' projects in its tree.
    await app.until(
      `window.kaelvik.projectsOverview().then((all) => all.filter((p) => p.elsewhere).length === 2)`,
    );
    await app.until(`!!${row("project-b")}?.textContent.includes("其他窗口")`);
    await app.shot("06-two-windows-tree");
  });
});
