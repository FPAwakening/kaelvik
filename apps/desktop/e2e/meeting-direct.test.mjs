import assert from "node:assert/strict";
import { it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

const el = (name) => `document.querySelector("[data-meet=${name}]")`;
const text = "document.body.innerText";
const scene = "退款回调可能重复到达，怎么避免多退？同一订单还要支持分次退款。";
const payload = (body) => JSON.parse(body.messages.find((m) => m.role === "user").content);
const system = (body) => body.messages.find((m) => m.role === "system").content;
const roles = (models) =>
  JSON.stringify({
    seats: ["工程", "测试"].map((name, i) => ({
      name,
      duty: `${name}审查`,
      output: "一项建议",
      model: models[i],
    })),
  });

function driver(app) {
  return async (name, done) => {
    const q = el(name);
    await app.until(`${q}?.disabled===false`, 15000);
    await app.ev(`${q}.scrollIntoView({block:"nearest"})`);
    assert.equal(await app.hitAt(q), "self", name);
    await app.click(q, done === undefined ? undefined : { until: done });
  };
}
async function describeScene(app) {
  const box = 'document.querySelector(".mt-prompt textarea")';
  await app.until(`!!${box}`, 10000);
  await app.click(box);
  await app.type(scene);
}

it("goes from one description to the minutes and gets past a busy service and a bad citation", async () => {
  const box = sandbox();
  const model = await startModel((body, n) => {
    if (n === 1) return { pieces: [roles(["m1", "m1"]), "\n"], pieceDelay: 900 };
    if (n === 2) return { status: 429, error: "slow down", retryAfterMs: 1500 };
    const p = payload(body);
    if (p.rounds)
      return {
        text: '## 结论\n按退款申请号去重 #5\n\n```json\n{"tasks":[{"title":"补充测试","text":"覆盖重复回调","refs":[5]}]}\n```',
      };
    if (n === 5) return { text: "#9 引用了不存在的发言" };
    if (p.round === 1) return { text: "先记录退款申请号" };
    const first = p.role.name === "工程";
    if (p.round === 2) return { text: first ? "#2 怎么识别分次退款？" : "#1 并发时会怎样？" };
    return { text: first ? "#4 用唯一约束" : "#3 按申请号区分" };
  });
  const app = await launch(box, model);
  const press = driver(app);
  try {
    await app.resize(640, 480);
    await app.click('document.querySelector("[data-nav=meetings]")');
    await app.until(`!!${el("direct")}`, 10000);
    assert.equal(await app.ev(`${el("direct")}.disabled`), true);
    await describeScene(app);
    await app.until(`${el("direct")}.disabled===false`);
    assert.equal(await app.hitAt(el("direct")), "self");
    await app.shot("direct-home-small");
    await app.resize(1280, 820);
    await app.sleep(250);
    await app.shot("direct-home");
    await press("direct", `!!${el("recommending")}`);
    await app.until(`${el("recommending")}?.textContent.includes("自动开始讨论")`, 8000);
    assert.equal(await app.ev(`!!${el("next")}`), false);
    await app.shot("direct-roles");
    await app.until(`${el("speaker")}?.textContent.includes("正在重试")`, 15000);
    await app.shot("direct-retrying");
    await app.until(`!!${el("minutes")}`, 30000);
    assert.equal(model.requests.length, 10);
    assert.doesNotMatch(system(model.requests[4]), /previous reply was rejected/);
    assert.match(system(model.requests[5]), /previous reply was rejected/);
    assert.equal(payload(model.requests[5]).role.name, "工程");
    const [m] = await app.ev(
      `window.kaelvik.meetingView(${JSON.stringify(box.workspace)}).then(v=>v.meetings)`,
    );
    assert.equal(m.title, "退款回调可能重复到达，怎么避免多退");
    assert.equal(m.scene, scene);
    assert.equal(m.calls, 10);
    assert.deepEqual(
      m.speeches.map((s) => s.id),
      [1, 2, 3, 4, 5, 6],
    );
    assert.equal(m.direct, undefined);

    await app.shot("minutes-page");
    await app.resize(640, 480);
    await app.sleep(250);
    for (const name of ["reopen", "task-add", "task-row"]) {
      await app.ev(`${el(name)}.scrollIntoView({block:"nearest"})`);
      assert.equal(await app.hitAt(el(name)), "self", name);
    }
    assert.ok(
      await app.ev(
        'document.querySelector(".mt-scroll").scrollWidth <= document.querySelector(".mt-scroll").clientWidth + 1',
      ),
    );
    await app.shot("minutes-page-small");
    await press("task-row");
    await app.until(`!!${el("task-mode")}`);
    await press("back");
    await app.until(`!!${el("minutes")}`);
    assert.deepEqual(app.errors, []);
  } catch (error) {
    await app.shot("direct-failure");
    throw error;
  } finally {
    await app.close();
    await model.close();
    box.dispose();
  }
});

it("waits for the person when a role has no model, and fills standard roles without asking a model", async () => {
  const box = sandbox();
  const model = await startModel(() => ({ text: roles(["m1", "m9"]) }));
  const app = await launch(box, model);
  const press = driver(app);
  try {
    await app.resize(1280, 820);
    await app.click('document.querySelector("[data-nav=meetings]")');
    await describeScene(app);
    await press("direct");
    await app.until(`document.querySelectorAll('[data-meet="seat"]').length===2`, 12000);
    assert.match(await app.ev(text), /没有匹配到可用模型/);
    assert.match(await app.ev(text), /2 个角色 \/ 1 个指定模型/);
    assert.equal(await app.ev(`${el("next")}.disabled`), true);
    await app.shot("direct-held");
    await press("back");

    await describeScene(app);
    await press("new");
    assert.equal(await app.ev(`${el("scene")}.value`), scene);
    assert.equal(await app.ev(`${el("title")}.placeholder`), "退款回调可能重复到达，怎么避免多退");
    await press("manual");
    await press("next");
    await app.until(`${text}.includes("至少需要两个角色")`);
    await app.shot("standard-roles-empty");
    await press("defaults");
    await app.until(`document.querySelectorAll('[data-meet="seat"]').length===3`);
    await press("next");
    await app.until('!!document.querySelector(".mt-step-2")');
    assert.equal(await app.ev(`${el("next")}.disabled`), false);
    assert.match(await app.ev(text), /怎么避免多退/);
    assert.equal(model.requests.length, 1);
    assert.deepEqual(app.errors, []);
  } catch (error) {
    await app.shot("standard-failure");
    throw error;
  } finally {
    await app.close();
    await model.close();
    box.dispose();
  }
});
