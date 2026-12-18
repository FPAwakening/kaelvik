import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

// The insights page shows what the ledger recorded about each run: how many
// tokens, how long, in which conversation — and the ledger keeps none of what was said.
describe("usage insights", () => {
  let box;
  let model;
  let app;
  const text = (selector) =>
    app.ev(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ""`);
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel((body) =>
      lastOf(body).role === "tool"
        ? { text: "看完了。" }
        : { calls: [{ name: "file_read", arguments: { path: "a.txt" } }] },
    );
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("says there is nothing before anything has run", async () => {
    await app.open("用量洞察");
    await app.until(`!!document.querySelector(".insights .insight-empty")`);
  });

  it("shows a run's tokens, calls, time and conversation once it has finished", async () => {
    await app.open("会话");
    await app.say("读一下 a.txt 里的机密口令");
    await app.open("用量洞察");
    await app.until(`!!document.querySelector(".insights .insight-stats")`);
    const stats = await text(".insights .insight-stats");
    // Two model requests of 100 in and 10 out each, and one tool call.
    assert.match(stats, /220/);
    assert.match(stats, /未计价/);
    assert.match(
      await app.ev('document.querySelector(".insight-bar:last-child").getAttribute("aria-label")'),
      /输入 200.*输出 20/,
    );
    assert.match(stats, /模型请求 2 次/);
    // The tables regrouped by layout; the conversation row sits in whichever one
    // breaks down by session, so look across all of them.
    assert.match(
      await app.ev(
        `[...document.querySelectorAll(".insights .insight-table")].map((one) => one.innerText).join("\\n")`,
      ),
      /读一下 a\.txt/,
    );
    assert.equal(
      await app.ev(
        `document.querySelectorAll(".insights .insight-calendar .insight-cell:not(.blank)").length`,
      ),
      119,
    );
    // The calendar follows the range: the days it counts are lit, the rest washed out.
    const lit = `document.querySelectorAll(".insights .insight-calendar .insight-cell:not(.blank):not(.outside)").length`;
    const pick = async (label) => {
      await app.click(
        `[...document.querySelectorAll(".insight-ranges button")].find((b) => b.innerText.trim() === ${JSON.stringify(label)})`,
      );
    };
    assert.equal(await app.ev(lit), 7);
    await pick("全部");
    await app.until(`${lit} === 119`);
    await pick("今日");
    await app.until(`${lit} === 1`);
    await pick("近 7 天");
    await app.until(`${lit} === 7`);
    // It fills its card at any window size instead of sitting in a corner of it.
    const fills = `(() => {
      const c = document.querySelector(".insights .insight-calendar");
      const card = c.parentElement;
      const style = getComputedStyle(card);
      const room = card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const weeks = Number(c.style.getPropertyValue("--weeks"));
      const width = c.getBoundingClientRect().width;
      return c.scrollWidth <= c.clientWidth + 1 && Math.abs(width - Math.min(room, weeks * 34)) < 2 ? width : 0;
    })()`;
    const [wide, tall] = await app.ev(`[window.outerWidth, window.outerHeight]`);
    await app.resize(680, 600);
    await app.until(`${fills} > 0`, 5000);
    const small = await app.ev(fills);
    await app.resize(1500, 900);
    await app.until(`${fills} > 0 && Math.abs(${fills} - ${small}) > 20`, 5000);
    const cell = await app.ev(
      `document.querySelector(".insights .insight-calendar .insight-cell:not(.blank)").getBoundingClientRect().toJSON()`,
    );
    assert.ok(cell.width > 11 && Math.abs(cell.width - cell.height) < 1, JSON.stringify(cell));
    await app.resize(wide, tall);
    await new Promise((resolve) => setTimeout(resolve, 300));
    // One day of data is a column, not a slab spanning the chart.
    assert.ok(
      await app.ev(
        `(() => { const b = document.querySelector(".insights .insight-bar"); return b !== null && b.getBoundingClientRect().width <= 50; })()`,
      ),
      "single-day bar stays narrow",
    );
    // The axis label is centred under its bar, whatever the day count.
    assert.ok(
      await app.ev(
        `(() => {
          const bar = document.querySelector(".insights .insight-bar")?.getBoundingClientRect();
          const tick = document.querySelector(".insights .insight-axis span")?.getBoundingClientRect();
          return (
            bar !== undefined &&
            tick !== undefined &&
            tick.width > 0 &&
            Math.abs((bar.left + bar.right) / 2 - (tick.left + tick.right) / 2) < 2
          );
        })()`,
      ),
      "axis label sits under its bar",
    );
    await app.shot("insights");
  });

  it("keeps none of the conversation in the ledger", () => {
    const ledger = readFileSync(join(box.data, "usage-ledger.jsonl"), "utf8");
    assert.match(ledger, /"timing"/);
    assert.doesNotMatch(ledger, /机密口令|a\.txt/);
  });

  it("stays usable in a small window and in another language", async () => {
    await app.resize(640, 480);
    await app.ev(
      `[...document.querySelectorAll(".insight-ranges button")].find((b) => b.textContent === "今日").click()`,
    );
    await app.until(
      `document.querySelector(".insight-ranges [aria-selected=true]").textContent === "今日"`,
    );
    // Today is drawn by clock hour, not as one slab per day; the data
    // arrives after the tab flips, so wait on the chart's own title.
    await app.until(
      `document.querySelector(".insights .insight-wide h5")?.textContent.startsWith("每小时用量")`,
    );
    // One slot per hour elapsed so far, data or not.
    await app.until(
      `document.querySelectorAll(".insights .insight-bar").length === new Date().getHours() + 1`,
    );
    // The last hour's label stays inside the axis: its overflow goes inward,
    // so the trailing digit is never clipped at the card's edge.
    assert.ok(
      await app.ev(
        `(() => {
          const axis = document.querySelector(".insight-axis");
          const last = [...axis.querySelectorAll("span")].at(-1);
          if (last === undefined || last.textContent === "") return true;
          const range = document.createRange();
          range.selectNodeContents(last);
          const text = range.getBoundingClientRect();
          const box = axis.getBoundingClientRect();
          return text.right <= box.right + 0.5 && text.left >= box.left - 0.5;
        })()`,
      ),
      "the last hourly label paints inside the axis",
    );
    // Nothing is wider than the page: it scrolls down, never sideways.
    assert.ok(
      await app.ev(
        `(() => { const view = document.querySelector(".view.insights"); return view.scrollWidth <= view.clientWidth; })()`,
      ),
    );
    // Big figures shrink their font until the whole value shows — nothing clips.
    assert.ok(
      await app.ev(
        `[...document.querySelectorAll(".insights .big")].every((b) => b.scrollWidth <= b.clientWidth)`,
      ),
      "every big figure fits its card",
    );
    await app.shot("insights-small");
    await app.ev(`document.querySelector('.bar .icon-btn').click()`);
    await app.until(`!!document.querySelector(".pop.on")`);
    await app.ev(
      `[...document.querySelectorAll(".pop.on .opt")].find((b) => b.textContent === "English").click()`,
    );
    await app.until(`document.querySelector(".insights h1").textContent === "Usage insights"`);
    const stats = await text(".insights .insight-stats");
    assert.match(stats, /2 model requests/);
    // The page was written with the word list from the start: nothing of it is left in Chinese.
    assert.doesNotMatch(stats + (await text(".insights .insight-charts")), /[\u4e00-\u9fff]/);
  });
});
