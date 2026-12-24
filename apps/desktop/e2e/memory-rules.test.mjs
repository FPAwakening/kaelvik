import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

const el = (sel) => `document.querySelector(${JSON.stringify(sel)})`;
const card = "[data-memory-rules]";
async function reach(app, sel) {
  const node = el(sel);
  await app.until(`!!${node}`);
  await app.ev(`${node}.scrollIntoView({block:"center"})`);
  assert.equal(await app.hitAt(node), "self", sel);
  await app.click(node);
}
async function openRules(app) {
  await app.open("设置");
  await app.until(`!!${el(card)}`);
  if (await app.ev(`${el(card)}.closest("section").hidden`)) {
    await app.ev(
      '[...document.querySelectorAll(".settings-nav button")].find(b=>b.textContent.includes("技能")).click()',
    );
  }
  if (!(await app.ev(`${el(card)}.open`))) await reach(app, `${card} summary`);
  await app.until(`!!${el("[data-rule-add]")}`);
}
it("confirmed personal memory rule survives restart, refuses the call and can be disabled", async () => {
  const box = sandbox();
  const replies = [];
  const model = await startModel((body) => {
    const last = lastOf(body);
    if (last.role === "tool") {
      replies.push(last.text);
      return { text: "Finished." };
    }
    return {
      calls: [
        { name: "file_write", arguments: { path: "release-notes.txt", content: "fixture result" } },
      ],
    };
  });
  let app;
  const core = process.env.KAELVIK_E2E_TEST_CORE;
  const env = core === undefined ? {} : { KAELVIK_CORE_BIN: core };
  try {
    app = await launch(box, model, env);
    await openRules(app);
    await reach(app, "[data-rule-add]");
    await app.setValue(el(`${card} select`), "file_write", "HTMLSelectElement");
    await app.setValue(el("[data-rule-value]"), "release-notes.txt");
    await app.setValue(el("[data-rule-reason]"), "Release notes require review");
    await app.resize(640, 480);
    await reach(app, "[data-rule-review]");
    assert.equal(existsSync(join(box.data, "memory-guard.json")), false);
    await reach(app, "[data-rule-confirm]");
    await app.until(`${el("[data-rule-notice]")}?.textContent.includes("已保存")`);
    const id = JSON.parse(readFileSync(join(box.data, "memory-guard.json"), "utf8")).rules[0].id;
    await app.resize(1280, 820);
    await app.ev(`${el(card)}.scrollIntoView({block:"center"})`);
    await app.shot("desktop-20-memory-rules");
    await app.close();
    app = await launch(box, model, env);
    await app.open("会话");
    await app.say("Create the reviewed release notes.", { approve: true });
    assert.ok(replies.some((text) => text.includes(id)));
    const audited = readFileSync(join(box.data, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row))
      .filter((row) => row.tool === "memory_guard");
    assert.equal(audited.length, 1);
    assert.equal(audited[0].decision, "denied");
    assert.equal(audited[0].target, id);
    assert.doesNotMatch(JSON.stringify(audited), /release-notes|Release notes require review/);
    assert.equal(
      replies.some((text) => text.includes("Release notes require review")),
      false,
    );
    assert.equal(existsSync(join(box.workspace, "release-notes.txt")), false);
    await openRules(app);
    await reach(app, `${card} input[type=checkbox]`);
    await reach(app, "[data-rule-review]");
    await reach(app, "[data-rule-confirm]");
    await app.until(`${el("[data-rule-notice]")}?.textContent.includes("已保存")`);
    await app.open("会话");
    await app.say("Now write the release notes.", { approve: true });
    assert.equal(readFileSync(join(box.workspace, "release-notes.txt"), "utf8"), "fixture result");
  } finally {
    await app?.close();
    await model.close();
    box.dispose();
  }
});
