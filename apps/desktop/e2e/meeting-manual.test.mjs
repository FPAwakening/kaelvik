import assert from "node:assert/strict";
import { test } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

const field = (name) => `document.querySelector('[data-meet="${name}"]')`;

test("offers guidance and editable local roles when a brief request returns no assignments", async () => {
  const box = sandbox();
  const model = await startModel((_body, n) => {
    if (n <= 2) return { text: '{"seats":[]}' };
    if (n === 3) return { thinking: "INTERNAL_ONLY" };
    if (n <= 5) return { status: 429, error: "INTERNAL_ONLY", retryAfterMs: 10 };
    return { text: n === 6 ? "先确认验收标准，再讨论覆盖范围。" : "按风险给测试项排序。" };
  });
  const app = await launch(box, model);
  const press = async (name) => {
    const q = field(name);
    await app.until(`${q}?.disabled===false`, 12000);
    await app.ev(`${q}.scrollIntoView({block:"nearest"})`);
    assert.equal(await app.hitAt(q), "self");
    await app.click(q);
  };
  try {
    await app.resize(1280, 820);
    await app.click('document.querySelector("[data-nav=meetings]")');
    await press("new");
    await press("title");
    await app.type("讨论");
    await press("scene");
    await app.type("测试");
    await app.until(`!!${field("guidance")}`);
    assert.equal(model.requests.length, 0);
    await app.shot("meeting-hint");
    await press("next");
    await app.until(
      `!!${field("scene")} && document.body.innerText.includes("主模型没给出可用的分工")`,
      12000,
    );
    assert.equal(await app.ev(`${field("scene")}.value`), "测试");
    await press("example");
    assert.match(await app.ev(`${field("scene")}.value`), /测试[\s\S]*退款/);
    await app.setValue(field("scene"), "测试", "HTMLTextAreaElement");
    await press("defaults");
    await app.until(`document.querySelectorAll('[data-meet="seat"]').length===3`);
    assert.equal(model.requests.length, 2);
    await app.resize(1120, 820);
    await press("next");
    await app.until('!!document.querySelector(".mt-step-2")');
    await press("manual-round");
    await press("next");
    await app.until(`!!${field("retry")}`, 15000);
    const failures = await app.ev(
      `Array.from(document.querySelectorAll(".mt-failure"), el=>el.textContent)`,
    );
    assert.equal(failures.length, 2);
    assert.match(failures[0], /架构师.*思考过程/);
    assert.match(failures[1], /测试工程师.*HTTP 429/);
    assert.doesNotMatch(await app.ev("document.body.innerText"), /INTERNAL_ONLY/);
    await app.shot("meeting-failures");
    await press("focus");
    await app.until(`!!${field("close-dialog")}`);
    await app.click('document.querySelector("[data-nav=meetings]")');
    await app.until(`!${field("close-dialog")}`, 4000);
    await press("retry");
    await app.until(`!!${field("round")}`, 15000);
    assert.equal(model.requests.length, 8);
    assert.equal(await app.ev('document.querySelectorAll("[data-meet=speech]").length'), 3);
    const names = model.requests
      .slice(2)
      .map((req) => JSON.parse(req.messages.find((m) => m.role === "user").content).role.name);
    assert.deepEqual(names, [
      "架构师",
      "测试工程师",
      "测试工程师",
      "审核员",
      "架构师",
      "测试工程师",
    ]);
    assert.deepEqual(app.errors, []);
  } finally {
    await app.close();
    await model.close();
    box.dispose();
  }
});

test("manual meeting keeps one model per role at 640x480 and retries only the missed seat", async () => {
  const box = sandbox();
  const model = await startModel((_body, n) => {
    if (n === 2)
      return {
        thinking: "private thoughts",
        text: '{"text":"partial answer',
        finishReason: "length",
      };
    return {
      text: JSON.stringify({
        text: n === 1 ? "Separate refunds by transaction id." : "Also check concurrent retries.",
        refs: n === 4 ? [2] : n === 5 ? [1] : n === 6 ? [4] : n === 7 ? [3] : n === 8 ? [5] : [],
      }),
    };
  });
  const app = await launch(box, model);
  async function press(name, scroll = true, done) {
    const node = field(name);
    await app.until(`${node}?.disabled === false`, 10000);
    if (scroll) await app.ev(`${node}.scrollIntoView({block:"center"})`);
    assert.equal(await app.hitAt(node), "self", name);
    await app.click(node, done === undefined ? undefined : { until: done });
  }
  async function enter(name, text) {
    await press(name);
    await app.type(text);
  }
  try {
    await app.resize(1280, 820);
    await app.click("document.querySelector('[data-nav=\"meetings\"]')");
    await app.until(`!!${field("new")}`, 10000);
    await app.shot("meeting-library");
    await app.resize(640, 480);
    await app.sleep(350);
    await press("new");
    await enter("title", "Refund safeguards");
    await enter("scene", "A refund webhook may retry.");
    await press("manual");
    await press("next", false);
    for (const name of ["Engineer", "Reviewer"]) {
      await press("add");
      await enter("role-name", name);
      await enter("role-duty", `${name} review`);
      await enter("role-output", "Return one proposal.");
      await app.shot("meeting-role-small");
      await press("role-save", false);
      await app.until(`!${field("role-save")}`, 5000);
    }
    await app.shot("meeting-setup-small");
    assert.equal(model.requests.length, 0);
    assert.equal(
      await app.ev('document.querySelectorAll(\'[data-meet="lock"][aria-pressed="true"]\').length'),
      2,
    );
    await press("next", false);
    await app.until("!!document.querySelector('.mt-columns')");
    await press("manual-round");
    await app.shot("meeting-confirm-small");
    await press("next", false);
    await app.until(`!!${field("retry")}`, 15000);
    assert.match(await app.ev(`${field("failure")}.textContent`), /输出上限/);
    assert.doesNotMatch(await app.ev("document.body.textContent"), /private thoughts/);
    await press("focus", false);
    await app.until(`!!${field("close-dialog")}`);
    await app.shot("meeting-focus");
    assert.ok(await app.ev(`${field("close-dialog")}.getBoundingClientRect().top >= 42`));
    await press("close-dialog", false);
    await app.until(`!${field("close-dialog")}`);
    await press("focus", false);
    await app.key("Escape");
    await app.until(`!${field("close-dialog")}`);
    await press("focus", false);
    await press("close-focus", false);
    await app.shot("meeting-paused-small");
    assert.equal(model.requests.length, 2);
    assert.equal(await app.ev("document.querySelectorAll('[data-meet=\"speech\"]').length"), 1);
    await press("retry", false);
    await app.until(`!!${field("round")}`, 15000);
    assert.equal(model.requests.length, 3);
    assert.equal(await app.ev("document.querySelectorAll('[data-meet=\"speech\"]').length"), 2);
    assert.equal(await app.hitAt(field("round")), "self");
    assert.equal(
      await app.ev(
        'document.querySelector(".mt-transcript").scrollWidth <= document.querySelector(".mt-transcript").clientWidth + 1',
      ),
      true,
    );
    await app.shot("meeting-recovered-small");
    await press("round", false);
    await app.until(`!!document.querySelector("#mt-s-4") && !!${field("round")}`, 15000);
    assert.equal(await app.hitAt('document.querySelector("#mt-r-2 h3")'), "self");
    await app.shot("meeting-questions-small");
    await press("round", false);
    await app.until(`!!${field("follow")}`, 15000);
    const first = 'document.querySelector(".mt-dialog input[type=checkbox]")';
    await press("follow", false, `!!${first}`);
    assert.equal(await app.hitAt(first), "self");
    await app.click(first);
    await enter("follow-text", "Which evidence is missing?");
    await app.shot("meeting-follow-small");
    await press("ask", false);
    await app.until(`!!document.querySelector("#mt-s-7") && !!${field("follow")}`, 15000);
    assert.equal(model.requests.length, 8);
    const requested = JSON.parse(
      model.requests.at(-1).messages.find((msg) => msg.role === "user").content,
    );
    assert.equal(requested.role.name, "Reviewer");
    assert.equal(requested.notes.at(-1).text, "Which evidence is missing?");
    assert.match(
      await app.ev('document.querySelector("#mt-r-4").textContent'),
      /Which evidence is missing/,
    );
    await app.shot("meeting-follow-result-small");
    await app.resize(1280, 820);
    await app.shot("meeting-follow-result");
    assert.deepEqual(app.errors, []);
  } catch (error) {
    await app.shot("meeting-manual-failure");
    throw error;
  } finally {
    await app.close();
    await model.close();
    box.dispose();
  }
});
