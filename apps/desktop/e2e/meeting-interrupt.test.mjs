import assert from "node:assert/strict";
import { it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

it("interrupts a partial reply, pauses, switches modes and supersedes minutes on late input", async () => {
  const box = sandbox();
  const blocked = Promise.withResolvers();
  const late = Promise.withResolvers();
  let hold = true;
  const seen = [];
  const model = await startModel(async (body, n) => {
    const p = JSON.parse(body.messages.find((m) => m.role === "user").content);
    seen.push(p);
    if (n === 1) return { pieces: ["中断的半句"], pieceDelay: 2600 };
    if (p.rounds) {
      if (p.interventions.length === 2) {
        await late.promise;
        return { text: "过时的纪要" };
      }
      return { text: "新纪要，覆盖重试和并发" };
    }
    if (p.interventions.some((q) => q.replyNow)) return { text: "确认新增约束" };
    if (p.round === 1 && p.role.name === "QA" && hold) {
      hold = false;
      await blocked.promise;
    }
    if (p.round === 2)
      return { text: p.role.name === "QA" ? "#1 同一笔可重试" : "#2 必须用申请号" };
    return { text: "按退款申请号防重" };
  });
  const app = await launch(box, model);
  const el = (name) => `document.querySelector("[data-meet=${name}]")`;
  const click = async (name) => {
    const q = el(name);
    await app.until(`${q}?.disabled===false`, 10000);
    assert.equal(await app.hitAt(q), "self", name);
    await app.click(q);
  };
  const choose = (name, value) => app.setValue(el(name), value, "HTMLSelectElement");
  const project = JSON.stringify(box.workspace);
  const view = `window.kaelvik.meetingView(${project}).then(v=>v.meetings[0])`;
  try {
    await app.resize(1440, 900);
    await app.ev('document.documentElement.dataset.mode="light"');
    await app.ev(`(async()=>{
    const api=window.kaelvik, project=${project};
    const {main:host}=await api.meetingView(project);
    const draft={title:"防重",scene:"处理并发和重试",automatic:true,host,rounds:2,material:"",blind:true,budget:60000,
      seats:["Dev","QA"].map(name=>({id:name,name,duty:"独立评估",output:"意见",model:host,locked:true}))};
    const saved=await api.meeting({project,id:"",revision:0,type:"save",draft});
    await api.meeting({project,id:saved.id,revision:saved.revision,type:"round"});
  })()`);
    await app.click('document.querySelector("[data-nav=meetings]")');
    await click("row");
    await app.until(`!!${el("stream")}`);
    await choose("timing", "cut");
    await choose("target", "QA");
    await click("note");
    await app.type("检查重试");
    await app.key("Enter");
    await app.until('!!document.querySelector(".mt-fragment")');
    await app.until(`${view}.then(m=>m.speeches.length===2&&m.pending.includes("QA"))`, 12000);
    await choose("mode", "manual");
    await app.until(`${el("mode")}.value==="manual" && !${el("pause")}.disabled`);
    await click("pause");
    await app.until(`!!${el("retry")}`);
    blocked.resolve();
    const count = seen.length;
    await click("note");
    await app.type("还要考虑进程并发");
    await click("note-send");
    await app.until(`${view}.then(m=>m.interventions?.length===2)`);
    assert.equal(seen.length, count);
    await app.shot("paused-with-question");
    await click("retry");
    await app.until(`!!${el("round")}`, 14000);
    await choose("mode", "auto");
    await app.until(`${view}.then(m=>m.phase==="summary")`, 12000);
    await app.until(`${el("mode")}.disabled && !${el("timing")}`);
    await choose("target", "Dev");
    await click("note");
    await app.type("补充验收条件");
    await click("note-send");
    await app.until('!!document.querySelector(".mt-summary")', 15000);
    late.resolve();
    const m = await app.ev(view);
    assert.match(m.summary, /新纪要/);
    assert.equal(m.speeches.filter((s) => !s.answers).length, 4);
    assert.deepEqual(
      m.interventions.map((q) => q.remaining),
      [[], [], []],
    );
    assert.equal(seen.filter((p) => p.rounds).length, 2);
    assert.equal(JSON.stringify(seen).includes("中断的半句"), false);
    assert.deepEqual(app.errors, []);
  } catch (error) {
    await app.shot("interrupt-failure");
    throw error;
  } finally {
    blocked.resolve();
    late.resolve();
    await app.close();
    await model.close();
    box.dispose();
  }
});
