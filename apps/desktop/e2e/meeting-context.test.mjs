import assert from "node:assert/strict";
import { it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

const el = (name, i = 0) => `document.querySelectorAll('[data-meet="${name}"]')[${i}]`;
const count = (name) => `document.querySelectorAll('[data-meet="${name}"]').length`;
const secret = `sk-${"x9Y8".repeat(9)}`;
const meeting = (body) => JSON.stringify(body.messages).includes("private design meeting");
const payload = (body) => JSON.parse(body.messages.find((m) => m.role === "user").content);
const minutes = {
  tasks: [{ title: "补充测试", text: "覆盖重复回调", refs: [5] }],
  conclusion: "先按退款申请号去重，上线前回放一次分次退款。",
  disputes: [
    {
      topic: "渠道不返回申请号时怎么办",
      positions: [
        { view: "退回到订单号加金额", refs: [3] },
        { view: "直接转人工核对", refs: [4] },
      ],
      settle: "统计近三个月缺少申请号的回调占比",
    },
    { topic: "没有出处的分歧", positions: [{ view: "甲", refs: [99] }] },
  ],
  minority: [{ view: "暂不改动，先加告警", reason: "不能阻止多退", refs: [2] }],
  overturn: "渠道确认申请号会重复使用。",
};

it("takes an edited conversation excerpt to a meeting and shows what stayed disputed", async () => {
  const box = sandbox();
  const model = await startModel((body) => {
    if (!meeting(body)) return { text: "建议用退款申请号做唯一键。" };
    const p = payload(body);
    if (p.available)
      return {
        text: JSON.stringify({
          seats: ["工程", "测试"].map((name) => ({ name, duty: `${name}审查`, model: "m1" })),
        }),
      };
    if (p.rounds)
      return {
        text: `## 纪要\n按退款申请号去重 #5\n\n\`\`\`json\n${JSON.stringify(minutes)}\n\`\`\``,
      };
    const first = p.role.name === "工程";
    if (p.round === 1) return { text: first ? "按订单号去重" : "先加告警" };
    if (p.round === 2) return { text: first ? "#2 告警拦不住多退" : "#1 分次退款会被误拦" };
    return first
      ? { text: "#4 说得对，改用退款申请号。\n[revise: #4]" }
      : { text: "#3 同意大家的看法。\n[withdraw]" };
  });
  const app = await launch(box, model);
  const press = async (name, i = 0) => {
    const q = el(name, i);
    await app.until(`${q}?.disabled===false`, 15000);
    await app.ev(`${q}.scrollIntoView({block:"nearest"})`);
    assert.equal(await app.hitAt(q), "self", name);
    await app.click(q);
  };
  const fits = async (label) =>
    assert.ok(
      await app.ev(
        'document.querySelector(".mt-scroll").scrollWidth <= document.querySelector(".mt-scroll").clientWidth + 1',
      ),
      label,
    );
  try {
    await app.resize(640, 480);
    assert.equal(await app.ev(count("discuss")), 0);
    await app.say(`退款回调重复了怎么防重？测试密钥 ${secret}`);
    await app.until(`${count("discuss")}===1`);
    await app.shot("discuss-entry-small");
    await press("discuss");
    await app.until(`!!${el("context-text")}`, 10000);
    const excerpt = await app.ev(`${el("context-text")}.value`);
    assert.match(excerpt, /怎么防重/);
    assert.match(excerpt, /建议用退款申请号做唯一键/);
    assert.ok(!excerpt.includes(secret));
    assert.match(await app.ev(`${el("context")}.textContent`), /已隐去 1 处敏感内容/);
    assert.match(await app.ev(`${el("one-model")}.textContent`), /只有一个可用模型/);
    await fits("home with an excerpt");
    await press("context-text");
    await app.shot("discuss-home-small");
    await app.resize(1280, 820);
    await app.sleep(250);
    await app.setValue(el("context-text"), `${excerpt}\n只讨论退款`, "HTMLTextAreaElement");
    await app.click('document.querySelector(".mt-prompt textarea")');
    await app.type("按申请号去重是否可靠？还要支持分次退款和渠道重复回调。");
    await app.shot("discuss-home");
    await press("direct");
    await app.until(`!!${el("minutes")}`, 30000);

    const asked = model.requests.filter(meeting);
    assert.equal(asked.length, 8);
    assert.equal(payload(asked[0]).material, undefined);
    for (const body of asked.slice(1)) assert.match(payload(body).material, /只讨论退款$/);
    assert.ok(asked.every((body) => !JSON.stringify(body).includes(secret)));
    const [m] = await app.ev(
      `window.kaelvik.meetingView(${JSON.stringify(box.workspace)}).then(v=>v.meetings)`,
    );
    assert.equal(m.budget, 70000);

    assert.equal(await app.ev(count("dispute")), 1);
    const findings = await app.ev(`${el("findings")}.innerText`);
    for (const part of [
      "渠道不返回申请号时怎么办",
      "#3 工程",
      "#4 测试",
      "统计近三个月缺少申请号的回调占比",
      "另有 1 条没有指向有效发言",
      "暂不改动，先加告警",
      "渠道确认申请号会重复使用",
      "同一个模型",
    ])
      assert.ok(findings.includes(part), part);
    const stances = await app.ev(`${el("stances")}.innerText`);
    assert.match(stances, /#5 工程\s*修改主张\s*依据\s*#4 测试/);
    assert.match(stances, /#6 测试\s*撤回主张\s*未说明依据/);
    await app.shot("findings");
    await app.resize(640, 480);
    await app.sleep(250);
    await fits("minutes with findings");
    await app.shot("findings-small");
    await app.resize(1280, 820);
    await app.ev(`${el("stances")}.querySelector("button").scrollIntoView({block:"center"})`);
    await app.click(`${el("stances")}.querySelector("button")`);
    await app.until(`${count("stance")}===2`, 8000);
    assert.equal(await app.ev(`${el("stance")}.dataset.stance`), "revise");
    assert.equal(await app.ev(count("no-basis")), 1);
    assert.doesNotMatch(await app.ev("document.body.innerText"), /\[(revise|withdraw)/);
    await app.shot("stances");
    assert.deepEqual(app.errors, []);
  } catch (error) {
    await app.shot("context-failure");
    throw error;
  } finally {
    await app.close();
    await model.close();
    box.dispose();
  }
});

it("starts without the conversation once the person leaves it out", async () => {
  const box = sandbox();
  const model = await startModel(() => ({ text: "建议用退款申请号。" }));
  const app = await launch(box, model);
  try {
    await app.resize(1280, 820);
    await app.say("怎么防重？");
    await app.click(el("discuss"));
    await app.until(`!!${el("context-text")}`, 10000);
    await app.click(el("context-remove"));
    await app.until(`!${el("context")}`);
    await app.until(`${el("new")}?.disabled===false`);
    await app.click(el("new"));
    await app.until(`!!${el("scene")}`);
    await app.click(el("scene"));
    await app.type("只讨论防重方案，不带对话内容。");
    await app.click(el("manual"));
    await app.click(el("next"));
    await app.click(el("defaults"));
    await app.until(`${count("seat")}===3 && !!${el("one-model")}`);
    await app.shot("one-model-roles");
    await app.click(el("next"));
    const material = 'document.querySelector(".mt-step-2 textarea")';
    await app.until(`!!${material}`);
    assert.equal(await app.ev(`${material}.value`), "");
    assert.equal(
      await app.ev(`document.querySelector(".mt-step-2 input[type=number]").value`),
      "60000",
    );
    assert.deepEqual(app.errors, []);
  } catch (error) {
    await app.shot("context-removed-failure");
    throw error;
  } finally {
    await app.close();
    await model.close();
    box.dispose();
  }
});
