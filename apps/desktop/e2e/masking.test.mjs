import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

const read = (path) => ({ calls: [{ name: "file_read", arguments: { path } }] });

// Every request carries the whole conversation, so a value masked once is masked again at
// each step. The person is told about it once, not once per step.
describe("what outbound masking hid", () => {
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox({
      "db.ini": "host=10.20.30.40\n",
      "mail.ini": "owner=zhang.san@example.com\n",
      "cache.ini": "host=10.20.30.41\n",
      "a.txt": "one\n",
      "b.txt": "two\n",
    });
    let turn = [];
    model = await startModel((body) => {
      const { role, text } = lastOf(body);
      if (role === "user") {
        turn = text.includes("缓存")
          ? [read("cache.ini"), { text: "缓存配置看过了。" }]
          : text.includes("谢谢")
            ? [{ text: "不客气。" }]
            : [
                read("db.ini"),
                read("mail.ini"),
                read("a.txt"),
                read("b.txt"),
                { text: "配置都看过了。", delay: 3000 },
              ];
      }
      return turn.shift();
    });
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  const rows = `[...document.querySelectorAll(".thread .notice-detail")]`;
  const works = `[...document.querySelectorAll(".thread details.work")]`;

  it("is one quiet line while the run is at work", async () => {
    await app.open("会话");
    await app.say("看看配置", { wait: false });
    await app.until(`document.querySelectorAll(".activity-live .tool.ok").length === 4`);
    await app.until(
      `${rows}.some((row) => row.querySelector("summary").innerText.includes("2 处"))`,
    );
    assert.equal(await app.ev(`${rows}.length`), 1);
    assert.ok(await app.ev(`${rows}[0].classList.contains("quiet")`), "it is not an error");
    await app.shot("masking-live");
    await app.settle();
  });

  it("folds into the summary of the finished turn, with each value listed once", async () => {
    // The values really were withheld, so the notice is not claiming something untrue.
    const sent = JSON.stringify(model.requests);
    assert.ok(!sent.includes("10.20.30.40") && !sent.includes("zhang.san@example.com"));
    assert.equal(await app.ev(`${works}.length`), 1);
    assert.match(await app.ev(`${works}[0].querySelector("summary").innerText`), /4 步.*脱敏 2 处/);
    assert.equal(await app.ev(`${rows}[0].checkVisibility()`), false);
    await app.shot("masking-folded");
    await app.click(`${works}[0].querySelector("summary")`);
    await app.click(`${rows}[0].querySelector("summary")`);
    assert.deepEqual(
      await app.ev(`[...${rows}[0].querySelectorAll("code")].map((c) => c.innerText)`),
      ["10.20.30.40", "zhang.san@example.com"],
    );
    await app.shot("masking-open");
  });

  it("is not repeated by later turns, which report only what is new", async () => {
    await app.say("谢谢");
    assert.equal(await app.reply(), "不客气。");
    assert.equal(await app.ev(`${rows}.length`), 1);
    await app.say("再看看缓存");
    assert.match(await app.ev(`${works}.at(-1).querySelector("summary").innerText`), /脱敏 1 处/);
    assert.deepEqual(
      await app.ev(`[...${rows}.at(-1).querySelectorAll("code")].map((c) => c.textContent)`),
      ["10.20.30.41"],
    );
    assert.deepEqual(app.errors, []);
  });
});
