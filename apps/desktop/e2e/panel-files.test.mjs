import assert from "node:assert/strict";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

// The panel beside the conversation lists the project's files — the ones the
// security core would list, so nothing protected — and a click names one in the message.
describe("the files in the work panel", () => {
  const source = `export {};\r\n${"// untouched\r\n".repeat(499)}// last\r\n`;
  let box;
  let model;
  let app;
  const rows = (selector) =>
    app.ev(
      `[...document.querySelectorAll(".panel ${selector}")].map((row) => row.innerText.trim())`,
    );
  const press = (selector, label) =>
    app.ev(
      `[...document.querySelectorAll(".panel ${selector}")].find((b) => b.innerText.trim() === ${JSON.stringify(label)}).click()`,
    );
  before(async () => {
    box = sandbox({
      "a.txt": "one\n",
      "src/app/main.ts": source,
      "src/util.ts": "export {};\n",
      ".env": "SECRET=1\n",
    });
    model = await startModel(() => ({ text: "好的。" }));
    app = await launch(box, model);
    await app.open("会话");
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("shows folders closed, files beside them, and nothing protected", async () => {
    // Nothing has changed yet, so the panel is folded to a rail that offers the files.
    assert.equal(
      await app.ev(`document.querySelector("#session").classList.contains("thin")`),
      true,
    );
    await app.ev(`document.querySelector(".panel .rail-open").click()`);
    await app.until(`!document.querySelector("#session").classList.contains("thin")`);
    await app.until(`document.querySelectorAll(".panel .folder-row").length > 0`);
    assert.deepEqual(await rows(".folder-row"), ["src"]);
    assert.deepEqual(await rows(".file-row"), ["a.txt"]);
  });

  it("opens a folder on a click and names a file in the message on another", async () => {
    await press(".folder-row", "src");
    assert.deepEqual(await rows(".folder-row"), ["src", "app"]);
    assert.deepEqual(await rows(".file-row"), ["util.ts", "a.txt"]);
    await press(".file-row .link-btn", "util.ts");
    assert.equal(
      await app.ev(`document.querySelector(".composer textarea").value`),
      "@src/util.ts ",
    );
    await app.shot("panel-files");
  });

  it("finds files by part of their path", async () => {
    await app.ev(`(() => {
      const input = document.querySelector(".panel .file-filter");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "main");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await app.until(`document.querySelectorAll(".panel .folder-row").length === 0`);
    assert.deepEqual(await rows(".file-row"), ["src/app/main.ts"]);
  });

  it("previews file lines inline through the security core while refusing protected files", async () => {
    await app.ev(`document.querySelector(".panel .file-row .preview-btn").click()`);
    await app.until(`!!document.querySelector(".panel .file-preview-code")`);
    assert.match(
      await app.ev(`document.querySelector(".panel .file-preview-code").innerText`),
      /export \{\};/,
    );
    await app.ev(`document.querySelector(".panel .file-preview-head .btn").click()`);
    await app.until(`!document.querySelector(".panel .file-preview")`);
    // Reading a protected file via the preview IPC is refused by the core.
    const envRes = await app.ev(`window.kaelvik.previewFile(".env")`);
    assert.equal(envRes.ok, false);
  });

  it("edits line one without losing line 501 or the final CRLF", async () => {
    await app.ev(`document.querySelector(".panel .file-row .preview-btn").click()`);
    await app.until(`!!document.querySelector(".panel .file-preview-code")`);
    await app.ev(
      `[...document.querySelectorAll(".panel .file-preview-head .link-btn")].find((b) => b.textContent === "编辑").click()`,
    );
    await app.until(`!!document.querySelector(".panel .file-editor")`);
    await app.ev(`(() => {
      const el = document.querySelector(".panel .file-editor");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(
        el,
        el.value.replace("export {};", "export const two = 2;"),
      );
      el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await app.ev(
      `[...document.querySelectorAll(".panel .file-preview .btn")].find((b) => b.textContent === "保存").click()`,
    );
    await app.until(
      `[...document.querySelectorAll(".panel .file-preview .sub")].some((s) => s.textContent === "已保存。")`,
      15000,
    );
    assert.equal(
      readFileSync(join(box.workspace, "src/app/main.ts"), "utf8"),
      source.replace("export {};", "export const two = 2;"),
    );
    const envRes = await app.ev(`window.kaelvik.writeFile(".env", "SECRET=2\\n", "")`);
    assert.equal(envRes.ok, false);
    assert.equal(readFileSync(join(box.workspace, ".env"), "utf8"), "SECRET=1\n");
  });

  it("never gives a partial preview permission to replace a file", async () => {
    const body = "line\n".repeat(2001);
    const path = join(box.workspace, "src/app/main.ts");
    writeFileSync(path, body);
    await app.ev(`document.querySelector(".panel .file-preview-head .btn").click()`);
    await app.until(`!!document.querySelector(".panel .file-row .preview-btn")`);
    await app.ev(`document.querySelector(".panel .file-row .preview-btn").click()`);
    await app.until(`!!document.querySelector(".panel .file-preview-code")`);
    assert.deepEqual(await rows(".file-preview-head .link-btn"), ["引用到输入框"]);
    const preview = await app.ev(`window.kaelvik.previewFile("src/app/main.ts")`);
    assert.equal(preview.truncated, true);
    assert.equal(preview.totalLines, 2001);
    assert.equal(preview.ticket, undefined);
    assert.equal(
      (await app.ev(`window.kaelvik.writeFile("src/app/main.ts", "short", "")`)).ok,
      false,
    );
    assert.equal(readFileSync(path, "utf8"), body);
  });

  it("rejects stale or reused tickets and preserves a missing final newline", async () => {
    const path = join(box.workspace, "a.txt");
    writeFileSync(path, "first");
    const preview = () => app.ev(`window.kaelvik.previewFile("a.txt")`);
    const save = (ticket) =>
      app.ev(`window.kaelvik.writeFile("a.txt", "next", ${JSON.stringify(ticket)})`);
    const first = await preview();
    assert.equal(first.text, "first");
    assert.equal((await app.ev(`window.kaelvik.previewFile("a.txt", "other-session")`)).ok, false);
    writeFileSync(path, "external");
    const conflict = await save(first.ticket);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.retryTicket, undefined);
    assert.equal(readFileSync(path, "utf8"), "external");
    const fresh = await preview();
    assert.equal((await save(fresh.ticket)).ok, true);
    assert.equal((await save(fresh.ticket)).ok, false);
    assert.equal(readFileSync(path, "utf8"), "next");
  });

  it("keeps the draft and retries a refused save only against the same version", async (test) => {
    if (process.getuid?.() === 0) return test.skip("root can write read-only files");
    const path = join(box.workspace, "src/app/main.ts");
    const mode = statSync(path).mode;
    writeFileSync(path, "original");
    await app.ev(`document.querySelector(".panel .file-preview-head .btn").click()`);
    await app.until(`!!document.querySelector(".panel .file-row .preview-btn")`);
    await app.ev(`document.querySelector(".panel .file-row .preview-btn").click()`);
    await app.until(`!!document.querySelector(".panel .file-preview-code")`);
    await press(".file-preview-head .link-btn", "编辑");
    const editor = `document.querySelector(".panel .file-editor")`;
    await app.until(`!!${editor}`);
    await app.setValue(editor, "my draft", "HTMLTextAreaElement");
    try {
      chmodSync(path, 0o444);
      await press(".file-preview .btn", "保存");
      await app.until(`!!document.querySelector(".panel .file-preview .warn")`);
      assert.equal(await app.ev(`${editor}.value`), "my draft");
      assert.equal(readFileSync(path, "utf8"), "original");
    } finally {
      chmodSync(path, mode);
    }
    await press(".file-preview .btn", "保存");
    await app.until(`!!document.querySelector(".panel .file-preview-code")`);
    assert.equal(readFileSync(path, "utf8"), "my draft");
  });

  it("runs a typed command through the confined shell", async () => {
    await app.ev(
      `[...document.querySelectorAll(".panel .tabs button")].find((b) => b.textContent.includes("终端")).click()`,
    );
    await app.setValue(
      `document.querySelector(".panel .term-input input")`,
      "echo panel-term && cd",
    );
    await app.ev(`document.querySelector(".panel .term-input").requestSubmit()`);
    // A command the policy gates on is asked for like any other; allow it and the output lands.
    await app.until(
      `document.querySelector(".gate:not(.plan)") !== null || document.querySelectorAll(".panel .term-box .tool-out").length > 0`,
      20000,
    );
    if (await app.ev(`document.querySelector(".gate:not(.plan)") !== null`)) await app.answer(true);
    await app.until(
      `[...document.querySelectorAll(".panel .term-box .tool-out")].some((o) => o.textContent.includes("panel-term"))`,
      20000,
    );
    const shown = await app.ev(
      `[...document.querySelectorAll(".panel .term-box .tool-out")].at(-1).textContent`,
    );
    assert.match(shown, /panel-term/);
  });
});
