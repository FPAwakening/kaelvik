import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

/** The scripted model for the composer and transcript interaction cases. */
function script(body) {
  const last = lastOf(body);
  if (last.role === "tool") {
    const tag = /^\[a\.txt#([0-9a-f]+)\]\n/.exec(last.text)?.[1];
    if (tag !== undefined) {
      return {
        calls: [
          {
            name: "file_write",
            arguments: { path: "a.txt", content: "two\n", tag },
          },
        ],
      };
    }
    return { text: "文件处理完了。" };
  }
  if (last.text.includes("改文件")) {
    return { calls: [{ name: "file_read", arguments: { path: "a.txt" } }] };
  }
  if (last.text.includes("改听这句")) return { text: "按新指示回答。" };
  if (last.text.includes("短慢一轮")) return { delay: 1200, text: "第一轮结束。" };
  if (last.text.includes("慢慢")) {
    return {
      pieces: Array.from({ length: 90 }, (_, index) => `第 ${index} 行输出，用来把对话撑高。\n\n`),
      pieceDelay: 35,
    };
  }
  return { text: "好的。" };
}

describe("running-conversation interactions", () => {
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel(script);
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("uses the available width in a full window instead of a narrow column", async () => {
    await app.resize(1800, 1000);
    await app.sleep(300);
    const widths = await app
      .ev(`JSON.stringify({
      thread: document.querySelector(".thread").getBoundingClientRect().width,
      composer: document.querySelector(".composer").getBoundingClientRect().width,
      rows: [...document.querySelectorAll(".composer-bar > *, .composer-bar .tail > *")].map((el) => el.getBoundingClientRect().top),
    })`)
      .then(JSON.parse);
    assert.ok(widths.thread > 950, `thread width was ${widths.thread}`);
    assert.ok(widths.composer > 950, `composer width was ${widths.composer}`);
    assert.ok(
      Math.max(...widths.rows) - Math.min(...widths.rows) < 10,
      "composer controls wrap in a full window",
    );
  });

  it("lets the person scroll up while output is still streaming", async () => {
    await app.say("慢慢输出", { wait: false });
    await app.until(
      `document.querySelector(".scroll").scrollHeight > document.querySelector(".scroll").clientHeight + 300`,
    );
    await app.ev(`(() => {
      const view = document.querySelector(".scroll");
      view.dispatchEvent(new WheelEvent("wheel", { deltaY: -600, bubbles: true, cancelable: true }));
      view.scrollTop = 0;
    })()`);
    await app.sleep(500);
    assert.equal(await app.ev(`document.querySelector(".scroll").scrollTop`), 0);
    // It is still streaming, so this was not merely the run having ended.
    assert.equal(
      await app.ev(`!!document.querySelector('.composer .send-btn[aria-label="停止"]')`),
      true,
    );
    await app.settle();
  });

  it("offers a jump back to the newest output after scrolling up", async () => {
    await app.say("慢慢输出", { wait: false });
    await app.until(
      `document.querySelector(".scroll").scrollHeight > document.querySelector(".scroll").clientHeight + 300`,
    );
    await app.ev(`(() => {
      const view = document.querySelector(".scroll");
      view.dispatchEvent(new WheelEvent("wheel", { deltaY: -600, bubbles: true, cancelable: true }));
      view.scrollTop = 0;
      view.dispatchEvent(new Event("scroll", { bubbles: false }));
    })()`);
    await app.until(`document.querySelector(".to-latest") !== null`);
    await app.ev(`document.querySelector(".to-latest").click()`);
    await app.until(
      `document.querySelector(".to-latest") === null &&
       document.querySelector(".scroll").scrollHeight - document.querySelector(".scroll").scrollTop - document.querySelector(".scroll").clientHeight < 80`,
    );
    await app.settle();
  });

  it("cuts the reply in progress short when a message is steered in", async () => {
    const repliesBefore = await app.ev(
      `document.querySelectorAll(".thread .msg.assistant").length`,
    );
    await app.say("慢慢引导", { wait: false });
    await app.until(`!!document.querySelector('.composer .send-btn[aria-label="停止"]')`);
    // The reply streams ninety lines at 35ms apiece; steering long before it
    // ends is what once queued behind it — and what now interrupts it, because
    // a stuck operation must never hold a message back indefinitely. The first
    // line of *this* reply must be on screen before the steering starts:
    // interrupted earlier there is nothing streamed to commit, interrupted
    // later the reply has already run to its end — neither is the cut this
    // test pins down. Counting replies is what tells this one apart from the
    // full replies the earlier tests in this shared session wrote.
    await app.until(
      `document.querySelectorAll(".thread .msg.assistant").length > ${repliesBefore} &&
       [...document.querySelectorAll(".thread .msg.assistant")].at(-1)?.innerText.includes("第 0 行")`,
    );
    await app.setValue(
      `document.querySelector(".composer textarea")`,
      "改听这句",
      "HTMLTextAreaElement",
    );
    await app.ev(`document.querySelector(".composer .send-btn").click()`);
    await app.until(`document.querySelectorAll(".queue .tag").length === 1`);
    await app.ev(`document.querySelector(".queue .queue-act").click()`);
    // The pending mark is not asserted here: steering interrupts the operation
    // in flight, so the message is read within milliseconds of being marked —
    // a state that brief cannot be polled for. The interruption notice is the
    // observable the person actually gets.
    await app.until(
      `[...document.querySelectorAll(".thread .notice")].some((n) => n.innerText.includes("已中断"))`,
      15000,
    );
    assert.equal(await app.ev(`document.querySelectorAll(".queue .tag").length`), 0);
    const answered = await app
      .until(
        `[...document.querySelectorAll(".thread .msg.assistant")].at(-1)?.innerText === "按新指示回答。"`,
        20000,
      )
      .then(
        () => true,
        () => false,
      );
    if (!answered) {
      console.log(
        "DIAG thread:",
        await app.ev(`JSON.stringify({
          assistant: [...document.querySelectorAll(".thread .msg.assistant")].map((m) => m.innerText.slice(0, 30)),
          users: [...document.querySelectorAll(".thread .msg.user")].map((m) => m.innerText.slice(0, 20)),
          notices: [...document.querySelectorAll(".thread .notice")].map((n) => n.innerText.slice(0, 40)),
          queue: document.querySelectorAll(".queue .tag").length,
          busy: !!document.querySelector('.composer .send-btn[aria-label="停止"]'),
        })`),
      );
      console.log(
        "DIAG requests:",
        JSON.stringify(
          model.requests.map((r) =>
            r.messages.map((m) => `${m.role}:${String(m.content).slice(0, 18)}`),
          ),
        ),
      );
    }
    assert.ok(answered, "the steered message was answered");
    const idled = await app
      .until(`!document.querySelector('.composer .send-btn[aria-label="停止"]')`, 8000)
      .then(
        () => true,
        () => false,
      );
    if (!idled) {
      const state = await app.ev(`JSON.stringify({
        assistant: [...document.querySelectorAll(".thread .msg.assistant")].map((m) => m.innerText.slice(0, 30)),
        users: [...document.querySelectorAll(".thread .msg.user")].map((m) => m.innerText.slice(0, 20)),
        notices: [...document.querySelectorAll(".thread .notice")].map((n) => n.innerText.slice(0, 40)),
        queue: document.querySelectorAll(".queue .tag").length,
        busy: !!document.querySelector('.composer .send-btn[aria-label="停止"]'),
        working: document.querySelector(".working")?.innerText ?? null,
      })`);
      (await import("node:fs")).writeFileSync(
        "steer-diag.json",
        state +
          "\n" +
          JSON.stringify(
            model.requests.map((r) =>
              r.messages.map((m) => `${m.role}:${String(m.content).slice(0, 18)}`),
            ),
          ),
      );
    }
    assert.ok(idled, "the run went idle after answering");
    const settled = await app.settle(10000).then(
      () => true,
      () => false,
    );
    if (!settled) {
      const dump = (await import("node:fs")).writeFileSync;
      dump(
        "steer-diag.json",
        (await app.ev(`JSON.stringify({
          btnLabel: document.querySelector(".composer .send-btn")?.getAttribute("aria-label"),
          btnBusy: document.querySelector(".composer .send-btn")?.getAttribute("aria-busy"),
          busy: !!document.querySelector('.composer .send-btn[aria-label="停止"]'),
          pendingUsers: document.querySelectorAll(".thread .msg.user.pending").length,
          queue: document.querySelectorAll(".queue .tag").length,
          working: document.querySelector(".working")?.innerText ?? null,
          lastAssistant: [...document.querySelectorAll(".thread .msg.assistant")].at(-1)?.innerText.slice(0, 40) ?? null,
        })`)) +
          "\n" +
          JSON.stringify(
            model.requests.map((r) =>
              r.messages.map((m) => `${m.role}:${String(m.content).slice(0, 18)}`),
            ),
          ),
      );
    }
    assert.ok(settled, "the conversation settled after the steered answer");
    assert.equal(await app.reply(), "按新指示回答。");
    const users = model.requests
      .at(-1)
      .messages.filter((message) => message.role === "user")
      .map((message) => message.content);
    assert.ok(
      users.some((content) => content.includes("慢慢引导")),
      "the original question stayed in the transcript",
    );
    assert.ok(
      users.some((content) => content.includes("改听这句")),
      "the steering message reached the model",
    );
    // What streamed before the interruption is committed as the reply it was:
    // the person and the model see the same words, cut off where it was cut.
    // Earlier tests in this shared session wrote their own full replies, so
    // the reply under test is the last assistant message, not any of them.
    const assistants = model.requests
      .at(-1)
      .messages.filter((message) => message.role === "assistant")
      .map((message) => JSON.stringify(message.content));
    const cut = assistants.at(-1) ?? "";
    assert.match(cut, /第 \d+ 行输出/);
    assert.ok(!cut.includes("第 89 行输出"), "the reply was cut short, not run to its end");
    // Once the run has read it, it is an ordinary message of the thread.
    assert.equal(await app.ev(`document.querySelector(".thread .msg.user.pending")`), null);
    assert.equal(await app.ev(`document.querySelectorAll(".queue .tag").length`), 0);
  });

  it("lets plan mode be chosen during a run and applies it to the next message", async () => {
    await app.say("短慢一轮", { wait: false });
    await app.until(`!!document.querySelector('.composer .send-btn[aria-label="停止"]')`);
    await app.ev(
      `[...document.querySelectorAll(".seg.mode button")].find((b) => b.textContent === "计划").click()`,
    );
    await app.until(
      `[...document.querySelectorAll(".seg.mode button")].find((b) => b.textContent === "计划")?.getAttribute("aria-pressed") === "true"`,
    );
    await app.say("改文件", { queue: true });
    const first = model.requests.find(
      (request) =>
        request.messages.at(-1)?.role === "user" && request.messages.at(-1).content === "改文件",
    );
    assert.ok(first !== undefined, "the queued message was sent");
    const offered = first.tools.map((tool) => tool.function.name);
    assert.ok(!offered.includes("file_edit"), "plan mode kept write tools out of the next request");
    await app.ev(
      `[...document.querySelectorAll(".seg.mode button")].find((b) => b.textContent === "执行").click()`,
    );
  });

  it("lets the model be changed during a run and uses it for the next message", async () => {
    const added = await app.ev(`(async () => {
      const current = await window.kaelvik.settings();
      const first = current.models[0];
      const saved = await window.kaelvik.saveSettings({
        models: [
          { id: first.id, name: first.name, baseUrl: ${JSON.stringify(model.url)}, model: "scripted", apiKey: "", contextTokens: first.contextTokens },
          { name: "贝塔", baseUrl: ${JSON.stringify(model.url)}, model: "fake-beta", apiKey: "e2e-key-not-a-secret", contextTokens: 128000 },
        ],
        roles: { main: first.id },
      });
      return typeof saved === "string" ? saved : "ok";
    })()`);
    assert.equal(added, "ok");
    await app.sleep(300);
    await app.say("短慢一轮", { wait: false });
    await app.until(`!!document.querySelector('.composer .send-btn[aria-label="停止"]')`);
    assert.match(
      await app.ev(
        `window.kaelvik.info().then((info) => info.models.map((model) => model.name).join(","))`,
      ),
      /贝塔/,
    );
    await app.ev(`document.querySelector(".model-pick > button").click()`);
    await app.sleep(300);
    await app.until(
      `[...document.querySelectorAll(".pick-menu button")].some((b) => b.textContent === "贝塔")`,
    );
    await app.ev(
      `[...document.querySelectorAll(".pick-menu button")].find((b) => b.textContent === "贝塔").click()`,
    );
    await app.until(`document.querySelector(".model-pick > button")?.textContent.includes("贝塔")`);
    await app.settle();
    await app.say("改听这句");
    assert.equal(model.requests.at(-1).model, "fake-beta");
  });

  it("opens a visible review from the change summary and offers file-manager actions", async () => {
    await app.say("改文件", { approve: true });
    assert.equal(readFileSync(join(box.workspace, "a.txt"), "utf8"), "two\n");
    assert.ok(
      (await app.ev(
        `document.querySelectorAll('button[aria-label^="在文件管理器中显示"]').length`,
      )) > 0,
    );
    await app.ev(
      `[...document.querySelectorAll(".changes .btn")].find((b) => b.textContent === "查看变更").click()`,
    );
    await app.until(`!!document.querySelector(".review-page")`);
    assert.match(await app.ev(`document.querySelector(".review-page").innerText`), /审阅改动/);
    await app.ev(`document.querySelector('button[aria-label="关闭审阅"]').click()`);
    assert.equal(await app.ev(`!!document.querySelector(".review-page")`), false);
    assert.equal(await app.ev(`!!document.querySelector(".path-open")`), true);
  });

  it("opens context details from the ring, toggles full-width work panel preview, and starts a task from the workbench prompt", async () => {
    await app.ev(`document.querySelector(".ctx-ring").click()`);
    await app.until(`!!document.querySelector(".ctx-pop")`);
    assert.match(await app.ev(`document.querySelector(".ctx-pop").innerText`), /已完成 \d+ 轮/);
    await app.ev(`document.querySelector(".ctx-ring").click()`);
    await app.until(`!document.querySelector(".ctx-pop")`);

    await app.ev(`document.querySelector(".panel .maximize").click()`);
    await app.until(`!!document.querySelector("#session.panel-max")`);
    await app.ev(`document.querySelector(".panel .maximize").click()`);
    await app.until(`!document.querySelector("#session.panel-max")`);

    // Multi-turn conversations surface the turn minimap rail on the right edge.
    assert.ok(
      (await app.ev(`document.querySelectorAll(".turn-minimap .minimap-dash").length`)) >= 2,
    );
    await app.ev(`document.querySelector(".turn-minimap .minimap-dash").click()`);

    await app.open("工作台");
    await app.until(`!!document.querySelector(".home-prompt textarea")`);
    // The card and the box to write in are one piece, and the card says what to do with a project open.
    assert.equal(
      await app.ev(`(() => {
        const card = document.querySelector(".home-stage.joined > .intro, .home-stage.joined > .hero").getBoundingClientRect();
        const box = document.querySelector(".home-stage.joined > .home-prompt").getBoundingClientRect();
        return Math.abs(box.top - card.bottom) <= 1;
      })()`),
      true,
    );
    assert.match(await app.ev(`document.querySelector(".intro p").textContent`), /直接写下任务/);
    await app.setValue(
      `document.querySelector(".home-prompt textarea")`,
      "从工作台直接发起任务",
      "HTMLTextAreaElement",
    );
    await app.ev(`document.querySelector(".home-prompt .btn.primary").click()`);
    await app.settle();
    assert.ok(
      await app.ev(
        `[...document.querySelectorAll(".thread .msg.user")].some((m) => m.innerText.includes("从工作台直接发起任务"))`,
      ),
    );
  });

  it("raised no errors in the page", () => {
    assert.deepEqual(app.errors, []);
  });
});
