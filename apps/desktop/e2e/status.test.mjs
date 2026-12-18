import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

// While a turn is live, the line under it says what is happening right now
// and for how long; once it has ended, the folded work says how much it changed.
describe("the status of a turn", () => {
  let box;
  let model;
  let app;
  const status = () => app.ev(`document.querySelector(".thread .working")?.innerText ?? ""`);
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel((body) => {
      const last = lastOf(body);
      if (last.role === "tool") {
        const tag = /^\[a\.txt#([0-9a-f]+)\]\n/.exec(last.text)?.[1];
        if (tag !== undefined) {
          return {
            calls: [
              { name: "file_write", arguments: { path: "a.txt", content: "two\nthree\n", tag } },
            ],
          };
        }
        return { text: "好了。" };
      }
      if (last.text.includes("顺便")) {
        return { text: "好。" };
      }
      if (last.text.includes("卡住")) {
        return {
          calls: [
            {
              name: "shell_run",
              arguments: { command: 'node -e "setTimeout(()=>{},6000)"', timeout_seconds: 30 },
            },
          ],
        };
      }
      if (last.text.includes("运行")) {
        return { calls: [{ name: "shell_run", arguments: { command: "node --version" } }] };
      }
      return { calls: [{ name: "file_read", arguments: { path: "a.txt" } }] };
    });
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("says it is waiting for the person, and on what, while a confirmation is open", async () => {
    await app.setApproval("ask");
    await app.open("会话");
    await app.say("运行一下", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan) dl")`);
    const line = await status();
    assert.match(line, /等待你确认/);
    assert.match(line, /node --version/);
    // The clock is there from the start.
    assert.match(line, /\d+ 秒/);
    await app.answer(true);
    await app.settle();
    assert.equal(await status(), "");
  });

  it("shows on the folded work how many lines the turn added and removed", async () => {
    await app.setApproval("auto");
    await app.say("把 a.txt 改一下");
    const summary = await app.ev(
      `[...document.querySelectorAll(".thread details.work > summary")].at(-1)?.innerText ?? ""`,
    );
    assert.match(summary, /用时/);
    assert.match(summary, /2 步/);
    assert.match(summary, /\+2\s*−1/);
  });
  it("interrupts the operation in flight when a message is steered in", async () => {
    await app.setApproval("auto");
    await app.say("卡住", { wait: false });
    await app.until(`!!document.querySelector(".thread .working")`);
    // The command would hang for six seconds left alone. Steer a message in:
    // the point of steering is that nothing stuck keeps running, so the
    // command is cut short at once and the message reaches the model, which
    // decides the course from there.
    await app.setValue(
      `document.querySelector(".composer textarea")`,
      "顺便",
      "HTMLTextAreaElement",
    );
    await app.ev(`document.querySelector(".composer .send-btn").click()`);
    await app.until(`document.querySelectorAll(".queue .tag").length === 1`);
    const clicked = Date.now();
    await app.ev(`document.querySelector(".queue .queue-act").click()`);
    await app.until(
      `[...document.querySelectorAll(".thread .notice")].some((n) => n.innerText.includes("已中断"))`,
    );
    const interruptedIn = Date.now() - clicked;
    assert.ok(
      interruptedIn < 5000,
      `the stuck command is cut short at once, not after its six seconds: ${interruptedIn}ms`,
    );
    // The model reads the steered message beside the interruption and answers it.
    await app.settle(30000);
    const said = await app.ev(
      `[...document.querySelectorAll(".thread .msg.assistant")].at(-1)?.innerText ?? ""`,
    );
    assert.match(said, /好。/);
    const last = model.requests.at(-1);
    assert.ok(JSON.stringify(last).includes("顺便"), "the steered message is in the model's input");
    // The interrupted command never ran its six seconds out: it ended as an error.
    const outcome = await app.ev(
      `[...document.querySelectorAll(".thread details.work")].at(-1)?.innerText ?? ""`,
    );
    assert.ok(!outcome.includes("6000"), "the hanging command did not run its course");
  });
});
