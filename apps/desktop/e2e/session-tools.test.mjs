import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

const windows = process.platform === "win32";

/** The person's last message, and how many tool results have come back since. */
function progress(body) {
  const at = body.messages.findLastIndex((message) => message.role === "user");
  const user = body.messages[at];
  return {
    said: typeof user?.content === "string" ? user.content : JSON.stringify(user?.content),
    done: body.messages.slice(at + 1).filter((message) => message.role === "tool").length,
  };
}

describe("tools that keep a session, ask, and reach further", () => {
  let box;
  let shared;
  let model;
  let app;

  /** The results of the tools called for the last message, in order. */
  const results = () => {
    const messages = model.requests.at(-1).messages;
    const at = messages.findLastIndex((message) => message.role === "user");
    return messages
      .slice(at + 1)
      .filter((message) => message.role === "tool")
      .map((message) => message.content);
  };
  const system = () => {
    const first = model.requests.at(-1).messages[0];
    return typeof first.content === "string" ? first.content : JSON.stringify(first.content);
  };

  before(async () => {
    box = sandbox({
      "sub/here.txt": "x\n",
      "notes.ipynb": JSON.stringify({
        cells: [
          { cell_type: "markdown", source: ["# 实验记录\n"] },
          { cell_type: "code", source: ["print('hello-notebook')\n"], outputs: [] },
        ],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5,
      }),
    });
    // A directory beside the project, linked to it by the person before the app starts.
    shared = join(dirname(box.workspace), "shared");
    mkdirSync(shared);
    writeFileSync(join(shared, "contract.txt"), "shared-contract-v2\n");
    writeFileSync(join(dirname(box.workspace), "stranger.txt"), "not linked\n");
    writeFileSync(
      join(box.data, "linked-dirs.json"),
      JSON.stringify({ [box.workspace]: [shared] }),
    );
    model = await startModel((body) => {
      const { said, done } = progress(body);
      const call = (name, args) => ({ calls: [{ name, arguments: args }] });
      if (said.includes("会话壳")) {
        if (done === 0) return call("shell_exec", { command: "cd sub" });
        if (done === 1) return call("shell_exec", { command: windows ? "cd" : "pwd" });
        if (done === 2) {
          return call("shell_type", { text: windows ? "echo typed-ok\r\n" : "echo typed-ok\n" });
        }
        return { text: "壳还在 sub 里。" };
      }
      if (said.includes("长选项")) {
        if (done === 0) {
          return call("ask_question", {
            question: "第二次调用时传入的包装号该用哪一个？",
            options: [
              "每次推送的都是不带后缀的原始包装号，由本侧负责把后续的改动逐次拼回去再使用，直到最后一次推送时才把完整的修正结果一并写入并交由下游继续处理，这样在任何时刻都不会出现包装号缺失或者顺序错乱的情况",
              "第一次推送原始包装号，之后再调用时推送的是上一次修正后的完整包装号",
            ],
          });
        }
        return { text: "收到。" };
      }
      if (said.includes("问我")) {
        if (done === 0) {
          return call("ask_question", {
            question: "用哪个数据库？",
            options: ["Postgres", "SQLite"],
          });
        }
        return { text: "收到。" };
      }
      if (said.includes("连问")) {
        if (done === 0) {
          return call("ask_question", {
            questions: [
              { question: "前端用什么？", options: ["React", "Vue"] },
              { question: "后端用什么？" },
            ],
          });
        }
        return { text: "收到。" };
      }
      if (said.includes("命令写共享")) {
        if (done === 0) {
          return call("shell_run", {
            command: `echo from-command> "${join(shared, "built.txt")}"`,
          });
        }
        return { text: "写好了。" };
      }
      if (said.includes("读共享")) {
        if (done === 0) return call("file_read", { path: join(shared, "contract.txt") });
        if (done === 1) {
          return call("file_read", { path: join(dirname(box.workspace), "stranger.txt") });
        }
        return { text: "读完了。" };
      }
      if (said.includes("读笔记本")) {
        if (done === 0) return call("file_read", { path: "notes.ipynb" });
        return { text: "读完了。" };
      }
      if (said.includes("记住")) {
        if (done === 0) return call("remember", { text: "偏好用 pnpm 而不是 npm", scope: "user" });
        return { text: "记下了。" };
      }
      if (said.includes("长输出")) {
        if (done === 0) {
          const lines = Array.from(
            { length: 60 },
            (_, i) => `echo commit-${i}-TASK-12969-较长中文说明文字填充行填充填充`,
          ).join(windows ? " & " : " ; ");
          return call("shell_run", { command: lines });
        }
        return { text: "跑完了。" };
      }
      return { text: "好的。" };
    });
    app = await launch(box, model);
  });

  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("keeps the working directory between commands in the session shell, and takes typed input", async () => {
    await app.say("用会话壳进 sub 再看在哪", { approve: true });
    const [entered, where, typed] = results();
    assert.match(entered, /exit code 0/);
    assert.match(where, /exit code 0/);
    // The second command ran where the first one left the shell, not back at the project root.
    assert.match(where, /project.sub\s*$/);
    assert.match(typed, /typed-ok/);
  });

  it("puts a question to the person as choices, and hands the model the one picked", async () => {
    await app.say("问我用什么", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan) .ask-input")`);
    assert.match(await app.card(), /用哪个数据库？/);
    // An option's text is its last span; the first is the A/B/C key badge.
    const buttons = await app.ev(
      `[...document.querySelectorAll(".gate:not(.plan) .btn")].map((b) => b.querySelector("span:last-child")?.textContent ?? b.textContent)`,
    );
    assert.ok(buttons.includes("Postgres") && buttons.includes("SQLite"));
    // A question is answered, not approved in advance.
    assert.equal(
      buttons.some((label) => label.includes("本会话内允许") || label.includes("总是允许")),
      false,
    );
    await app.ev(
      `[...document.querySelectorAll(".gate:not(.plan) .btn")].find((b) => (b.querySelector("span:last-child")?.textContent ?? b.textContent) === "SQLite").click()`,
    );
    await app.settle();
    assert.match(results()[0], /SQLite/);
  });

  it("wraps a long answer option inside the card instead of spilling out of it", async () => {
    await app.say("长选项问我", { wait: false });
    // Answered cards stay in the transcript, so scope everything to the newest one.
    await app.until(
      `[...document.querySelectorAll(".gate:not(.plan)")].some((g) => g.innerText.includes("每次推送"))`,
    );
    const sizes = await app.ev(`(() => {
      const gate = [...document.querySelectorAll(".gate:not(.plan)")].pop();
      const card = gate.getBoundingClientRect();
      return [...gate.querySelectorAll(".btn")].map((b) => {
        const r = b.getBoundingClientRect();
        // An option button's text is its last span; the first is the A/B/C key badge.
        const text = (b.querySelector("span:last-child")?.textContent ?? b.textContent).slice(0, 8);
        return { label: text, right: r.right - card.right, height: r.height };
      });
    })()`);
    for (const size of sizes) {
      assert.ok(size.right <= 1, `${size.label} spills out of the card: ${JSON.stringify(size)}`);
    }
    // The sentence-long option wraps onto several lines rather than one overflowing line.
    const long = sizes.find((size) => size.label.startsWith("每次推送"));
    assert.ok(long !== undefined && long.height > 34, `no wrapping: ${JSON.stringify(sizes)}`);
    await app.ev(
      `[...document.querySelectorAll(".gate:not(.plan)")].pop().querySelector(".btn").click()`,
    );
    await app.settle();
    assert.match(results().at(-1), /原始包装号/);
  });

  it("asks several questions on one card and hands every answer to the model", async () => {
    await app.say("连问两件事", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan) .ask-many")`);
    const card = await app.card();
    assert.match(card, /前端用什么？/);
    assert.match(card, /后端用什么？/);
    // Nothing can be sent until every question has an answer.
    assert.equal(await app.ev(`document.querySelector(".gate .btn.primary").disabled`), true);
    // Question one is answered by picking its option, question two in the person's own words.
    await app.ev(
      `[...document.querySelectorAll(".gate .ask-q")][0].querySelectorAll(".btn")[1].click()`,
    );
    await app.ev(`document.querySelectorAll(".gate .ask-input")[1].focus()`);
    await app.type("Koa");
    await app.ev(`document.querySelector(".gate .btn.primary").click()`);
    await app.settle();
    const [reply] = results();
    assert.match(reply, /Vue/);
    assert.match(reply, /Koa/);
    assert.match(reply, /前端用什么？/);
  });

  it("takes an answer typed in the person's own words", async () => {
    await app.say("再问我一次", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan) .ask-input")`);
    await app.ev(`document.querySelector(".gate:not(.plan) .ask-input").focus()`);
    await app.type("都不用，先用内存");
    await app.key("Enter");
    await app.settle();
    assert.match(results()[0], /都不用，先用内存/);
  });

  it("answers a single question with the explicit button beside the person's own words", async () => {
    await app.say("按钮回答问我", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan) .ask-own")`);
    // The own-words row is its own row below the options, input first and the button beside it.
    const row = await app.ev(`(() => {
      const own = document.querySelector(".gate:not(.plan) .ask-own");
      const btn = own.querySelector(".btn.primary");
      return {
        basis: getComputedStyle(own).flexBasis,
        disabled: btn.disabled,
        label: btn.textContent,
      };
    })()`);
    assert.equal(row.basis, "100%");
    assert.equal(row.disabled, true);
    assert.equal(row.label, "回答");
    await app.ev(`document.querySelector(".gate:not(.plan) .ask-own .ask-input").focus()`);
    await app.type("先内存");
    assert.equal(
      await app.ev(`document.querySelector(".gate:not(.plan) .ask-own .btn.primary").disabled`),
      false,
    );
    await app.ev(`document.querySelector(".gate:not(.plan) .ask-own .btn.primary").click()`);
    await app.settle();
    assert.match(results()[0], /先内存/);
  });

  it("routes what is typed in the composer into the waiting question card", async () => {
    await app.say("路由回答问我", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan) .ask-input")`);
    // Typing in the composer and hitting send answers the waiting card instead of queueing a message.
    await app.ev(
      `(() => { const area = document.querySelector(".composer textarea"); const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set; setter.call(area, "走底部的输入框"); area.dispatchEvent(new Event("input", { bubbles: true })); })()`,
    );
    await app.ev(`document.querySelector(".composer .send-btn").click()`);
    await app.settle();
    assert.match(results()[0], /走底部的输入框/);
    // No extra user message was added to the transcript: the card itself carries the answer.
    assert.equal(
      await app.ev(
        `[...document.querySelectorAll(".thread .msg.user")].filter((m) => m.innerText.includes("走底部的输入框")).length`,
      ),
      0,
    );
  });

  it("lets the wheel scroll the transcript itself over an opened long output", async () => {
    await app.say("长输出滚一下", { approve: true });
    await app.ev(
      `[...document.querySelectorAll(".scroll details")].forEach((d) => { d.open = true; })`,
    );
    await app.sleep(300);
    const layout = await app.ev(`(() => {
      const view = document.querySelector(".scroll");
      const inner = document.querySelector(".scroll .tool-out.long[open] .tool-out-text");
      return {
        canScroll: view.scrollHeight > view.clientHeight,
        // An opened output expands in full: the transcript is the only scroller, so the wheel
        // over it moves the page instead of a nested box.
        inner: inner === null ? null : getComputedStyle(inner).overflowY,
      };
    })()`);
    assert.equal(layout.inner, "visible");
    assert.equal(layout.canScroll, true);
    // Bring the output itself into view, then wheel with the pointer over it: the page must move.
    await app.ev(
      `document.querySelector(".scroll .tool-out.long[open] .tool-out-text").scrollIntoView({ block: "start" })`,
    );
    await app.ev(`document.querySelector(".scroll").scrollTop -= 120`);
    await app.sleep(150);
    const before = await app.ev(`document.querySelector(".scroll").scrollTop`);
    const at = await app.ev(`(() => {
      const view = document.querySelector(".scroll").getBoundingClientRect();
      const inner = document.querySelector(".scroll .tool-out.long[open] .tool-out-text").getBoundingClientRect();
      const top = Math.max(inner.top, view.top) + 30;
      const bottom = Math.min(inner.bottom, view.bottom) - 30;
      return { x: Math.round(inner.x + inner.width / 2), y: Math.round((top + bottom) / 2) };
    })()`);
    for (let i = 0; i < 3; i += 1) {
      await app.wheel(at.x, at.y, 240);
      await app.sleep(80);
    }
    const top = await app.ev(`document.querySelector(".scroll").scrollTop`);
    assert.ok(top > before + 400, `the transcript itself did not scroll: ${before} -> ${top}`);
  });

  it("reads a linked directory by absolute path, and nothing else outside the project", async () => {
    await app.say("读共享的合同");
    const [linked, stranger] = results();
    assert.match(linked, /shared-contract-v2/);
    assert.doesNotMatch(stranger, /not linked/);
    // The agent is told the directory is there to be reached.
    assert.ok(system().includes(shared));
  });

  it("lets a command write in the linked directory", async () => {
    await app.say("用命令写共享目录", { approve: true });
    assert.match(readFileSync(join(shared, "built.txt"), "utf8"), /from-command/);
    // The change is reported by absolute path so it is told apart from the project's own files.
    assert.match(results()[0], /built\.txt/);
    assert.match(results()[0], new RegExp(shared.replace(/[\\/]/g, "[/\\\\]")));
  });

  it("links a suggested directory from the composer's folder menu and unchecks it off", async () => {
    // A directory the app remembers as a project, offered in the menu's recent section.
    const elsewhere = join(dirname(box.workspace), "elsewhere");
    mkdirSync(elsewhere);
    const memory = join(box.data, "workspace.json");
    const stored = existsSync(memory) ? JSON.parse(readFileSync(memory, "utf8")) : {};
    writeFileSync(memory, JSON.stringify({ ...stored, recent: [elsewhere] }));
    // The seeded link shows on the chip as a count, and opens checked in the menu.
    const chip = `document.querySelector(".linked-pick > button")`;
    await app.until(`${chip}?.getAttribute("aria-label") === "链接目录"`);
    await app.ev(`${chip}.click()`);
    const row = (dir) =>
      `[...document.querySelectorAll(".linked-menu [role=menuitemcheckbox]")].find((b) => b.title === ${JSON.stringify(dir)})`;
    await app.until(`${row(shared)}?.getAttribute("aria-checked") === "true"`);
    await app.until(`${row(elsewhere)}?.getAttribute("aria-checked") === "false"`);
    // Checking the suggestion links it; unchecking it takes it off again.
    await app.ev(`${row(elsewhere)}.click()`);
    await app.until(`${row(elsewhere)}?.getAttribute("aria-checked") === "true"`);
    assert.deepEqual(
      JSON.parse(readFileSync(join(box.data, "linked-dirs.json"), "utf8"))[box.workspace],
      [shared, elsewhere],
    );
    await app.ev(`${row(elsewhere)}.click()`);
    await app.until(`${row(elsewhere)}?.getAttribute("aria-checked") === "false"`);
    assert.deepEqual(
      JSON.parse(readFileSync(join(box.data, "linked-dirs.json"), "utf8"))[box.workspace],
      [shared],
    );
    await app.ev(`document.querySelector(".linked-pick .pick-back")?.click()`);
  });

  it("lists the linked directory in settings and lets the person remove it", async () => {
    await app.open("设置");
    const group = `document.querySelector('.set-group[data-group="linked"]')`;
    await app.until(`${group}?.innerText.includes(${JSON.stringify(shared)})`);
    await app.ev(
      `[...${group}.querySelectorAll(".btn")].find((b) => b.textContent === "移除").click()`,
    );
    await app.until(`${group}.innerText.includes("没有链接目录")`);
    assert.deepEqual(JSON.parse(readFileSync(join(box.data, "linked-dirs.json"), "utf8")), {});
    await app.open("会话");
  });

  it("reads a notebook as its cells' text", async () => {
    await app.say("读笔记本");
    assert.match(results()[0], /实验记录[\s\S]*hello-notebook/);
  });

  it("writes a personal fact outside the project and tells the next turn about it", async () => {
    await app.say("记住我的偏好", { approve: true });
    const file = join(box.data, "AGENTS.md");
    assert.match(readFileSync(file, "utf8"), /偏好用 pnpm 而不是 npm/);
    assert.equal(existsSync(join(box.workspace, ".kaelvik/AGENTS.md")), false);
    await app.say("你好");
    assert.match(system(), /偏好用 pnpm 而不是 npm/);
  });

  it("raised no errors in the page", () => {
    assert.deepEqual(app.errors, []);
  });
});
