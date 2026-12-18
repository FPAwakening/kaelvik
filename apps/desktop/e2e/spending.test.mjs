import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

const save = async (app) => {
  await app.ev(`document.querySelector(".settings .actions.save .btn.primary").click()`);
  await app.until(`!!document.querySelector(".settings .actions.save .sub")`, 40000);
  await app.sleep(300);
  return app.ev(`document.querySelector(".settings .actions.save .sub").textContent`);
};
/** The input under the label that starts with `caption`, inside one settings group. */
const field = (group, caption) =>
  `[...document.querySelectorAll('.set-group[data-group="${group}"] label')].find((l) => l.textContent.trim().startsWith(${JSON.stringify(caption)})).querySelector("input")`;
const gate = `document.querySelector(".gate:not(.plan)")`;
const thread = `document.querySelector(".thread").innerText`;

describe("a backup model, a spending cap and crash reports", () => {
  let box;
  let model;
  let app;
  /** While set, the main model answers every request with a failure worth retrying. */
  let mainDown = false;
  const lastRun = () =>
    JSON.parse(
      readFileSync(join(box.data, "usage-ledger.jsonl"), "utf8").trim().split("\n").at(-1),
    );
  const restart = async () => {
    assert.deepEqual(app.errors, []);
    await app.close();
    app = await launch(box, model);
    await app.until('document.querySelectorAll(".thread .msg").length >= 2');
  };

  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel((body) => {
      const last = lastOf(body);
      if (last.role === "user" && last.text === "先读文件") {
        mainDown = true;
        return { calls: [{ name: "file_read", arguments: { path: "a.txt" } }] };
      }
      if (mainDown && body.model === "scripted") {
        return { status: 503, error: "overloaded", retryAfterMs: 0 };
      }
      return { text: body.model === "standby-model" ? "备用模型的答复。" : "主模型的答复。" };
    });
    app = await launch(box, model);
  });

  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("keeps crash reports off until the person turns them on, and remembers the choice", async () => {
    await app.open("设置");
    const toggle = field("crash", "上传崩溃报告");
    await app.until(`!!${toggle}`);
    assert.equal(await app.ev(`${toggle}.checked`), false);
    await app.ev(`${toggle}.click()`);
    await app.setValue(field("crash", "收集端点"), "https://crash.example.invalid/upload");
    await save(app);
    await app.open("会话");
    await app.open("设置");
    await app.until(`!!${toggle}`);
    assert.equal(await app.ev(`${toggle}.checked`), true);
    assert.equal(
      await app.ev(`${field("crash", "收集端点")}.value`),
      "https://crash.example.invalid/upload",
    );
    // Off again: the rest of the suite uploads nothing.
    await app.ev(`${toggle}.click()`);
    await save(app);
  });

  it("moves to the backup model when the main one keeps failing, and says so", async () => {
    await app.ev(
      `[...document.querySelectorAll(".settings .set-group > .btn")].find((b) => b.textContent === "添加模型").click()`,
    );
    await app.sleep(200);
    const card = `[...document.querySelectorAll('.set-group[data-group="model"] .card.model')].find((c) => c.querySelector(".preset-strip"))`;
    await app.setValue(`${card}.querySelector('input[placeholder*="智谱"]')`, "备用线路");
    await app.setValue(`${card}.querySelector('input[placeholder*="接口要求"]')`, "standby-model");
    await app.setValue(`${card}.querySelector('input[placeholder*="版本号"]')`, model.url);
    await app.setValue(`${card}.querySelector('input[type=password]')`, "standby-key");
    for (const label of ["输入单价", "输出单价"]) {
      await app.setValue(
        `[...${card}.querySelectorAll("label")].find((l) => l.textContent.trim().startsWith("${label}")).querySelector("input")`,
        "3",
      );
    }
    assert.equal(await save(app), "已保存。");
    await app.pick(`document.querySelector('button[aria-label="备用模型"]')`, "备用线路");
    assert.equal(await save(app), "已保存。");

    await app.open("会话");
    mainDown = true;
    const before = model.requests.length;
    await app.say("你好");
    mainDown = false;
    assert.match(await app.reply(), /备用模型的答复/);
    assert.match(await app.ev(thread), /模型持续失败，已切换到 备用线路/);
    const asked = model.requests.slice(before).map((request) => request.model);
    // The main model had its retries first; the backup answered on its first request.
    assert.equal(asked.at(-1), "standby-model");
    assert.equal(lastRun().model, "备用线路");
    assert.equal(lastRun().cost, 0.00033);
    assert.ok(asked.length > 2 && asked.slice(0, -1).every((name) => name === "scripted"));
  });

  it("goes back to the main model for the next message", async () => {
    await app.say("再来");
    assert.match(await app.reply(), /主模型的答复/);
    assert.equal(model.requests.at(-1).model, "scripted");
  });

  it("stops at the conversation's cap and asks before spending more", async () => {
    await app.open("设置");
    // Each scripted request counts 110 tokens; the conversation is already past this.
    await app.setValue(field("model", "单会话上限"), "150");
    assert.equal(await save(app), "已保存。");
    await app.open("会话");
    await restart();
    const before = model.requests.length;
    await app.say("继续", { wait: false });
    await app.until(`!!${gate}`);
    const card = await app.card();
    assert.match(card, /已达用量上限。本会话已用 \d+ tokens（上限 150）/);
    assert.match(card, /本次运行不再提醒[\s\S]*本会话不再限制/);
    assert.doesNotMatch(card, /今天不再限制/);
    // Nothing is spent while the question stands.
    assert.equal(model.requests.length, before);
    await app.answer(false);
    await app.settle();
    assert.equal(model.requests.length, before);
    assert.match(await app.ev(thread), /已达到用量上限/);
  });

  it("carries on once the person lifts the cap for the conversation, and does not ask again", async () => {
    await app.say("继续", { wait: false });
    const lift = `[...document.querySelectorAll(".gate:not(.plan) .ask-opt")].find((b) => b.querySelector("span:not(.ask-key)")?.textContent === "本会话不再限制")`;
    await app.until(`!!${lift}`);
    await app.ev(`${lift}.click()`);
    await app.settle();
    assert.match(await app.reply(), /主模型的答复/);
    await app.say("还要");
    assert.equal(await app.card(), "");
    assert.match(await app.reply(), /主模型的答复/);
  });

  it("stops at the conversation's cost cap and asks before spending more", async () => {
    // A fresh conversation: the earlier one lifted its session cap already.
    // The sidebar's session-list "+" (not the project-picking "新会话" button) is what
    // starts a session in the same project.
    await app.ev(
      `[...document.querySelectorAll(".project-sessions button")].find((b) => b.title.startsWith("新会话"))?.click()`,
    );
    await app.until(`document.querySelector(".thread")?.innerText.includes("描述你要完成")`, 15000);
    await app.open("设置");
    /** The input under `caption`, scoped to the saved "scripted" model card. */
    const mainField = (caption) =>
      `(() => { const card = [...document.querySelectorAll('.set-group[data-group="model"] .card.model')].find((c) => c.querySelector('input[placeholder*="接口要求"]')?.value === "scripted"); return [...card.querySelectorAll("label")].find((l) => l.textContent.trim().startsWith(${JSON.stringify(caption)})).querySelector("input"); })()`;
    // Price the main model at 1 per million in and out: each scripted request ≈0.00011.
    await app.setValue(mainField("输入单价"), "1");
    await app.setValue(mainField("输出单价"), "1");
    // Only the cost cap stands: the token cap from the earlier case is cleared.
    await app.setValue(field("model", "单会话上限（费用）"), "0.0002");
    await app.setValue(field("model", "单会话上限（"), "0");
    assert.equal(await save(app), "已保存。");
    await app.open("会话");
    // Two requests ≈0.00022 > 0.0002, so the gate stands at the third run's start.
    await app.say("一次");
    assert.match(await app.reply(), /主模型的答复/);
    await app.say("两次");
    assert.match(await app.reply(), /主模型的答复/);
    await restart();
    const before = model.requests.length;
    await app.say("三次", { wait: false });
    await app.until(`!!${gate}`);
    const card = await app.card();
    assert.match(card, /本会话已花费 ≈[\d.]+（上限 0\.0002）/);
    assert.doesNotMatch(card, /本会话已用 \d+ tokens/);
    assert.equal(model.requests.length, before);
    await app.answer(false);
    await app.settle();
    assert.equal(model.requests.length, before);
    assert.match(await app.ev(thread), /已达到用量上限/);
  });

  it("bills successful turns at their own rates after a mid-run fallback", async () => {
    await app.ev(
      `[...document.querySelectorAll(".project-sessions button")].find((b) => b.title.startsWith("新会话"))?.click()`,
    );
    await app.until('document.querySelector(".thread")?.innerText.includes("描述你要完成")');
    await app.say("先读文件");
    mainDown = false;
    assert.match(await app.reply(), /备用模型的答复/);
    const run = lastRun();
    assert.deepEqual(
      run.byModel.map((part) => [part.model, part.cost]),
      [
        ["scripted", 0.00011],
        ["备用线路", 0.00033],
      ],
    );
    assert.ok(Math.abs(run.cost - 0.00044) < 1e-10);
    const before = model.requests.length;
    await app.say("再来", { wait: false });
    await app.until('!!document.querySelector(".gate:not(.plan)")');
    assert.match(await app.card(), /本会话已花费 ≈0\.00044/);
    await app.answer(false);
    await app.settle();
    assert.equal(model.requests.length, before);
  });

  it("raised no errors in the page", () => {
    assert.deepEqual(app.errors, []);
  });
});

it("shows an incomplete budget and recovers the finished run once on restart", async () => {
  const box = sandbox();
  const model = await startModel(() => ({ text: "记下了。" }));
  const file = join(box.data, "usage-ledger.jsonl");
  let app;
  try {
    app = await launch(box, model);
    mkdirSync(file);
    await app.say("重启后再核对用量");
    await app.until(`${thread}.includes("预算统计不完整")`);
    await app.open("用量洞察");
    await app.until(
      `document.querySelector('.insights [role="alert"]')?.textContent.includes("预算统计不完整")`,
    );
    assert.deepEqual(app.errors, []);
    await app.close();
    app = undefined;
    rmdirSync(file);
    app = await launch(box, model);
    await app.open("用量洞察");
    await app.until(`document.querySelector(".insight-stats")?.innerText.includes("110")`);
    assert.equal(await app.ev(`!!document.querySelector('.insights [role="alert"]')`), false);
    const rows = readFileSync(file, "utf8").trim().split("\n");
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(rows[0]).timing.modelCalls, 1);
    assert.deepEqual(app.errors, []);
  } finally {
    await app?.close();
    await model.close();
    box.dispose();
  }
});
