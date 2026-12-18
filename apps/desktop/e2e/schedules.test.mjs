import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

// A timed task opens its own conversation when its moment comes and leaves the
// one on screen alone — for a project no window has open it works in the
// background and is picked up when that project is opened. The schedules page
// makes, pauses and removes them, by project.
describe("scheduled tasks", () => {
  let box;
  let elsewhere;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    // A project that exists but no window has open, and one whose directory is gone.
    elsewhere = join(box.data, "..", "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, "b.txt"), "two\n");
    // Personal timed tasks already due when the app starts, so the tick picks them up.
    writeFileSync(
      join(box.data, "schedules.json"),
      JSON.stringify([
        {
          id: "11111111-2222-4333-8444-555555555555",
          workspace: box.workspace,
          prompt: "看看 a.txt",
          cron: "0 9 * * *",
          enabled: true,
          nextAt: 1,
          lastAt: null,
          createdAt: 1,
        },
        {
          id: "22222222-2222-4333-8444-555555555555",
          workspace: elsewhere,
          prompt: "别的项目的任务",
          cron: "30 18 * * 1-5",
          enabled: true,
          nextAt: 1,
          lastAt: null,
          createdAt: 2,
        },
        {
          id: "33333333-2222-4333-8444-555555555555",
          workspace: join(box.data, "..", "gone-away"),
          prompt: "目录已经不在的任务",
          cron: "0 12 * * *",
          enabled: true,
          nextAt: 1,
          lastAt: null,
          createdAt: 3,
        },
      ]),
    );
    model = await startModel(() => ({ text: "好的。" }));
    app = await launch(box, model, { KAELVIK_SCHEDULE_TICK_MS: "400" });
    await app.open("会话");
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("fires a due task into its own conversation without taking over the screen", async () => {
    await app.until(
      `[...document.querySelectorAll(".item.session .clip")].some((b) => b.textContent.includes("看看 a.txt"))`,
    );
    // Fired once: the file says when, and the next fire is tomorrow, not caught up.
    const stored = JSON.parse(readFileSync(join(box.data, "schedules.json"), "utf8"));
    const fired = stored.find((one) => one.prompt === "看看 a.txt");
    assert.ok(fired.lastAt > 0);
    assert.ok(fired.nextAt > Date.now());
  });

  it("fires a task whose project no window has open, in the background", async () => {
    // It fires all the same: the store says so, and its conversation appears
    // under its own project in the tree without the screen leaving this one.
    const fired = () => {
      const stored = JSON.parse(readFileSync(join(box.data, "schedules.json"), "utf8"));
      return stored.find((one) => one.prompt === "别的项目的任务").lastAt !== null;
    };
    for (let waited = 0; waited < 30000 && !fired(); waited += 200)
      await new Promise((done) => setTimeout(done, 200));
    assert.ok(fired(), "the closed project's task never fired");
    await app.until(
      `window.kaelvik.projectsOverview().then((all) => all.some((p) => p.sessions.some((s) => s.title.includes("别的项目的任务"))))`,
    );
    assert.equal(await app.ev(`window.kaelvik.info().then((i) => i.workspace)`), box.workspace);
    // One whose directory is gone never runs: its project never even joins the
    // tree. The moment itself is consumed all the same — never caught up later.
    const overview = await app.ev(
      `window.kaelvik.projectsOverview().then((all) => all.map((p) => p.name))`,
    );
    assert.ok(!overview.includes("gone-away"));
  });

  it("makes, pauses and removes a timed task on its own page, by project", async () => {
    await app.open("定时任务");
    await app.until(`!!document.querySelector(".schedules .sched-new")`);
    const item = (text) =>
      `[...document.querySelectorAll(".schedules .sched-item")].find((row) => row.innerText.includes(${JSON.stringify(text)}))`;
    // The seeded task is listed under its project, said the way a person would.
    await app.until(`!!${item("看看 a.txt")}`);
    assert.match(await app.ev(`${item("看看 a.txt")}.innerText`), /每天 09:00[\s\S]*下次/);
    assert.equal(await app.ev(`${item("看看 a.txt")}.dataset.state`), "on");
    // One set on a project no window has open fires all the same: the row is on, not asleep.
    assert.equal(await app.ev(`${item("别的项目的任务")}.dataset.state`), "on");
    assert.match(await app.ev(`${item("别的项目的任务")}.innerText`), /工作日 18:30[\s\S]*上次/);
    // One whose directory is gone says it will not fire.
    assert.equal(await app.ev(`${item("目录已经不在的任务")}.dataset.state`), "missing");
    assert.match(await app.ev(`${item("目录已经不在的任务")}.innerText`), /目录不存在/);
    // The picker offers this window's project, already chosen.
    assert.equal(
      await app.ev(`document.querySelector(".schedules .sched-project").value`),
      box.workspace,
    );
    await app.click(`document.querySelector(".schedules .sched-new textarea")`);
    await app.type("每天跑一遍测试");
    await app.click(`document.querySelector(".schedules .sched-add")`);
    await app.until(`!!${item("每天跑一遍测试")}`);
    let stored = JSON.parse(readFileSync(join(box.data, "schedules.json"), "utf8"));
    const made = stored.find((one) => one.prompt === "每天跑一遍测试");
    assert.equal(made.workspace, box.workspace);
    assert.equal(made.cron, "0 9 * * *");
    // A path the desktop does not know is never taken on the page's word.
    const refused = await app.ev(
      `window.kaelvik.createSchedule({ prompt: "x", cron: "0 9 * * *", project: "C:/somewhere/unknown" })`,
    );
    assert.equal(refused.ok, false);
    // The switch pauses it; the row says so.
    await app.click(`${item("每天跑一遍测试")}.querySelector(".sched-switch")`);
    await app.until(`${item("每天跑一遍测试")}?.dataset.state === "paused"`);
    assert.match(await app.ev(`${item("每天跑一遍测试")}.innerText`), /已暂停/);
    await app.shot("schedules-page");
    // Removing asks first.
    await app.ev(`(() => { window.confirm = () => true; return true; })()`);
    await app.click(`${item("每天跑一遍测试")}.querySelector(".sched-remove")`);
    await app.until(`!${item("每天跑一遍测试")}`);
    stored = JSON.parse(readFileSync(join(box.data, "schedules.json"), "utf8"));
    assert.equal(stored.length, 3);
    // The page keeps its form reachable in a small window.
    await app.resize(640, 480);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.notEqual(
      await app.hitAt(`document.querySelector(".schedules .sched-new textarea")`),
      "absent",
    );
    assert.ok(
      await app.ev(
        `(() => { const v = document.querySelector(".schedules"); return v.scrollWidth <= v.clientWidth + 1; })()`,
      ),
    );
    // The work panel no longer carries a schedules tab.
    await app.open("会话");
    assert.ok(
      await app.ev(
        `![...document.querySelectorAll(".panel .tabs button")].some((b) => b.innerText.trim() === "定时")`,
      ),
    );
  });
});
