import assert from "node:assert/strict";
import { it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

const el = (name) => `document.querySelector('[data-meet="${name}"]')`;
const meeting = (body) => JSON.stringify(body.messages).includes("private design meeting");
const payload = (body) => JSON.parse(body.messages.find((m) => m.role === "user").content);
const system = (body) => body.messages.find((m) => m.role === "system")?.content ?? "";
const long = (what) => `${what}：${"需要核对渠道回调、退款流水和对账结果。".repeat(6)}`;

it("starts with the rounds and limit chosen on the home page and keeps the paused page where the person scrolls", async () => {
  const box = sandbox();
  const model = await startModel((body) => {
    if (!meeting(body)) return { text: "好的。" };
    const p = payload(body);
    if (p.available)
      return {
        text: JSON.stringify({
          seats: ["工程", "测试", "财务"].map((name) => ({
            name,
            duty: `${name}审查`,
            model: "m1",
          })),
        }),
      };
    if (p.rounds)
      return {
        text: `## 纪要\n${Array.from({ length: 80 }, (_, i) => `第 ${i + 1} 条记录 #1`).join("\n")}`,
        finishReason: "length",
      };
    const target = /Start with (#\d+)/.exec(system(body))?.[1];
    if (target) return { text: `${target} ${long("质询")}` };
    if (p.round === 1) return { text: long("提案") };
    return { text: `${long("回应")}\n[retain]` };
  });
  const app = await launch(box, model);
  try {
    await app.resize(1280, 720);
    await app.open("多模型会议");
    await app.until(`!!${el("direct")}`, 10000);
    assert.equal(await app.ev(`${el("start-budget")}.value`), "60000");
    await app.setValue(el("rounds"), "4", "HTMLSelectElement");
    await app.until(`${el("start-budget")}.value === "80000"`);
    await app.setValue(el("start-budget"), "150000");
    await app.click('document.querySelector(".mt-prompt textarea")');
    await app.type("按申请号去重是否可靠？");
    await app.until(`document.querySelector(".mt-prompt").innerText.includes("4 轮")`);
    await app.shot("start-options");
    await app.click(el("direct"));
    const recovery = 'document.getElementById("mt-recovery")';
    await app.until(`!!${recovery}`, 60000);

    const [m] = await app.ev(
      `window.kaelvik.meetingView(${JSON.stringify(box.workspace)}).then(v=>v.meetings)`,
    );
    assert.equal(m.rounds, 4);
    assert.equal(m.budget, 150000);
    assert.deepEqual(
      [1, 2, 3, 4].map((round) => m.speeches.filter((s) => s.round === round).length),
      [3, 3, 3, 3],
    );
    const fourth = m.speeches.filter((s) => s.round === 4);
    const third = m.speeches.filter((s) => s.round === 3).map((s) => s.id);
    assert.ok(fourth.every((s) => s.refs.length === 1 && third.includes(s.refs[0])));
    assert.ok(fourth.every((s) => s.stance === undefined));
    assert.match(await app.ev(`${el("failure")}.textContent`), /输出上限/);

    const panel = 'document.querySelector(".mt-transcript")';
    const top = () => app.ev(`Math.round(${panel}.scrollTop)`);
    const bottom = () => app.ev(`${panel}.scrollHeight - ${panel}.clientHeight`);
    const centre = await app.ev(
      `(() => { const r = ${panel}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    );
    const wheel = async (deltaY) => {
      await app.wheel(centre.x, centre.y, deltaY);
      await app.sleep(300);
    };
    const summary = `${recovery}.querySelector("details summary")`;
    await app.ev(`${summary}.scrollIntoView({ block: "center" })`);
    await app.click(summary);
    await app.until(`${recovery}.querySelector("details").open`);
    // While paused the page is polled every three seconds; each poll used to pull it back.
    for (let i = 0; i < 30 && (await top()) < (await bottom()) - 2; i += 1) await wheel(600);
    assert.ok((await top()) >= (await bottom()) - 2, "reached the end of the opened fragment");
    await app.sleep(3500);
    assert.ok((await top()) >= (await bottom()) - 2, "stayed at the end");
    await wheel(-120);
    const nudged = await top();
    assert.ok(nudged < (await bottom()) - 60, "the wheel moved the page up");
    await app.sleep(3500);
    assert.ok(Math.abs((await top()) - nudged) <= 2, "a small scroll up stays where it went");
    for (let i = 0; i < 12; i += 1) await wheel(-600);
    const latest = 'document.querySelector(".mt-latest")';
    await app.until(`!!${latest}`);
    await app.click(latest);
    await app.sleep(3500);
    assert.ok((await top()) >= (await bottom()) - 2, "the latest stays in view");
    await app.shot("paused-scroll");
    assert.deepEqual(app.errors, []);
  } catch (error) {
    await app.shot("scroll-failure");
    throw error;
  } finally {
    await app.close();
    await model.close();
    box.dispose();
  }
});
