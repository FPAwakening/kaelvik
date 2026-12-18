import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

/** Requests the scripted model saw, so the effort picker's effect can be checked. */
const seen = [];

function script(body) {
  seen.push(body);
  const last = lastOf(body);
  if (last.text.includes("慢慢")) {
    return {
      pieces: Array.from({ length: 90 }, (_, index) => `第 ${index} 行输出，用来拖住这一轮。\n\n`),
      pieceDelay: 35,
    };
  }
  if (last.text.includes("继续")) return { text: "继续做完了。" };
  if (last.text.includes("第二句")) return { text: "第二句完成。" };
  if (last.text.includes("想一想")) return { text: "想好了。" };
  return { text: "好的。" };
}

describe("pause and thinking effort", () => {
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox();
    model = await startModel(script);
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("pauses a run, keeps the queued message, and carries on from the notice", async () => {
    await app.say("慢慢输出", { wait: false });
    await app.until(`!!document.querySelector('.composer .send-btn[aria-label="停止"]')`);
    // A message sent while the run is still going waits in the queue.
    await app.say("第二句", { wait: false, queue: true });
    await app.until(`document.querySelectorAll(".queue .tag").length === 1`);
    // Several can wait: each row keeps its own steer/edit/remove actions.
    await app.say("多排一条再撤掉", { wait: false, queue: true });
    await app.until(`document.querySelectorAll(".queue .tag").length === 2`);
    await app.ev(
      `[...document.querySelectorAll(".queue .item")].at(-1).querySelector('.icon-btn[aria-label="取消这条排队消息"]').click()`,
    );
    await app.until(`document.querySelectorAll(".queue .tag").length === 1`);
    await app.ev(
      `[...document.querySelectorAll(".composer .btn")].find((b) => b.textContent === "暂停").click()`,
    );
    await app.until(`document.querySelector(".thread .notice:not(.quiet)") !== null`);
    assert.match(await app.notice(), /已暂停/);
    // Pausing must not drop what was waiting: the queued message is still there.
    assert.equal(await app.ev(`document.querySelectorAll(".queue .tag").length`), 1);
    // Carrying on from the notice runs the continue prompt, then the queued message.
    await app.ev(
      `[...document.querySelectorAll(".thread .notice .btn")].find((b) => b.textContent === "继续执行").click()`,
    );
    await app.settle();
    const replies = await app.ev(
      `JSON.stringify([...document.querySelectorAll(".thread .msg.assistant")].map((el) => el.innerText))`,
    );
    assert.ok(replies.includes("继续做完了。"));
    assert.ok(replies.includes("第二句完成。"));
  });

  it("sends the picked thinking effort on the next request", async () => {
    await app.pick(`document.querySelector('button[aria-label="本会话的思考强度"]')`, "思考 · 高");
    seen.length = 0;
    await app.say("想一想");
    assert.equal(await app.reply(), "想好了。");
    assert.equal(seen.at(-1)?.reasoning_effort, "high");
  });
});
