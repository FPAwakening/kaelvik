import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

describe("undo all conversation changes", () => {
  let box;
  let model;
  let app;

  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel((body) => {
      const last = lastOf(body);
      if (last.role === "user") {
        return { calls: [{ name: "file_read", arguments: { path: "a.txt" } }] };
      }
      const tag = /^\[a\.txt#([0-9a-f]+)\]\n/.exec(last.text)?.[1];
      return tag === undefined
        ? { text: "Done." }
        : {
            calls: [
              {
                name: "file_write",
                arguments: {
                  path: "a.txt",
                  content: last.text.includes("one") ? "two\n" : "three\n",
                  tag,
                },
              },
            ],
          };
    });
    app = await launch(box, model);
    await app.setApproval("ask");
    await app.resize(1280, 800);
  });

  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("restores the original file after successive edits to the same path", async () => {
    const contents = () => readFileSync(join(box.workspace, "a.txt"), "utf8");
    await app.say("Change a.txt to two", { approve: true });
    assert.equal(contents(), "two\n");
    await app.say("Change a.txt to three", { approve: true });
    assert.equal(contents(), "three\n");
    await app.ev(`window.confirm = () => true`);
    await app.ev(`document.querySelector(".panel .tabs .link-btn").click()`);
    await app.until(`!!document.querySelector(".review-page")`);
    await app.click(`document.querySelector(".review-head .btn")`);
    await app.until(`document.querySelector(".review-head .btn").disabled`);
    assert.equal(contents(), "one\n");
  });

  it("leaves the original conversation and external edits in place on rewind conflict", async () => {
    await app.key("Escape");
    await app.until('!document.querySelector(".review-page")');
    await app.say("Change a.txt one more time", { approve: true });
    const path = join(box.workspace, "a.txt");
    assert.equal(readFileSync(path, "utf8"), "two\n");
    writeFileSync(path, "external\n");
    const before = await app.ev("window.kaelvik.listSessions().then((items) => items.length)");
    assert.equal(await app.ev("window.kaelvik.rewind({ start: 0, ord: 2 })"), null);
    assert.equal(readFileSync(path, "utf8"), "external\n");
    assert.equal(
      await app.ev("window.kaelvik.listSessions().then((items) => items.length)"),
      before,
    );
    await app.until(
      '[...document.querySelectorAll(".thread .notice")].some((row) => row.innerText.includes("a.txt") && row.innerText.includes("0/1"))',
    );
  });
});
