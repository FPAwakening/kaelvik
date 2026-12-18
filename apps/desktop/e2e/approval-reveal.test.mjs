import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

// A confirmation left waiting in one project must survive switching away and
// back: the tree marks it, and returning lands on the card itself — this is
// the path a notification click takes ("reveal").
describe("a confirmation waiting in another project", () => {
  let box;
  let other;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    other = join(box.data, "..", "project-b");
    mkdirSync(other);
    writeFileSync(
      join(box.data, "workspace.json"),
      JSON.stringify({ path: box.workspace, recent: [box.workspace, other] }),
    );
    model = await startModel((body) => {
      const last = lastOf(body);
      if (last.role === "tool") return { text: `跑完了：${last.text.slice(0, 40)}` };
      if (last.text.includes("运行"))
        return { calls: [{ name: "shell_run", arguments: { command: "node --version" } }] };
      return { text: "好的。" };
    });
    app = await launch(box, model);
    await app.setApproval("ask");
    await app.until(`document.querySelectorAll(".item.project").length === 2`);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("waits in the background, is marked in the tree, and is answered where it was left", async () => {
    await app.open("会话");
    await app.say("运行一下", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan) dl")`);
    assert.match(await app.card(), /node --version/);
    // Away to the other project, keeping the wait in the background.
    await app.ev(
      `[...document.querySelectorAll(".item.project")].find((row) => row.textContent.includes("project-b")).querySelector(".clip").click()`,
    );
    await app.until(`!!document.querySelector(".confirm-switch")`);
    await app.ev(
      `[...document.querySelectorAll(".confirm-switch button")].find((b) => b.textContent.includes("留在后台")).click()`,
    );
    await app.until(`window.kaelvik.info().then((i) => i.workspace.includes("project-b"))`);
    // The tree says the first project is waiting on the person.
    await app.until(
      `[...document.querySelectorAll(".item.project")].some((row) => !row.textContent.includes("project-b") && row.querySelector(".state-dot.waiting"))`,
    );
    // Back again by opening the waiting session in the tree: it is folded away by
    // default, so unfold the first project and pick the session marked waiting.
    await app.ev(
      `[...document.querySelectorAll(".item.project")].find((row) => !row.textContent.includes("project-b")).querySelector(".fold").click()`,
    );
    await app.until(`!!document.querySelector(".project-sessions.other .session-link")`);
    await app.ev(
      `[...document.querySelectorAll(".project-sessions.other .session-link")].find((link) => link.querySelector(".state-dot.waiting")).click()`,
    );
    await app.until(`window.kaelvik.info().then((i) => !i.workspace.includes("project-b"))`);
    await app.until(`!!document.querySelector(".gate:not(.plan) dl")`, 15000);
    assert.match(await app.card(), /node --version/);
    await app.answer(true);
    await app.settle();
    assert.match(await app.reply(), /跑完了/);
  });

  it("raised no errors in the page", () => {
    assert.deepEqual(app.errors, []);
  });
});
