import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

describe("built-in slash commands", () => {
  let box;
  let model;
  let app;

  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel(async () => ({ text: "回答。" }));
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("answers /help and /cost itself, without asking the model", async () => {
    const asked = model.requests.length;
    await app.say("/help", { wait: false });
    await app.until(
      `[...document.querySelectorAll(".thread .notice")].some((n) => n.innerText.includes("可用的 / 命令"))`,
    );
    await app.say("/cost", { wait: false });
    await app.until(
      `[...document.querySelectorAll(".thread .notice")].some((n) => n.innerText.includes("还没有完成的请求"))`,
    );
    assert.equal(model.requests.length, asked);
  });

  it("refuses /compact while the conversation is short", async () => {
    const asked = model.requests.length;
    await app.say("/compact", { wait: false });
    await app.until(
      `[...document.querySelectorAll(".thread .notice")].some((n) => n.innerText.includes("不需要压缩"))`,
    );
    assert.equal(model.requests.length, asked);
  });

  it("reports /undo with nothing to undo", async () => {
    await app.say("/undo", { wait: false });
    await app.until(
      `[...document.querySelectorAll(".thread .notice")].some((n) => n.innerText.includes("没有可以撤销"))`,
    );
  });

  it("toggles planning mode with /plan", async () => {
    await app.say("/plan", { wait: false });
    await app.until(
      `[...document.querySelectorAll(".thread .notice")].some((n) => n.innerText.includes("计划模式"))`,
    );
    await app.say("/plan", { wait: false });
    await app.until(
      `[...document.querySelectorAll(".thread .notice")].some((n) => n.innerText.includes("执行模式"))`,
    );
  });

  it("starts a fresh conversation with /clear", async () => {
    await app.say("先留个痕迹");
    assert.equal(await app.ev(`document.querySelectorAll(".thread .msg").length`), 2);
    await app.say("/clear", { wait: false });
    await app.until(`document.querySelectorAll(".thread .msg").length === 0`);
    await app.until(`document.querySelectorAll(".item.session").length >= 1`);
  });

  it("sends an unknown /name to the model as ordinary text", async () => {
    await app.say("/没有这种命令");
    assert.equal(lastOf(model.requests.at(-1)).text, "/没有这种命令");
  });

  it("raised no errors in the page", () => {
    assert.deepEqual(app.errors, []);
  });
});
