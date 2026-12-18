import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

/** What the scripted model does, decided by the last thing said to it. */
function script(body) {
  const last = lastOf(body);
  if (last.role === "tool") {
    // "Activated" the first time, "Already active" when an earlier case in this
    // conversation turned it on: either way the fetch itself is what is tested next.
    if (/(Activated|Already active): web_fetch/.test(last.text)) {
      return { calls: [{ name: "web_fetch", arguments: { url: "https://example.com/" } }] };
    }
    // A read answered: now change the same file — anchored edit when asked for one, a tagged write otherwise.
    const tag = /^\[a\.txt#([0-9a-f]+)\]\n/.exec(last.text)?.[1];
    if (tag !== undefined) {
      const user = body.messages.findLast((m) => m.role === "user");
      const said = typeof user?.content === "string" ? user.content : "";
      if (said.includes("锚点")) {
        return {
          calls: [
            {
              name: "file_edit",
              arguments: {
                path: "a.txt",
                tag,
                edits: [{ search: "one", replace: "ONE" }],
              },
            },
          ],
        };
      }
      return {
        calls: [
          {
            name: "file_write",
            arguments: {
              path: "a.txt",
              content: said.includes("three") ? "three\n" : "two\n",
              tag,
            },
          },
        ],
      };
    }
    if (last.text.includes("read it first")) {
      return { calls: [{ name: "file_read", arguments: { path: "a.txt" } }] };
    }
    if (/Denied by policy|Unknown tool/.test(last.text)) return { text: "那一步被策略拒绝了。" };
    return { text: "## 完成\n\n| 文件 | 改动 |\n| --- | --- |\n| a.txt | 改成了 two |" };
  }
  if (last.text.includes("<attached-file")) {
    return { text: "看到了附件。" };
  }
  if (last.text.includes("改成")) {
    return { calls: [{ name: "file_read", arguments: { path: "a.txt" } }] };
  }
  if (last.text.includes("运行")) {
    return { calls: [{ name: "shell_run", arguments: { command: 'node -e "console.log(6*7)"' } }] };
  }
  if (last.text.includes("清单")) {
    return {
      calls: [
        {
          name: "todo_write",
          arguments: {
            todos: [
              { content: "找到问题", status: "completed" },
              { content: "修复", status: "in_progress" },
              { content: "验证", status: "pending" },
            ],
          },
        },
      ],
    };
  }
  if (last.text.includes("锚点")) {
    return { calls: [{ name: "file_read", arguments: { path: "a.txt" } }] };
  }
  if (last.text.includes("想想")) {
    return { thinking: "先想想要做什么：用户让我想。", text: "想好了。" };
  }
  if (last.text.includes("慢点")) {
    return { delay: 900, text: "回复来了。" };
  }
  if (last.text.includes("查找网页工具")) {
    return { calls: [{ name: "tool_search", arguments: { query: "web_fetch" } }] };
  }
  if (last.text.includes("example.com")) {
    return { calls: [{ name: "tool_search", arguments: { names: ["web_fetch"] } }] };
  }
  return { text: "你好。" };
}

describe("a conversation", () => {
  let box;
  let model;
  let app;
  before(async () => {
    box = sandbox({ "a.txt": "one\n", ".env": "SECRET_TOKEN=do-not-leak\n" });
    model = await startModel(script);
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });
  const file = () => readFileSync(join(box.workspace, "a.txt"), "utf8");

  it("answers, and gives the model the working instructions and the tools", async () => {
    await app.say("你好");
    assert.equal(await app.reply(), "你好。");
    const request = model.requests.at(-1);
    assert.match(request.messages[0].content, /You are Kaelvik/);
    const offered = request.tools.map((tool) => tool.function.name);
    for (const name of [
      "file_read",
      "file_search",
      "file_edit",
      "shell_run",
      "todo_write",
      "tool_search",
    ]) {
      assert.ok(offered.includes(name), `${name} is offered`);
    }
    for (const name of ["web_fetch", "explore", "browser_open", "go_to_definition"]) {
      assert.ok(!offered.includes(name), `${name} starts deferred`);
    }
  });

  it("finds a deferred tool on demand and offers its schema on the next model turn", async () => {
    const before = model.requests.length;
    await app.say("查找网页工具");
    const discovery = model.requests[before].tools.map((tool) => tool.function.name);
    const followup = model.requests[before + 1].tools.map((tool) => tool.function.name);
    assert.ok(discovery.includes("tool_search"));
    assert.ok(!discovery.includes("web_fetch"));
    assert.ok(followup.includes("web_fetch"));
    assert.match(model.requests[before + 1].messages.at(-1).content, /Activated: web_fetch/);
  });

  it("runs a confined command without asking by default", async () => {
    await app.say("运行一下计算");
    assert.equal(await app.ev(`!!document.querySelector(".gate:not(.plan)")`), false);
    const result = model.requests.at(-1).messages.at(-1);
    assert.equal(result.role, "tool");
    assert.match(result.content, /42/);
  });

  it("changes a file, folds the work, renders the reply, and sums the change up", async () => {
    await app.setApproval("ask");
    const said = app.say("把 a.txt 改成 two", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan)")`);
    // The write asks first, and the card shows what it would change.
    const card = await app.card();
    assert.match(card, /总是允许/);
    assert.match(card, /a\.txt/);
    assert.match(card, /two|\+two|-one/);
    await app.answer(true);
    await said;
    await app.settle();
    assert.equal(file(), "two\n");
    assert.match(
      await app.ev(`[...document.querySelectorAll(".work > summary")].at(-1).innerText`),
      /用时 .* · 2 步/,
    );
    assert.equal(await app.ev(`[...document.querySelectorAll(".work")].at(-1).open`), false);
    assert.equal(
      await app.ev(
        `!!document.querySelector(".msg.assistant h2") && !!document.querySelector(".msg.assistant table")`,
      ),
      true,
    );
    // The card in the talk is a one-line sum-up; the file list lives in the rail,
    // which opens itself once there is something to review.
    assert.match(await app.ev(`document.querySelector(".changes").innerText`), /已编辑 1 个文件/);
    assert.equal(
      await app.ev(`document.getElementById("session").classList.contains("thin")`),
      false,
    );
    assert.match(await app.ev(`document.querySelector(".panel").innerText`), /a\.txt/);
    // Each step says how long it took, and the turn's summary its token spend.
    assert.match(
      await app.ev(`[...document.querySelectorAll(".work-rows .tool")].at(-1).textContent`),
      /秒/,
    );
    assert.match(
      await app.ev(`[...document.querySelectorAll(".work > summary")].at(-1).innerText`),
      /tokens/,
    );
    await app.setApproval("auto");
  });

  it("undoes the whole turn", async () => {
    await app.ev(
      `[...document.querySelectorAll(".changes .btn")].find((b) => b.textContent === "撤销本轮").click()`,
    );
    // Nothing is left undoable; the rail itself stays open because the earlier
    // default-auto command is still in its terminal tab.
    await app.until(
      `![...document.querySelectorAll(".changes .btn")].some((b) => b.textContent === "撤销本轮")`,
    );
    assert.equal(file(), "one\n");
  });

  it("rewinds to before a message: its changes are undone and the talk branches", async () => {
    await app.say("把 a.txt 改成 three", { approve: true });
    assert.equal(file(), "three\n");
    const users = await app.ev(`document.querySelectorAll(".msg.user").length`);
    // The rewind is a corner icon that arms first: the second click does it.
    await app.ev(`[...document.querySelectorAll(".rewind-mini")].at(-1).click()`);
    await app.until(
      `[...document.querySelectorAll(".rewind-mini")].at(-1).classList.contains("armed")`,
    );
    await app.ev(`[...document.querySelectorAll(".rewind-mini")].at(-1).click()`);
    await app.until(`document.querySelectorAll(".msg.user").length === ${users - 1}`);
    // The write made after that message is rolled back, and the talk continues without it.
    assert.equal(file(), "one\n");
    assert.match(
      await app.ev(`[...document.querySelectorAll(".msg.user")].at(-1).innerText`),
      /改成 two/,
    );

    // The branch's lineage is stored by the core and shown in the tree view.
    const list = await app.ev(`window.kaelvik.listSessions()`);
    const branch = list.find((session) => session.parent !== undefined);
    assert.ok(branch, "the rewind is listed as a branch");
    assert.ok(branch.fork > 0, "the branch records where it forked");
    await app.until(`!!document.querySelector(".tree-toggle")`);
    await app.ev(`document.querySelector(".tree-toggle").click()`);
    await app.until(`!!document.querySelector(".tag.fork")`);
    assert.match(
      await app.ev(`document.querySelector(".tag.fork").getAttribute("title")`),
      /保留前 \d+ 条消息/,
    );

    // Copying makes another branch at the end and opens it; nothing is rolled back.
    await app.ev(
      `[...document.querySelectorAll(".item.session")].find((row) => row.querySelector(".tag.fork")).querySelector(".more").click()`,
    );
    await app.ev(
      `[...document.querySelectorAll(".row-menu button")].find((button) => button.textContent === "复制为新会话").click()`,
    );
    await app.until(
      `window.kaelvik.listSessions().then((list) => list.filter((session) => session.parent !== undefined).length >= 2)`,
    );
    // Opening the copy remounts the conversation; wait for its transcript to
    // arrive before later tests type into the composer.
    await app.sleep(500);
    await app.until(`document.querySelectorAll(".msg.user").length === ${users - 1}`);
  });

  it("shows it is working the moment a message is sent", async () => {
    await app.say("慢点回答", { wait: false });
    await app.until(`!!document.querySelector(".working")`);
    assert.match(
      await app.ev(`document.querySelector(".working").innerText`),
      /正在等待模型回复\s*· /,
    );
    await app.settle();
    assert.equal(await app.ev(`!!document.querySelector(".working")`), false);
    assert.match(
      await app.ev(`[...document.querySelectorAll(".msg.assistant")].at(-1).innerText`),
      /回复来了/,
    );
  });

  it("edits a file by anchoring on its text", async () => {
    await app.say("用锚点修改 a.txt", { approve: true });
    assert.equal(file(), "ONE\n");
    writeFileSync(join(box.workspace, "a.txt"), "one\n");
  });

  it("shows the model's reasoning in a foldable block and returns it on the next turn", async () => {
    await app.say("想想再说");
    await app.until(`!!document.querySelector(".thinking")`);
    assert.match(
      await app.ev(`document.querySelector(".thinking-text").textContent`),
      /先想想要做什么/,
    );
    // Once the reply follows, the reasoning is folded away but still there.
    assert.equal(await app.ev(`document.querySelector(".thinking").open`), false);
    assert.match(
      await app.ev(`[...document.querySelectorAll(".msg.assistant")].at(-1).innerText`),
      /想好了/,
    );
    // The appearance preference hides reasoning entirely, and brings it back.
    await app.ev(`document.querySelector('button[aria-label="外观设置"]').click()`);
    await app.until(`!!document.querySelector(".pref-check input")`);
    await app.ev(`document.querySelector(".pref-check input").click()`);
    await app.until(`!document.querySelector(".thinking")`);
    await app.ev(`document.querySelector(".pref-check input").click()`);
    await app.until(`!!document.querySelector(".thinking")`);
    await app.ev(`document.querySelector(".pop.on .btn").click()`);

    // The completed reasoning is part of the assistant turn: the next tool-carrying
    // request returns it as reasoning_content rather than dropping it after display.
    await app.say("再想想");
    const previous = model.requests
      .at(-1)
      .messages.filter((message) => message.role === "assistant")
      .at(-1);
    assert.equal(previous.reasoning_content, "先想想要做什么：用户让我想。");
  });

  it("asks before running a command in confirmation mode, and runs it once allowed", async () => {
    await app.setApproval("ask");
    await app.say("运行一下计算", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan) dl")`);
    assert.match(await app.card(), /需要你确认：\s*执行命令[\s\S]*console\.log\(6\*7\)/);
    await app.answer(true);
    await app.settle();
    const result = model.requests.at(-1).messages.at(-1);
    assert.equal(result.role, "tool");
    assert.match(result.content, /42/);
  });

  it("does not run a command the person refuses", async () => {
    await app.say("再运行一下计算", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan) dl")`);
    await app.answer(false);
    await app.settle();
    assert.match(model.requests.at(-1).messages.at(-1).content, /Refused by the user/);
    await app.setApproval("auto");
  });

  it("shows the agent's task list in the side panel, stopped tasks marked", async () => {
    await app.say("列个清单");
    await app.until(`!!document.querySelector(".panel-tasks")`);
    const text = await app.ev(`document.querySelector(".panel-tasks").innerText`);
    assert.match(text, /任务 1\/3[\s\S]*修复/);
    // It folds to one line that still names the step in hand…
    await app.click(`document.querySelector(".panel-tasks > summary")`);
    await app.until(`!document.querySelector(".panel-tasks").open`);
    await app.until(`!!document.querySelector(".panel-tasks .panel-tasks-cur")`);
    await app.click(`document.querySelector(".panel-tasks > summary")`);
    await app.until(`document.querySelector(".panel-tasks").open`);
    // …and stays with the changes, the terminal and the files: the browser keeps its room.
    const tab = (label) =>
      `[...document.querySelectorAll(".panel .tabs button")].find((b) => b.innerText.trim().startsWith(${JSON.stringify(label)}))`;
    await app.click(tab("浏览器"));
    await app.until(`!document.querySelector(".panel-tasks")`);
    await app.click(tab("终端"));
    await app.until(`!!document.querySelector(".panel-tasks")`);
    await app.click(tab("改动"));
  });

  it("refuses to fetch a page the network policy does not allow, and tells the model so", async () => {
    await app.say("读一下 example.com");
    const result = model.requests.at(-1).messages.at(-1);
    assert.match(result.content, /not a destination the policy allows/);
  });

  it("in planning mode offers only tools that look, and refuses a change the model tries anyway", async () => {
    await app.ev(
      `[...document.querySelectorAll(".seg.mode button")].find((b) => b.textContent === "计划").click()`,
    );
    await app.sleep(500);
    await app.say("把 a.txt 改成 two");
    const offered = model.requests
      .at(-2)
      .tools.map((tool) => tool.function.name)
      .sort();
    assert.deepEqual(offered, [
      "file_find",
      "file_list",
      "file_read",
      "file_search",
      "todo_write",
      "tool_search",
      "web_fetch",
    ]);
    assert.equal(file(), "one\n");
    assert.equal(await app.reply(), "那一步被策略拒绝了。");
    await app.ev(
      `[...document.querySelectorAll(".seg.mode button")].find((b) => b.textContent === "执行").click()`,
    );
  });

  it("completes @file mentions and sends the file's text along", async () => {
    await app.setValue(
      `document.querySelector(".composer textarea")`,
      "看看 @a",
      "HTMLTextAreaElement",
    );
    await app.until(`!!document.querySelector(".mentions")`);
    await app.ev(
      `[...document.querySelectorAll(".mentions button")].find((b) => b.textContent === "a.txt").click()`,
    );
    assert.match(await app.ev(`document.querySelector(".composer textarea").value`), /@a\.txt /);
    await app.ev(`document.querySelector(".composer .send-btn").click()`);
    await app.settle();
    assert.match(await app.reply(), /看到了附件/);
  });

  it("never attaches a protected file named with @, and says it left it out", async () => {
    const before = model.requests.length;
    await app.say("看看 @.env 里写了什么");
    const sent = JSON.stringify(model.requests.slice(before));
    assert.ok(sent.length > 2, "the message still went to the model");
    assert.doesNotMatch(sent, /do-not-leak/);
    assert.match(
      await app.ev(
        `[...document.querySelectorAll(".msg.user .note")].map((n) => n.textContent).join("\\n")`,
      ),
      /没有附加.*\.env/,
    );
  });

  it("finds past talk by searching what was said", async () => {
    await app.setValue(`document.querySelector(".session-search")`, "改成 two");
    await app.until(
      `[...document.querySelectorAll(".item.session .clip")].some((b) => b.title.includes("改成 two"))`,
    );
    await app.setValue(`document.querySelector(".session-search")`, "");
  });

  it("shows how much of the context window the last request used", async () => {
    assert.match(await app.ev(`document.querySelector(".ctx")?.innerText ?? ""`), /上下文 .+\/.+/);
  });

  it("remembers 'always allow' for a tool and stops asking", async () => {
    await app.setApproval("ask");
    await app.say("把 a.txt 改成 two", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan)")`);
    await app.ev(
      `[...document.querySelectorAll(".gate:not(.plan) .btn")].find((b) => b.textContent.startsWith("总是允许")).click()`,
    );
    await app.settle();
    assert.equal(file(), "two\n");
    // The next write by the same tool no longer asks.
    await app.say("把 a.txt 改成 three");
    assert.equal(file(), "three\n");
    await app.setApproval("auto");
  });

  it("raised no errors in the page", () => {
    assert.deepEqual(app.errors, []);
  });
});
