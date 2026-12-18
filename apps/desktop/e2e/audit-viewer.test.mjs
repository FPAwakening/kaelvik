import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

// The home page's audit button opens the in-app viewer — a readable window
// onto the log — instead of only revealing the file, and the viewer closes
// back onto the page it came from.
describe("the in-app audit viewer", () => {
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel(() => ({ text: "好的。" }));
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("opens from the home button, shows entries or the empty state, and closes", async () => {
    await app.open("工作台");
    await app.ev(
      `[...document.querySelectorAll("button")].find((b) => b.textContent.includes("审计日志")).click()`,
    );
    await app.until(`!!document.querySelector(".audit-overlay")`);
    await app.until(
      `!!document.querySelector(".audit-row") || document.querySelector(".audit-empty")?.textContent.length > 0`,
    );
    // decisions are coloured by class layout: rows carry the grid's cells
    const rows = await app.ev(`document.querySelectorAll(".audit-row").length`);
    const empty = await app.ev(`document.querySelector(".audit-empty")?.textContent ?? ""`);
    assert.ok(rows > 0 || empty.length > 0, "the viewer must show entries or the empty state");
    // the raw file stays one click away
    assert.equal(
      await app.ev(
        `[...document.querySelectorAll(".audit-overlay .link-btn")].some((b) => b.textContent.includes("在文件夹中显示"))`,
      ),
      true,
    );
    await app.ev(
      `[...document.querySelectorAll(".audit-overlay .link-btn")].find((b) => b.textContent === "关闭").click()`,
    );
    await app.until(`!document.querySelector(".audit-overlay")`);
  });

  it("groups rows by day, filters by kind and searches the text", async () => {
    await app.open("工作台");
    await app.ev(
      `[...document.querySelectorAll("button")].find((b) => b.textContent.includes("审计日志")).click()`,
    );
    await app.until(`!!document.querySelector(".audit-row")`);
    // Today is one headed group; rows carry clock times, not full timestamps.
    assert.ok(
      await app.ev(
        `[...document.querySelectorAll(".audit-day")].some((d) => d.textContent === "今天")`,
      ),
      "rows group under a today header",
    );
    assert.doesNotMatch(
      await app.ev(`document.querySelector(".audit-row .audit-ts")?.textContent ?? ""`),
      /\d{4}[/-]/,
      "a row shows the clock time, its day is the group's",
    );
    // The kind tabs count their rows; picking one narrows the list.
    const all = await app.ev(`document.querySelectorAll(".audit-row").length`);
    await app.ev(
      `[...document.querySelectorAll(".audit-tools .range-tabs button")].find((b) => b.textContent.startsWith("放行")).click()`,
    );
    await app.until(
      `document.querySelector(".audit-tools [aria-selected=true]")?.textContent.startsWith("放行")`,
    );
    const passed = await app.ev(`document.querySelectorAll(".audit-row").length`);
    assert.ok(passed > 0 && passed <= all, `filtered ${passed} of ${all}`);
    // The search box narrows further, and nonsense empties the list.
    await app.setValue(`document.querySelector(".audit-search")`, "file_read");
    await app.until(
      `[...document.querySelectorAll(".audit-row .audit-tool")].every((s) => s.textContent.includes("file_read"))`,
    );
    await app.setValue(`document.querySelector(".audit-search")`, "不存在的东西");
    await app.until(`document.querySelector(".audit-empty")?.textContent.includes("没有匹配")`);
    await app.ev(
      `[...document.querySelectorAll(".audit-overlay .link-btn")].find((b) => b.textContent === "关闭").click()`,
    );
    await app.until(`!document.querySelector(".audit-overlay")`);
  });
});
