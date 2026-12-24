import assert from "node:assert/strict";
import { it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

it("inspects clipped and summarized text only inside its originating conversation", async () => {
  const source = Array.from(
    { length: 300 },
    (_, i) =>
      `record-${i} | SKU ${10000 + i} | available: 24 | ${i === 0 ? "A".repeat(1100) : "Cycle count matches the stock ledger. ".repeat(6)}`,
  ).join("\n");
  const box = sandbox({ "inventory.txt": source });
  const model = await startModel((body) => {
    if (!body.tools?.length) return { text: "已读取库存明细，可按记录编号回查。" };
    if (body.messages.at(-1)?.role === "user")
      return {
        calls: [{ name: "file_read", arguments: { path: "inventory.txt", line_count: 300 } }],
      };
    return { text: "已读取库存明细，可按记录编号回查。" };
  });
  let app;
  try {
    app = await launch(box, model);
    await app.say("请读取库存明细，保留原始记录以便核对。");
    await app.until('document.querySelector(".thread").innerText.includes("已读取库存明细")');
    const id = await app.ev("window.kaelvik.currentSession().then(p => p.id)");
    const initial = model.requests.length;
    await app.say("/compact", { wait: false });
    await app.until(
      '[...document.querySelectorAll(".thread .notice")].at(-1)?.innerText.includes("压缩成摘要")',
    );
    await app.say("/context", { wait: false });
    await app.until(
      '[...document.querySelectorAll(".thread .notice")].at(-1)?.innerText.includes("可回看")',
    );
    assert.match(
      await app.ev('[...document.querySelectorAll(".thread .notice")].at(-1)?.textContent ?? ""'),
      /上次压缩/,
    );
    assert.equal(model.requests.length, initial + 1);
    await app.shot("desktop-22-context-receipt");
    await app.say("/context 2 0", { wait: false });
    await app.until(
      '[...document.querySelectorAll(".thread .notice")].at(-1)?.innerText.includes("/context 2 2000")',
    );
    assert.match(
      await app.ev('[...document.querySelectorAll(".thread .notice")].at(-1)?.textContent ?? ""'),
      /record-0/,
    );
    assert.ok(
      await app.ev(
        '(() => { const panel=document.querySelector(".thread"); const notice=[...panel.querySelectorAll(".notice")].at(-1); return panel.scrollWidth<=panel.clientWidth+1 && notice.scrollWidth <= notice.clientWidth+1; })()',
      ),
    );
    assert.equal(model.requests.length, initial + 1);
    await app.say("/clear", { wait: false });
    await app.until("document.querySelectorAll('.thread .msg').length === 0");
    assert.equal(await app.ev(`window.kaelvik.inspectContext(${JSON.stringify(id)}, "2")`), null);
    await app.say("/context 2", { wait: false });
    await app.until('[...document.querySelectorAll(".thread .notice")].length > 0');
    assert.doesNotMatch(
      await app.ev('[...document.querySelectorAll(".thread .notice")].at(-1)?.textContent ?? ""'),
      /record-0/,
    );
    assert.equal(model.requests.length, initial + 1);
  } finally {
    await app?.close();
    await model.close();
    box.dispose();
  }
});

it("identifies repeatedly truncated summaries and lets the person recover the original record", async () => {
  const source = Array.from(
    { length: 300 },
    (_, i) => `原始记录-${i} | ${"Stock verification retains the original record. ".repeat(9)}`,
  ).join("\n");
  const box = sandbox({ "inventory.txt": source });
  let summaries = 0;
  const model = await startModel((body) => {
    if (!body.tools?.length) {
      summaries += 1;
      return { text: "摘要只覆盖一部分记录", finishReason: "length" };
    }
    if (body.messages.at(-1)?.role === "user")
      return {
        calls: [{ name: "file_read", arguments: { path: "inventory.txt", line_count: 300 } }],
      };
    return { text: "已读取原始记录。" };
  });
  let app;
  try {
    app = await launch(box, model);
    await app.say("只读库存文件，保留原始记录。");
    await app.until('document.querySelector(".thread").innerText.includes("已读取原始记录")');
    const initial = model.requests.length;
    await app.say("/compact", { wait: false });
    await app.until(
      '[...document.querySelectorAll(".thread .notice")].at(-1)?.innerText.includes("压缩成摘要")',
    );
    assert.equal(summaries, 2);
    await app.say("/context", { wait: false });
    await app.until(
      '[...document.querySelectorAll(".thread .notice")].at(-1)?.innerText.includes("摘要输入或输出不完整")',
    );
    assert.equal(model.requests.length, initial + 2);
    await app.shot("desktop-22-context-partial");
    await app.say("/context 2", { wait: false });
    await app.until(
      '[...document.querySelectorAll(".thread .notice")].at(-1)?.innerText.includes("原始记录-0")',
    );
    assert.equal(model.requests.length, initial + 2);
  } finally {
    await app?.close();
    await model.close();
    box.dispose();
  }
});
