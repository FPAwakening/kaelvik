import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

describe("unsent work in the desktop window", () => {
  const input = `document.querySelector(".composer textarea")`;
  const chip = `document.querySelector(".attach-row img")`;
  const editor = `document.querySelector(".panel .file-editor")`;
  const button = (name) =>
    `[...document.querySelectorAll(".panel button:not(.rail-open)")].find(b => b.textContent.trim() === "${name}")`;
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "draft.txt": "original" });
    model = await startModel(() => ({ text: "收到" }));
    app = await launch(box, model);
    await app.open("会话");
    await app.say("draft-A");
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });
  const open = async (title) => {
    const row = `[...document.querySelectorAll(".item.session .clip")].find(b => b.textContent.includes("${title}"))`;
    await app.until(`!!${row}`);
    await app.click(row);
    await app.until(
      `document.querySelector(".thread .msg.user")?.textContent.includes("${title}")`,
    );
  };

  it("keeps text and a pasted image with their conversation until accepted", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    await app.click(input);
    await app.type("not sent");
    await app.ev(`(() => {
      const bytes = Uint8Array.from(atob("${png}"), c => c.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], "note.png", {type:"image/png"}));
      ${input}.dispatchEvent(new ClipboardEvent("paste", {clipboardData:data,bubbles:true,cancelable:true}));
    })()`);
    await app.until(`!!${chip}`);
    await app.click(
      `[...document.querySelectorAll(".project-sessions button")].find(b => b.title.startsWith("新会话"))`,
    );
    await app.until(`${input}.value === "" && !${chip}`);
    await app.say("draft-B");
    await app.setValue(input, "B only", "HTMLTextAreaElement");
    await open("draft-A");
    assert.equal(await app.ev(`${input}.value`), "not sent");
    assert.equal(await app.ev(`${chip}.src`), `data:image/png;base64,${png}`);
    await app.click(`document.querySelector(".composer .send-btn")`);
    await app.settle();
    await open("draft-B");
    assert.equal(await app.ev(`${input}.value`), "B only");
    assert.equal(await app.ev(`!!${chip}`), false);
    await open("draft-A");
    assert.equal(await app.ev(`${input}.value`), "");
    assert.equal(await app.ev(`!!${chip}`), false);
  });

  it("restores an edit across panels and back, but never upgrades it to a newer revision", async () => {
    const path = join(box.workspace, "draft.txt");
    await app.ev(`document.querySelector(".panel .rail-open").click()`);
    await app.until(`!document.querySelector("#session").classList.contains("thin")`);
    await app.click(button("文件"));
    const file = `document.querySelector(".panel .file-row .preview-btn")`;
    await app.until(`!!${file}`);
    await app.click(file);
    await app.until(`!!${button("编辑")}`);
    await app.click(button("编辑"));
    await app.setValue(editor, "draft on disk?", "HTMLTextAreaElement");
    await app.click(button("浏览器"));
    await app.click(button("文件"));
    await app.until(`${editor}?.value === "draft on disk?"`);
    assert.equal(await app.ev(`${button("保存")}.disabled`), false);
    await app.click(`document.querySelector(".file-preview-head .btn")`);
    writeFileSync(path, "changed elsewhere");
    await app.click(file);
    await app.until(
      `${editor}?.value === "draft on disk?" && !!document.querySelector(".file-preview .warn")`,
    );
    assert.equal(await app.ev(`${button("保存")}.disabled`), true);
    assert.equal(readFileSync(path, "utf8"), "changed elsewhere");
    await app.click(button("取消"));
    await app.until(
      `document.querySelector(".file-preview-code")?.textContent.includes("changed elsewhere")`,
    );
    await app.click(button("编辑"));
    await app.setValue(editor, "replacement", "HTMLTextAreaElement");
    await app.click(button("浏览器"));
    await app.click(button("文件"));
    await app.until(`${editor}?.value === "replacement"`);
    await app.click(button("保存"));
    await app.until(`!!document.querySelector(".file-preview-code")`);
    assert.equal(readFileSync(path, "utf8"), "replacement");
    assert.deepEqual(app.errors, []);
  });
});
