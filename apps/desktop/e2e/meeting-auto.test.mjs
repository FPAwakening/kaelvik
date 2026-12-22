import assert from "node:assert/strict";
import { it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

const el = (name) => `document.querySelector("[data-meet=${name}]")`;
it("queues a quoted intervention ahead of unstarted seats, protects drafts and finishes automatically", async () => {
  const box = sandbox();
  const gate = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const data = [];
  const model = await startModel(async (body) => {
    const p = JSON.parse(body.messages.find((m) => m.role === "user").content);
    data.push(p);
    if (p.available)
      return {
        text: JSON.stringify({
          seats: ["工程", "测试"].map((name) => ({
            name,
            duty: `${name}审查`,
            output: "一项建议",
            model: "m1",
          })),
        }),
      };
    if (p.rounds) return { text: "## 纪要\n按申请号防重 #1" };
    if (p.interventions.some((q) => q.replyNow)) return { text: "收到补充" };
    if (p.round === 1 && p.role.name === "测试") await gate.promise;
    if (p.round === 3 && p.role.name === "测试") await finish.promise;
    if (p.round === 2) return { text: p.role.name === "工程" ? "#2 重试怎么办" : "#1 两次退款呢" };
    if (p.round === 3) return { text: p.role.name === "工程" ? "#5 改用申请号" : "#4 检查并发" };
    return { text: "独立发言" };
  });
  const app = await launch(box, model);
  const click = async (name, scroll = false) => {
    const q = el(name);
    await app.until(`${q}?.disabled===false`, 15000);
    if (scroll) await app.ev(`${q}.scrollIntoView({block:'center'})`);
    assert.equal(await app.hitAt(q), "self", name);
    await app.click(q);
  };
  try {
    await app.resize(1280, 820);
    await app.click('document.querySelector("[data-nav=meetings]")');
    await click("new");
    await click("title");
    await app.type("退款");
    await click("scene");
    await app.type("如何处理同时到达的重复退款回调？");
    await click("next");
    await app.until(`!!${el("seat")}`, 15000);
    await click("next");
    await app.until(`${el("automatic")}.getAttribute("aria-pressed")==="true"`);
    await click("next");
    await app.until(`!!${el("reply")}`, 15000);
    await app.resize(640, 480);
    await app.sleep(250);
    assert.equal(await app.hitAt(el("note")), "self");
    assert.equal(await app.hitAt(el("pause")), "self");
    await click("reply", true);
    assert.equal(await app.ev(`document.activeElement === ${el("note")}`), true);
    await app.type("重试通知编号会变化");
    await click("note-send");
    await app.until(`!!${el("intervention")}`);
    assert.equal(data.length, 3);
    await click("mine");
    await app.until(`!!${el("close-dialog")}`);
    await app.key("Escape");
    await app.until(`!${el("close-dialog")}`);
    gate.resolve();
    await app.until('!!document.querySelector("#mt-s-6")', 15000);
    assert.equal(data[3].role.name, "工程");
    assert.equal(data[3].interventions[0].quote, 1);
    assert.deepEqual(
      data[3].previous.map((s) => s.id),
      [1],
    );
    assert.ok(
      await app.ev(
        'Array.from(document.querySelectorAll(".mt-avatar")).every(im=>im.naturalWidth>0)',
      ),
    );
    await click("note");
    await app.type("未发送的草稿");
    await app.until(
      `window.kaelvik.meetingView(${JSON.stringify(box.workspace)}).then(v=>v.meetings[0].composing)`,
    );
    finish.resolve();
    await app.until(`!!${el("discard")}`, 15000);
    assert.equal(await app.hitAt(el("discard")), "self");
    assert.equal(data.length, 8);
    await click("discard");
    await app.until('!!document.querySelector(".mt-summary")', 15000);
    assert.equal(data.length, 9);
    assert.equal(JSON.stringify(data).includes("未发送的草稿"), false);
    assert.deepEqual(data.at(-1).interventions[0].answers, [3]);
    await app.resize(1440, 900);
    await app.sleep(250);
    await click("reopen", true);
    await app.until(`!!${el("scene")}`);
    await click("scene", true);
    await app.type("退款跨渠道时怎么处理？");
    await click("next");
    await app.until(`!!${el("seat")}`);
    await click("next");
    await app.until('!!document.querySelector(".mt-step-2 textarea")');
    assert.match(
      await app.ev('document.querySelector(".mt-step-2 textarea").value'),
      /按申请号防重/,
    );
    assert.equal(data.length, 9);
    assert.deepEqual(app.errors, []);
  } catch (error) {
    await app.shot("auto-failure");
    throw error;
  } finally {
    gate.resolve();
    finish.resolve();
    await app.close();
    await model.close();
    box.dispose();
  }
});
