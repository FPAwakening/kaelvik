import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

// A file long enough that reading it gives a result the window is handed cut down.
const lines = Array.from({ length: 200 }, (_, i) => `line ${i}: ${"x".repeat(40)}`).join("\n");
// Every read asks for a different line, so the run is not taken for going in circles.
const short = Array.from({ length: 200 }, (_, i) => `row ${i}`).join("\n");
const TURNS = 30;
const CALLS = 6;

describe("a long stored conversation", () => {
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "big.txt": `${lines}\nTHE END\n`, "a.txt": short });
    model = await startModel((body) => {
      const messages = body.messages;
      const last = messages.at(-1);
      if (last.role === "user" && last.content.includes("继续")) return { text: "接着做完了" };
      const done = messages.filter((m) => m.role === "assistant").length;
      if (done < TURNS) {
        return {
          text: `第 ${done} 步`,
          // Mostly short reads; the long file only near the end, which is what opens first
          // (and so the conversation stays well inside the model's window).
          calls: Array.from({ length: CALLS }, (_, i) => ({
            name: "file_read",
            arguments:
              i === 0 && done >= TURNS - 3
                ? { path: "big.txt", line_count: 300 + done }
                : { path: "a.txt", start_line: done * CALLS + i + 1, line_count: 1 },
          })),
        };
      }
      return { text: "全部读完" };
    });
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  let total = 0;
  it("is written out in full", async () => {
    await app.say("把 big.txt 反复读一遍");
    assert.match(await app.reply(), /全部读完/);
    total = TURNS * (1 + CALLS) + 2;
    await app.until(
      `window.kaelvik.listSessions().then((list) => list.some((s) => s.title.includes("big.txt")))`,
    );
  });

  it("keeps a draft and refuses to send, compact or branch an unreadable prefix", async () => {
    const id = await app.ev("window.kaelvik.currentSession().then((page) => page.id)");
    await app.close();
    const path = join(box.data, "conversations", `${id}.log`);
    const original = readFileSync(path);
    const damaged = Buffer.from(original);
    // Corrupt the first encrypted message only. Its header and the tail still open.
    const first = 8 + damaged.readUInt32LE(4);
    assert.equal(damaged[first + 4], 2);
    damaged[first + 5] ^= 1;
    writeFileSync(path, damaged);
    const before = model.requests.length;
    try {
      app = await launch(box, model);
      await app.until("window.kaelvik.currentSession().then((page) => page.start > 0)");
      await app.say("retry this draft");
      assert.equal(
        await app.ev('document.querySelector(".composer textarea").value'),
        "retry this draft",
      );
      assert.match(await app.notice(), /没能读出/);
      assert.equal(await app.ev("window.kaelvik.compact().then((result) => result.ok)"), false);
      assert.equal(await app.ev("window.kaelvik.rewind({ start: 0, ord: 1 })"), null);
      assert.equal(model.requests.length, before);
      assert.deepEqual(readFileSync(path), damaged);
    } finally {
      writeFileSync(path, original);
    }
    const restored = await app.ev("window.kaelvik.earlierMessages(10)");
    assert.equal(restored.start, 0);
    assert.equal(restored.messages.length, 10);
    await app.close();
    app = await launch(box, model);
  });

  it("opens from its end at once, without the earlier part", async () => {
    const page = await app.ev(`(async () => {
      const id = (await window.kaelvik.listSessions()).find((s) => s.title.includes("big.txt")).id;
      const t = performance.now();
      const page = await window.kaelvik.openSession(id);
      return { ms: performance.now() - t, start: page.start, count: page.messages.length, clipped: page.clipped?.length ?? 0, last: page.messages.at(-1) };
    })()`);
    assert.ok(page.start > 0, `opened from its end, not its start (${page.start})`);
    // A page is 150 messages, reaching back at most 40 more for the one that began its exchange.
    assert.ok(page.count <= 190, `${page.count} messages handed over`);
    assert.ok(page.clipped > 0, "long tool results come cut down");
    assert.equal(page.last.role, "assistant");
  });

  it("shows the whole of a cut-down result when it is opened", async () => {
    await app.ev(
      `[...document.querySelectorAll(".item.session .clip")].find((b) => b.textContent.includes("big.txt")).click()`,
    );
    await app.until(
      `[...document.querySelectorAll(".thread .msg.assistant")].some((m) => m.innerText.includes("全部读完"))`,
    );
    await app.ev(`[...document.querySelectorAll(".work")].at(-1).setAttribute("open", "")`);
    await app.until(`document.querySelectorAll(".work .tool-out.quiet").length > 0`);
    // Folded results are not on the page until opened.
    assert.equal(
      await app.ev(
        `[...document.querySelectorAll(".work .tool-out.quiet")].findLast((d) => d.previousElementSibling.textContent.includes("big.txt")).querySelector(".tool-out-text")`,
      ),
      null,
    );
    await app.ev(
      `[...document.querySelectorAll(".work .tool-out.quiet")].findLast((d) => d.previousElementSibling.textContent.includes("big.txt")).setAttribute("open", "")`,
    );
    await app.until(
      `[...document.querySelectorAll(".work .tool-out.quiet")].findLast((d) => d.previousElementSibling.textContent.includes("big.txt")).querySelector(".tool-out-text")?.textContent.includes("line 100:") === true`,
    );
    const text = await app.ev(
      `[...document.querySelectorAll(".work .tool-out.quiet")].findLast((d) => d.previousElementSibling.textContent.includes("big.txt")).querySelector(".tool-out-text").textContent`,
    );
    assert.doesNotMatch(text, /省略了/);
    assert.match(text, /THE END/);
  });

  it("refuses a clipped output request for the wrong turn or conversation", async () => {
    assert.deepEqual(
      await app.ev(`(async () => {
      const page = await window.kaelvik.currentSession();
      const at = page.messages.findIndex((message) =>
        message.role === "tool" && page.clipped.includes(message.toolCallId));
      const id = page.messages[at].toolCallId;
      const index = page.start + at;
      return [
        await window.kaelvik.sessionOutput(id, page.id, index - 1),
        await window.kaelvik.sessionOutput(id, "other", index),
      ];
    })()`),
      [null, null],
    );
  });

  it("pages back to its first message", async () => {
    for (let n = 0; n < 10; n += 1) {
      const more = await app.ev(
        `!![...document.querySelectorAll(".thread .btn")].find((b) => /更早/.test(b.textContent))`,
      );
      if (!more) break;
      await app.ev(
        `[...document.querySelectorAll(".thread .btn")].find((b) => /更早/.test(b.textContent)).click()`,
      );
      await app.sleep(400);
    }
    await app.until(
      `[...document.querySelectorAll(".thread .msg.user")].some((m) => m.innerText.includes("反复读一遍"))`,
    );
  });

  it("hands the model the whole conversation when it carries on", async () => {
    const before = model.requests.length;
    await app.say("继续");
    assert.equal(model.requests.length, before + 1);
    const sent = model.requests.at(-1).messages.filter((m) => m.role !== "system");
    assert.equal(sent.length, total + 1, "every earlier message is sent along");
    assert.match(JSON.stringify(sent[0]), /反复读一遍/);
    // The model gets results whole, never the window's cut-down copy.
    assert.doesNotMatch(JSON.stringify(sent), /省略了 \d+ 个字符/);
    assert.match(await app.reply(), /接着做完了/);
  });

  it("carries on with all of it again after a round trip through memory", async () => {
    await app.ev(`window.kaelvik.newSession()`);
    await app.open("会话");
    await app.ev(
      `[...document.querySelectorAll(".item.session .clip")].find((b) => b.textContent.includes("big.txt")).click()`,
    );
    await app.until(
      `[...document.querySelectorAll(".thread .msg.assistant")].some((m) => m.innerText.includes("接着做完了"))`,
    );
    await app.say("继续");
    const sent = model.requests.at(-1).messages.filter((m) => m.role !== "system");
    assert.equal(sent.length, total + 3);
  });

  it("raised no errors in the page", () => {
    assert.deepEqual(app.errors, []);
  });
});
