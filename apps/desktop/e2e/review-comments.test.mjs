import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

const lastIsTool = (body) => body.messages.at(-1)?.role === "tool";
const lastUser = (body) => {
  const message = body.messages.filter((m) => m.role === "user").at(-1);
  return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content);
};

describe("line comments on the agent's changes (ADR 0062)", () => {
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "keep.txt": "keep\n" });
    model = await startModel((body) => {
      const path = "notes.txt";
      if (lastIsTool(body)) {
        const tag = /^\[notes\.txt#([0-9a-f]+)\]\n/.exec(lastOf(body).text)?.[1];
        return tag === undefined
          ? { text: "写好了。" }
          : {
              calls: [
                { name: "file_write", arguments: { path, tag, content: "alpha\nBETA\ngamma\n" } },
              ],
            };
      }
      if (lastUser(body).includes("行评论")) return { text: "1. 已按评论处理。" };
      if (lastUser(body).includes("大写")) {
        return { calls: [{ name: "file_read", arguments: { path } }] };
      }
      return {
        calls: [{ name: "file_write", arguments: { path, content: "alpha\nbeta\ngamma\n" } }],
      };
    });
    app = await launch(box, model);
    await app.resize(1280, 860);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("marks lines in the review, then hands the comments back to the agent as one message", async () => {
    await app.say("写一个 notes.txt", { approve: true });
    assert.equal(readFileSync(join(box.workspace, "notes.txt"), "utf8"), "alpha\nbeta\ngamma\n");
    await app.ev(
      `[...document.querySelectorAll(".changes .btn")].find((b) => b.textContent === "查看变更").click()`,
    );
    await app.until(`!!document.querySelector('.review-page button[aria-label="评论第 2 行"]')`);
    await app.ev(`document.querySelector('.review-page button[aria-label="评论第 2 行"]').click()`);
    await app.until(`!!document.querySelector('.review-page textarea[aria-label="行评论"]')`);
    await app.setValue(
      `document.querySelector('.review-page textarea[aria-label="行评论"]')`,
      "beta 应该大写",
      "HTMLTextAreaElement",
    );
    await app.ev(
      `[...document.querySelectorAll(".review-page .btn")].find((b) => b.textContent === "保存评论").click()`,
    );
    await app.until(`!!document.querySelector(".review-page .commented")`);
    assert.match(
      await app.ev(`document.querySelector('.review-comments').innerText`),
      /notes\.txt:2 beta 应该大写/,
    );
    const before = model.requests.length;
    await app.ev(
      `[...document.querySelectorAll(".review-page .btn")].find((b) => b.textContent.includes("条评论发给 Agent")).click()`,
    );
    await app.until(`!document.querySelector(".review-page")`);
    await app.settle();
    const sent = lastUser(model.requests.slice(before).at(-1));
    assert.match(sent, /1 条行评论/);
    assert.match(sent, /notes\.txt 第 2 行/);
    assert.match(sent, /> beta/);
    assert.match(sent, /beta 应该大写/);
    assert.match(await app.reply(), /已按评论处理/);
    assert.deepEqual(app.errors, []);
  });

  it("keeps drafts on the same line of successive snapshots separate across a session switch", async () => {
    await app.say("把 beta 改成大写", { approve: true });
    assert.equal(readFileSync(join(box.workspace, "notes.txt"), "utf8"), "alpha\nBETA\ngamma\n");
    const open = `[...document.querySelectorAll(".changes .btn")].find((b) => b.textContent === "查看变更")`;
    const editor = `document.querySelector(".review-comment-edit textarea")`;
    const line = (index) =>
      `document.querySelectorAll(".review-change")[${index}].querySelector('.add button[aria-label="评论第 2 行"]')`;
    const save = `document.querySelector(".review-comment-edit .btn.primary")`;
    await app.click(open);
    await app.until(`document.querySelectorAll(".review-change").length === 2`);
    assert.equal(await app.ev(`document.querySelectorAll(".review-comments li").length`), 0);
    await app.click(line(1));
    await app.until(`document.activeElement === ${editor}`);
    await app.type("之前的批注");
    await app.click(line(0));
    await app.until(`document.activeElement === ${editor} && ${editor}?.value === ""`);
    await app.type("最新的批注");
    await app.click(save);
    await app.until(`document.querySelectorAll(".review-comments li").length === 1`);
    await app.key("Escape");
    await app.until(`!document.querySelector(".review-page")`);
    await app.click(`document.querySelector(".new-task-btn")`);
    await app.until(`!!document.querySelector(".switcher")`);
    await app.click(
      `[...document.querySelectorAll(".switcher .project-option")].find((o) => o.textContent.includes("当前"))`,
    );
    await app.until(`document.querySelectorAll(".thread .msg").length === 0`);
    await app.click(
      `[...document.querySelectorAll(".item.session .clip")].find((b) => b.textContent.includes("写一个"))`,
    );
    await app.until(`!!${open}`);
    await app.click(open);
    await app.until(`${editor}?.value === "之前的批注"`);
    assert.equal(
      await app.ev(
        `document.querySelector(".review-comments li").textContent.includes("最新的批注")`,
      ),
      true,
    );
    await app.click(save);
    await app.until(`document.querySelectorAll(".review-comments li").length === 2`);
    const ids = await app.ev(
      `[...document.querySelectorAll(".review-comments code[title]")].map((el) => el.title)`,
    );
    assert.equal(new Set(ids).size, 2);
    await app.click(`document.querySelector(".review-head .btn.primary")`);
    await app.until(`!document.querySelector(".review-page")`);
    await app.settle();
    const sent = lastUser(model.requests.at(-1));
    assert.match(sent, /2 条行评论/);
    assert.match(sent, /> BETA\s+最新的批注/);
    assert.match(sent, /> beta\s+之前的批注/);
    for (const id of ids) assert.ok(sent.includes(`#${id}`));
    assert.deepEqual(app.errors, []);
  });
});
