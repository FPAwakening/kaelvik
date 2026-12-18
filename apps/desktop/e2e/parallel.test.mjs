import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

describe("several conversations at once", () => {
  let box;
  let model;
  let app;
  /** Lets the slow answer go when the test says so. */
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });

  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel(async (body) => {
      const last = lastOf(body);
      if (last.role === "tool") return { text: "命令跑完了。" };
      if (last.text.includes("慢")) {
        await held;
        return { text: "慢的回答。" };
      }
      if (last.text.includes("命令")) {
        return {
          calls: [{ name: "shell_run", arguments: { command: 'node -e "console.log(1)"' } }],
        };
      }
      return { text: "快的回答。" };
    });
    app = await launch(box, model);
    await app.setApproval("ask");
  });
  after(async () => {
    release();
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  const list = () =>
    app
      .ev(
        `JSON.stringify([...document.querySelectorAll(".item.session")].map((item) => item.querySelector(".clip").textContent + "|" + (item.querySelector(".tag")?.textContent ?? "")))`,
      )
      .then(JSON.parse);
  const openFromList = async (title) => {
    await app.ev(
      `[...document.querySelectorAll(".item.session .clip")].find((b) => b.textContent.includes(${JSON.stringify(title)})).click()`,
    );
    await app.sleep(600);
  };
  const newConversation = async () => {
    await app.ev(`document.querySelector(".new-task-btn").click()`);
    await app.until(`!!document.querySelector(".switcher")`);
    await app.ev(
      `[...document.querySelectorAll(".switcher .project-option")].find((o) => o.textContent.includes("当前")).click()`,
    );
    await app.until(`document.querySelectorAll(".thread .msg").length === 0`);
  };

  it("keeps one working in the background while another is started and answered", async () => {
    await app.say("慢慢想", { wait: false });
    await app.until(`!!document.querySelector('.composer .send-btn[aria-label="停止"]')`);
    await newConversation();
    // A fresh composer shows the mode actually in force in the main process, not its own initial default.
    await app.until(
      `[...document.querySelectorAll(".seg.approval button")].find((b) => b.textContent === "逐条确认").getAttribute("aria-pressed") === "true"`,
    );
    assert.deepEqual(await list(), ["慢慢想|运行中"]);
    await app.say("快问快答");
    assert.equal(await app.reply(), "快的回答。");
    // The first is still at work: nothing of it leaked into this conversation.
    assert.equal(await app.ev(`document.querySelectorAll(".thread .msg.user").length`), 1);
    assert.ok((await list()).includes("慢慢想|运行中"));
  });

  it("catches up on a conversation that is still working, then shows it finish", async () => {
    await openFromList("慢慢想");
    await app.until(`document.querySelector(".thread .msg.user")?.innerText === "慢慢想"`);
    assert.equal(
      await app.ev(`!!document.querySelector('.composer .send-btn[aria-label="停止"]')`),
      true,
    );
    assert.equal(await app.ev(`document.querySelectorAll(".thread .msg.assistant").length`), 0);
    release();
    await app.settle();
    assert.equal(await app.reply(), "慢的回答。");
    assert.ok(
      (await list()).every((entry) => entry.endsWith("|")),
      "nothing is marked as working any more",
    );
  });

  it("shows in the list that a background conversation is waiting, and asks when it is opened", async () => {
    await newConversation();
    await app.say("跑个命令", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan) dl")`);
    await newConversation();
    await app.until(
      `[...document.querySelectorAll(".item.session .tag")].some((tag) => tag.textContent === "待确认")`,
    );
    assert.equal(await app.card(), "");
    await openFromList("跑个命令");
    await app.until(`!!document.querySelector(".gate:not(.plan) dl")`);
    assert.match(await app.card(), /执行命令/);
    await app.answer(true);
    await app.settle();
    assert.equal(await app.reply(), "命令跑完了。");
  });

  it("keeps every conversation's own history", async () => {
    await openFromList("快问快答");
    await app.until(`document.querySelectorAll(".thread .msg").length === 2`);
    assert.equal(await app.reply(), "快的回答。");
    await app.say("再问一次");
    const sent = model.requests
      .at(-1)
      .messages.filter((message) => message.role === "user")
      .map((message) => message.content);
    assert.deepEqual(sent, ["快问快答", "再问一次"]);
  });

  it("raised no errors in the page", () => {
    assert.deepEqual(app.errors, []);
  });
});
