import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

const el = (name, i = 0) => `document.querySelectorAll('[data-meet="${name}"]')[${i}]`;
const seats = [
  { name: "后端工程师", model: "m1", duty: "限定事务边界", output: "防重设计" },
  { name: "财务审核", model: "m2", duty: "检查分次退款", output: "反例和金额" },
];
const prompt = (body) => body.messages.find((m) => m.role === "user")?.content;
function answer(body) {
  if (!JSON.stringify(body.messages).includes("private design meeting"))
    return { text: "已核实退款申请号，建议先加唯一约束。" };
  const data = JSON.parse(prompt(body));
  const json = (v) => ({ text: JSON.stringify(v), thinking: "DO_NOT_SHARE_REASONING" });
  if (data.available)
    return {
      thinking: "DO_NOT_SHARE_REASONING",
      pieces: ['{"seats":', `${JSON.stringify(seats)}}`],
      pieceDelay: 650,
    };
  if (data.rounds) {
    const footer = JSON.stringify({
      tasks: [
        { title: "核对协议", text: "只读检查退款申请号的规则", refs: [3] },
        { title: "准备修改方案", text: "只拟定防重改动计划", refs: [5] },
      ],
    });
    return {
      pieces: [
        "## 结论\n采用退款申请号作为唯一键。**#3** 指出了分次退款的问题，＃5 修正了原方案。\n![忽略](https://example.invalid/a.png)",
        `\n\n\`\`\`json\n${footer}\n\`\`\``,
      ],
      pieceDelay: 650,
    };
  }
  const first = data.role.name === seats[0].name;
  if (data.round === 1 && first)
    return {
      thinking: "DO_NOT_SHARE_REASONING",
      pieces: ['{"text":"按订单号防重。', '需要在入账时检查。","kind":"提案","refs":[]}'],
      pieceDelay: 1200,
    };
  if (data.round === 1)
    return json({
      text: first ? "按订单号防重。" : "一张订单可以退款两次。",
      kind: "提案",
      refs: [],
    });
  if (data.round === 2)
    return { text: first ? "#2 如何识别分次退款？" : "#1 订单号会误拦第二笔退款。" };
  return json({
    text: first ? "改用退款申请号做唯一键。" : "保留对账记录。",
    kind: "修正",
    refs: [first ? 4 : 3],
  });
}
it("lets an available model take its next seat while another model is still thinking", async () => {
  const box = sandbox();
  const gate = Promise.withResolvers();
  const model = await startModel(async (body) => {
    if (body.model === "slow") await gate.promise;
    return { text: JSON.parse(prompt(body)).role.name };
  });
  const app = await launch(box, model);
  try {
    const project = JSON.stringify(box.workspace);
    await app.ev(`(async()=>{
      const api=window.kaelvik;
      const [fast]=(await api.settings()).models;
      await api.saveSettings({models:[{...fast,apiKey:""},{name:"Slow",baseUrl:fast.baseUrl,model:"slow",apiKey:"test",contextTokens:64000}],roles:{main:fast.id}});
      const slow=(await api.settings()).models[1];
      const draft={title:"讨论",scene:"验证角色并发",host:fast.id,rounds:3,material:"",blind:true,budget:60000,
        seats:[fast,slow,fast].map((m,i)=>({id:"s"+i,model:m.id,name:"角色"+i,duty:"独立设计",output:"建议",locked:true}))};
      const saved=await api.meeting({project:${project},id:"",revision:0,type:"save",draft});
      await api.meeting({project:${project},id:saved.id,revision:saved.revision,type:"round"});
    })()`);
    const view = `window.kaelvik.meetingView(${project}).then(v=>v.meetings[0])`;
    await app.until(`${view}.then(m=>m.speeches.length===2)`, 10000);
    const mid = await app.ev(view);
    assert.deepEqual(
      mid.speeches.map((s) => s.id),
      [1, 3],
    );
    assert.deepEqual(mid.pending, ["s1"]);
    assert.ok(model.requests.every((req) => JSON.parse(prompt(req)).previous.length === 0));
    gate.resolve();
    await app.until(`${view}.then(m=>m.status==="waiting")`, 10000);
    assert.deepEqual(
      (await app.ev(view)).speeches.map((s) => s.id),
      [1, 2, 3],
    );
  } finally {
    gate.resolve();
    await app.close();
    await model.close();
    box.dispose();
  }
});

it("keeps rounds independent, archives minutes and sends only confirmed follow-up work", async () => {
  const box = sandbox({ "refund.md": "退款申请号" });
  const model = await startModel(answer);
  let app;
  const click = async (name, i = 0) => {
    const q = el(name, i);
    await app.until(`!!${q} && !${q}.disabled`, 12000);
    await app.ev(`${q}.scrollIntoView({block:"nearest"})`);
    assert.equal(await app.hitAt(q), "self", name);
    await app.click(q);
  };
  const state = () =>
    app.ev(`window.kaelvik.meetingView(${JSON.stringify(box.workspace)}).then(v=>v.meetings[0])`);
  const nav = () => app.click(`document.querySelector('[data-nav="meetings"]')`);
  try {
    app = await launch(box, model);
    const secondId = await app.ev(`(async()=>{
      const current=await window.kaelvik.settings();
      const first=current.models[0];
      const saved=await window.kaelvik.saveSettings({
        models:[
          {id:first.id,name:"Planner",baseUrl:first.baseUrl,model:first.model,apiKey:"",contextTokens:first.contextTokens},
          {name:"Reviewer",baseUrl:first.baseUrl,model:"second-model",apiKey:"test-model",contextTokens:128000},
        ],roles:{main:first.id},
      });
      if(typeof saved==="string")throw Error(saved);
      return (await window.kaelvik.settings()).models[1].id;
    })()`);
    await app.resize(1280, 820);
    await nav();
    await click("new");
    await click("title");
    await app.type("退款回调重复入账，如何防重？");
    await click("scene");
    const sample = `sk-${"x9Y8".repeat(9)}`;
    const password = "Zx19q29s0119280";
    await app.type("ERP 订单允许多笔合法退款，渠道可能重复回调。如何区分分次退款和重复通知？");
    await click("next");
    await app.until(`!!${el("recommending")}?.textContent.includes("正在生成角色")`);
    assert.match(await app.ev(`${el("recommending")}.textContent`), /Planner.*秒/);
    await app.until(`!!${el("seat", 1)}`, 12000);
    await app.shot("meeting-roles");
    await click("next");
    await app.until(`!!document.querySelector(".mt-step-2")`);
    await click("manual-round");
    const material = 'document.querySelector(".mt-step-2 textarea")';
    await app.setValue(
      material,
      `测试凭据 ${sample}\npassword = "${password}"`,
      "HTMLTextAreaElement",
    );
    await app.until(`${material}.value.includes("password")`);
    await click("next");
    await app.until(`!!${el("stream")} && !!${el("speech")}`, 10000);
    assert.match(await app.ev(`${el("speech")}.textContent`), /财务审核/);
    assert.match(await app.ev(`${el("stream")}.textContent`), /^按订单号防重。/);
    assert.doesNotMatch(await app.ev("document.body.innerText"), /DO_NOT_SHARE_REASONING/);
    assert.equal((await state()).status, "running");
    await app.shot("meeting-live");
    await app.until(`!!${el("round")}`, 12000);
    assert.equal((await state()).speeches.length, 2);
    assert.match(JSON.parse(prompt(model.requests[1])).material, /测试凭据/);
    for (const body of model.requests.slice(1, 3))
      assert.deepEqual(JSON.parse(prompt(body)).previous, []);
    await click("note");
    await app.type("不能增加中间件");
    await click("next-note");
    await click("round");
    await app.until(`!!${el("speech", 3)} && !!${el("round")}`, 12000);
    await app.shot("meeting-challenge");
    const second = JSON.parse(prompt(model.requests[4]));
    assert.equal(second.previous.length, 2);
    assert.equal(second.previous[0].model, undefined);
    assert.match(second.notes[0].text, /中间件/);
    await click("round");
    await app.until(`!!${el("follow")}`, 12000);
    await click("summary");
    await app.until(`${el("stream")}?.textContent.includes("采用退款申请号") === true`, 12000);
    assert.doesNotMatch(await app.ev(`${el("stream")}.textContent`), /tasks|核对协议/);
    await app.until(`!!${el("minutes")}`, 12000);
    await app.shot("meeting-minutes");
    assert.equal(await app.ev(`${el("minutes")}.querySelector("h2").textContent`), "结论");
    assert.equal(await app.ev(`${el("minutes")}.querySelectorAll("img,a").length`), 0);
    assert.deepEqual(
      await app.ev(`Array.from(${el("minutes")}.querySelectorAll("button"),b=>b.textContent)`),
      ["#3", "＃5"],
    );
    assert.equal(model.requests.length, 8);
    assert.equal(model.requests[0].model, "scripted");
    assert.equal(model.requests[7].model, "scripted");
    for (const req of model.requests.slice(1, 7)) {
      assert.equal(
        req.model,
        JSON.parse(prompt(req)).role.name === seats[0].name ? "scripted" : "second-model",
      );
    }
    assert.ok(model.requests.every((req) => !JSON.stringify(req).includes(sample)));
    assert.ok(model.requests.every((req) => !JSON.stringify(req).includes(password)));
    assert.ok(
      model.requests.every(
        (body) =>
          !body.tools?.length && !JSON.stringify(body.messages).includes("DO_NOT_SHARE_REASONING"),
      ),
    );
    const saved = await state();
    assert.equal(saved.tasks.length, 2);
    assert.doesNotMatch(saved.summary, /tasks|核对协议/);
    assert.equal(saved.tokens, 880);
    assert.ok(saved.tasks.every((task) => task.mode === "save" && task.status === "draft"));
    const folder = join(box.data, "meetings");
    const file = join(folder, readdirSync(folder)[0], `${saved.id}.bin`);
    assert.ok(!readFileSync(file).includes(Buffer.from("退款")));
    await app.close();
    app = await launch(box, model);
    await nav();
    await click("row");
    await click("task-row", 1);
    await app.setValue(el("task-mode"), "plan", "HTMLSelectElement");
    await app.until(`!!${el("task-model")}`);
    await app.setValue(el("task-model"), secondId, "HTMLSelectElement");
    await app.setValue(el("task-dependency"), saved.tasks[0].id, "HTMLSelectElement");
    await app.until(`${el("task-dispatch")}?.disabled===true`);
    await click("task-save");
    await click("task-row");
    await app.setValue(el("task-mode"), "read", "HTMLSelectElement");
    assert.equal(model.requests.length, 8);
    await click("task-dispatch");
    await app.until(`!!${el("task-accept")}`, 20000);
    await app.shot("meeting-return");
    assert.equal(model.requests.length, 9);
    assert.match(JSON.stringify(model.requests.at(-1).messages), /核对协议/);
    assert.doesNotMatch(JSON.stringify(model.requests.at(-1).messages), /只拟定防重改动计划/);
    await click("task-accept");
    await click("task-row", 1);
    await click("task-dispatch");
    await app.until(`!!document.querySelector('.gate.plan')`, 15000);
    assert.equal(model.requests.length, 10);
    assert.equal(model.requests.at(-1).model, "second-model");
    assert.match(JSON.stringify(model.requests.at(-1).messages), /已核实退款申请号/);
    assert.equal((await state()).tasks[0].accepted, true);
    await click("return-meeting");
    await app.until(`!!${el("minutes")}`);
    assert.equal(model.requests.length, 10);
    assert.deepEqual(app.errors, []);
  } catch (error) {
    await app?.shot("meeting-failure");
    if (app) console.log(await app.ev("document.body.innerText.slice(-540)"), app.errors);
    throw error;
  } finally {
    await app?.close();
    await model.close();
    box.dispose();
  }
});
