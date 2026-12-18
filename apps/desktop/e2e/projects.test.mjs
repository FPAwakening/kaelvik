import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

const rows = `document.querySelectorAll(".item.project")`;

describe("the sidebar's project list", () => {
  let box;
  let other;
  let missing;
  let long;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    other = join(box.data, "other-project");
    missing = join(box.data, "gone-project");
    long = join(box.data, "erp-backend-service-with-a-very-long-name");
    mkdirSync(other);
    mkdirSync(long);
    // Remembered projects survive restarts: seed the memory the way earlier sessions left it.
    writeFileSync(
      join(box.data, "workspace.json"),
      JSON.stringify({ recent: [box.workspace, other, missing, long] }),
    );
    model = await startModel(() => ({ text: "好的" }));
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("lists every remembered project, marking the open one", async () => {
    await app.until(`${rows}.length === 4`);
    const names = await app.ev(
      `[...${rows}].map((row) => row.querySelector(".clip").textContent.trim())`,
    );
    assert.deepEqual(names.slice(0, 3), ["project", "other-project", "gone-project"]);
    assert.match(names[3], /^erp-backend-…/);
    assert.ok(names[3].length <= 24);
    // The open project carries the policy tag and an open fold; the others a plain marker.
    await app.until(`${rows}[0].classList.contains("current")`);
    assert.match(await app.ev(`${rows}[0].querySelector(".lvl").textContent`), /内置策略|组织策略/);
    assert.equal(await app.ev(`${rows}[1].classList.contains("current")`), false);
    // A directory that is gone can be offered but not opened.
    assert.equal(await app.ev(`${rows}[2].querySelector(".clip").disabled`), true);
  });

  it("folds the open project's sessions away and back", async () => {
    await app.until(`document.querySelector(".project-sessions") !== null`);
    await app.ev(`${rows}[0].querySelector(".fold").click()`);
    await app.until(`document.querySelector(".project-sessions") === null`);
    await app.ev(`${rows}[0].querySelector(".fold").click()`);
    await app.until(`document.querySelector(".project-sessions") !== null`);
    // Its sessions sit one level under the project row, behind a guide line.
    const computed = await app.ev(`(() => {
      const s = getComputedStyle(document.querySelector(".project-sessions"));
      return s.borderLeftWidth + "|" + s.paddingLeft;
    })()`);
    assert.equal(computed, "1px|8px");
  });

  it("offers open and remove on right-click, and removal is kept", async () => {
    // Right-click the second project: open choices plus removal.
    await app.ev(
      `${rows}[1].querySelector(".clip").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }))`,
    );
    await app.until(`document.querySelector(".item.project .row-menu") !== null`);
    const items = await app.ev(
      `[...document.querySelectorAll(".item.project .row-menu button")].map((b) => b.textContent)`,
    );
    assert.deepEqual(items, ["重命名", "在此窗口打开", "在新窗口打开", "从列表移除"]);
    await app.ev(
      `[...document.querySelectorAll(".item.project .row-menu button")].find((b) => b.textContent === "从列表移除").click()`,
    );
    await app.until(`${rows}.length === 3`);
    const memory = JSON.parse(readFileSync(join(box.data, "workspace.json"), "utf8"));
    assert.deepEqual(memory.recent, [box.workspace, missing, long]);
  });

  it("only offers removal for the project that is open", async () => {
    await app.ev(`${rows}[0].querySelector(".icon-btn.more").click()`);
    await app.until(`document.querySelector(".item.project .row-menu") !== null`);
    const items = await app.ev(
      `[...document.querySelectorAll(".item.project .row-menu button")].map((b) => b.textContent)`,
    );
    assert.deepEqual(items, ["重命名", "从列表移除"]);
    await app.ev(`document.querySelector(".menu-backdrop").click()`);
    await app.until(`document.querySelector(".item.project .row-menu") === null`);
  });

  it("keeps recognizable project entries in the narrow icon rail", async () => {
    await app.resize(800, 600);
    await app.until(`document.querySelector(".app.thin") !== null`);
    const clip = await app.ev(`(() => {
      const c = ${rows}[0].querySelector(".clip");
      const s = getComputedStyle(c);
      return { width: c.getBoundingClientRect().width, initial: c.dataset.initial, title: c.title };
    })()`);
    assert.ok(clip.width <= 30);
    assert.equal(clip.initial, "P");
    assert.match(clip.title, /project/);
  });

  it("floats a project's sessions beside the folded rail", async () => {
    await app.say("一条消息");
    await app.until(`document.querySelector(".project-sessions .item.session") !== null`);
    await app.resize(900, 640);
    await app.until(`document.querySelector(".app.thin") !== null`);
    // Hidden inline: it floats beside the rail while the project's entry is used.
    assert.equal(
      await app.ev(`getComputedStyle(document.querySelector(".project-sessions")).display`),
      "none",
    );
    await app.ev(`document.querySelector(".item.project.current > .clip").focus()`);
    await app.until(
      `getComputedStyle(document.querySelector(".project-sessions")).display === "block"`,
    );
    assert.ok(
      (await app.ev(`document.querySelectorAll(".project-sessions .item.session").length`)) > 0,
    );
  });

  it("folds the sidebar on demand at a full-width window", async () => {
    await app.resize(1400, 800);
    await app.until(
      `document.querySelector(".app.thin") === null && document.querySelector(".side-fold") !== null`,
    );
    await app.ev(`document.querySelector(".side-fold").click()`);
    await app.until(`document.querySelector(".app.thin") !== null`);
    // And back, since the fold is a choice, not the window's size.
    await app.ev(`document.querySelector(".side-fold").click()`);
    await app.until(`document.querySelector(".app.thin") === null`);
  });

  it("returns to the active conversation from the nav while the dedicated button starts a fresh one", async () => {
    await app.open("工作台");
    await app.open("会话");
    // Visiting the session nav entry keeps the conversation that was on screen.
    assert.ok((await app.ev(`document.querySelectorAll(".thread .msg").length`)) >= 2);
    // The sidebar spans the full window height from top to bottom.
    const fullHeight = await app.ev(
      `Math.abs(document.querySelector(".side").getBoundingClientRect().height - window.innerHeight) <= 1`,
    );
    assert.equal(fullHeight, true);
    // The primary sidebar button asks which project the fresh conversation belongs to.
    await app.ev(`document.querySelector(".new-task-btn").click()`);
    await app.until(`document.querySelector(".switcher") !== null`);
    // Picking the project already open clears the stage for a fresh conversation in it.
    await app.ev(
      `[...document.querySelectorAll(".switcher .project-option")].find((o) => o.textContent.includes("当前")).click()`,
    );
    await app.until(`document.querySelectorAll(".thread .msg").length === 0`);
  });

  it("starts the fresh conversation in whichever project is picked", async () => {
    await app.ev(`document.querySelector(".new-task-btn").click()`);
    await app.until(`document.querySelector(".switcher") !== null`);
    await app.ev(
      `[...document.querySelectorAll(".switcher .project-option")].find((o) => o.textContent.includes("erp-backend")).click()`,
    );
    // The window moves to that project, showing a conversation with nothing in it yet.
    await app.until(
      `[...document.querySelectorAll(".item.project.current .clip")].some((c) => c.textContent.includes("erp-backend"))`,
    );
    assert.equal(await app.ev(`document.querySelectorAll(".thread .msg").length`), 0);
  });
});
