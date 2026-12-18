import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

function script(body) {
  const last = lastOf(body);
  if (last.role === "tool") {
    // A blind write is told to read first; the read's tag then goes with the write.
    const tag = /^\[a\.txt#([0-9a-f]+)\]\n/.exec(last.text)?.[1];
    if (tag !== undefined) {
      return {
        calls: [{ name: "file_write", arguments: { path: "a.txt", content: "two\n", tag } }],
      };
    }
    if (last.text.includes("read it first")) {
      return { calls: [{ name: "file_read", arguments: { path: "a.txt" } }] };
    }
    return { text: `结果：${last.text.slice(0, 160)}` };
  }
  if (last.text.includes("改成 two")) {
    return { calls: [{ name: "file_write", arguments: { path: "a.txt", content: "two\n" } }] };
  }
  if (last.text.includes("清理")) {
    return { calls: [{ name: "shell_run", arguments: { command: "rm -rf build" } }] };
  }
  return { text: "好的。" };
}

const button = (scope, text) =>
  `[...document.querySelectorAll(${JSON.stringify(scope)})].find((b) => b.textContent.startsWith(${JSON.stringify(text)}))`;

describe("permissions, confirmations and everyday controls", () => {
  let box;
  let model;
  let app;
  const file = () => readFileSync(join(box.workspace, "a.txt"), "utf8");
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    model = await startModel(script);
    app = await launch(box, model);
    await app.setApproval("ask");
    await app.resize(1280, 800);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("refuses with a reason, and the agent is told the reason", async () => {
    await app.say("把 a.txt 改成 two", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan)")`);
    // The card takes focus so Enter and Esc answer it.
    assert.equal(await app.ev(`document.activeElement?.classList.contains("gate")`), true);
    await app.ev(`${button(".gate .btn", "拒绝并说明")}.click()`);
    await app.until(`!!document.querySelector(".gate-edit input")`);
    await app.setValue(`document.querySelector(".gate-edit input")`, "先别改，等我确认");
    await app.shot("v02-approval-reason");
    await app.ev(`document.querySelector(".gate .btn.danger").click()`);
    await app.settle();
    assert.equal(file(), "one\n");
    assert.match(
      await app.ev(
        `[...document.querySelectorAll(".thread .notice.quiet")].map((n) => n.textContent).join("\\n")`,
      ),
      /你已拒绝执行。 理由：先别改，等我确认/,
    );
    assert.match(await app.reply(), /先别改，等我确认/);
    assert.match(
      await app.ev(
        `[...document.querySelectorAll(".work")].at(-1)?.querySelector("summary")?.textContent`,
      ),
      /已拒绝：先别改，等我确认/,
    );
  });

  it("refuses with Esc while the card has focus", async () => {
    await app.say("把 a.txt 改成 two", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan)")`);
    await app.ev(
      `document.querySelector(".gate").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
    );
    await app.settle();
    assert.equal(file(), "one\n");
    assert.equal(await app.ev(`!!document.querySelector(".gate:not(.plan)")`), false);
  });

  it("names steps in Chinese and keeps the tool's own name at hand", async () => {
    await app.ev(`[...document.querySelectorAll(".work")].at(-1)?.setAttribute("open", "")`);
    assert.equal(
      await app.ev(
        `[...document.querySelectorAll(".thread .tool b")].some((b) => b.textContent === "写入文件" && b.title === "file_write")`,
      ),
      true,
    );
  });

  it("answers built-in slash commands without asking the model", async () => {
    const asked = model.requests.length;
    await app.setValue(`document.querySelector(".composer textarea")`, "/", "HTMLTextAreaElement");
    await app.until(`!!document.querySelector(".suggest")`);
    assert.match(
      await app.ev(`document.querySelector(".suggest").innerText`),
      /\/compact[\s\S]*内置/,
    );
    await app.shot("v02-slash-commands");
    await app.say("/help", { wait: false });
    await app.until(
      `[...document.querySelectorAll(".thread .notice.quiet")].some((n) => n.textContent.includes("可用的 / 命令"))`,
    );
    await app.say("/cost", { wait: false });
    await app.until(
      `[...document.querySelectorAll(".thread .notice.quiet")].some((n) => /本会话 \\d+ 轮/.test(n.textContent))`,
    );
    await app.say("/plan", { wait: false });
    await app.until(
      `[...document.querySelectorAll(".seg.mode button")].find((b) => b.textContent === "计划")?.getAttribute("aria-pressed") === "true" || [...document.querySelectorAll(".thread .notice.quiet")].some((n) => n.textContent.includes("计划模式"))`,
    );
    await app.say("/plan", { wait: false });
    await app.until(
      `[...document.querySelectorAll(".thread .notice.quiet")].some((n) => n.textContent.includes("已回到执行模式"))`,
    );
    assert.equal(model.requests.length, asked);
  });

  it("opens the command palette with Ctrl+K and jumps to a settings group", async () => {
    await app.ev(
      `window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`,
    );
    await app.until(`!!document.querySelector(".palette input")`);
    await app.setValue(`document.querySelector(".palette input")`, "权限");
    await app.until(`document.querySelectorAll(".palette-list button").length > 0`);
    await app.shot("v02-command-palette");
    await app.ev(
      `document.querySelector(".palette input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`,
    );
    await app.until(
      `!document.querySelector(".palette") && !!document.querySelector(".settings .perm")`,
    );
  });

  it("adds a deny rule, shows it in the simulator, and the agent is held to it", async () => {
    await app.until(`!!document.querySelector(".perm-add .pick")`);
    await app.pick(`document.querySelector('.perm-add .pick > button[aria-label="效果"]')`, "拒绝");
    await app.pick(
      `document.querySelector('.perm-add .pick > button[aria-label="对象"]')`,
      "命令前缀",
    );
    await app.setValue(`document.querySelector('.perm-add input[aria-label="匹配"]')`, "rm -rf");
    await app.ev(`${button(".perm-add .btn", "添加规则")}.click()`);
    await app.until(
      `[...document.querySelectorAll(".perm-col.deny .perm-rule")].some((r) => r.textContent.includes("rm -rf"))`,
    );
    await app.ev(`${button(".perm .actions .btn", "保存个人规则")}.click()`);
    await app.until(
      `[...document.querySelectorAll(".perm .actions .sub")].some((s) => s.textContent.includes("已保存"))`,
    );

    await app.pick(`document.querySelector('.pick > button[aria-label="模拟对象"]')`, "命令");
    await app.setValue(`document.querySelector('input[aria-label="模拟输入"]')`, "rm -rf build");
    await app.ev(`${button(".perm-add .btn", "检查")}.click()`);
    await app.until(`!!document.querySelector(".perm-verdict.deny")`);
    await app.shot("v02-permissions");

    await app.open("会话");
    await app.say("清理一下构建目录");
    assert.equal(await app.ev(`!!document.querySelector(".gate:not(.plan)")`), false);
    assert.match(await app.reply(), /rm -rf/);
  });

  it("deletes a conversation with a moment to take it back", async () => {
    // A conversation waiting on a confirmation is listed even where none are stored
    // (no credential store on this machine), so there is always one to delete.
    await app.say("把 a.txt 改成 two", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan)")`);
    const count = `document.querySelectorAll(".item.session").length`;
    await app.until(`${count} > 0`);
    const before = await app.ev(count);
    await app.ev(
      `document.querySelector('.item.session .icon-btn[aria-label^="删除会话"]').click()`,
    );
    await app.until(`!!document.querySelector(".toast")`);
    assert.equal(await app.ev(count), before - 1);
    await app.shot("v02-delete-undo");
    await app.ev(`${button(".toast .btn", "撤销")}.click()`);
    await app.until(`!document.querySelector(".toast") && ${count} === ${before}`);
    await app.answer(false);
    await app.settle();
    assert.equal(file(), "one\n");
  });

  it("walks through joining an organization from settings", async () => {
    await app.open("设置");
    await app.until(`!!document.querySelector('.set-group[data-group="org"]')`);
    assert.match(
      await app.ev(`document.querySelector('.set-group[data-group="org"]').innerText`),
      /控制面|组织/,
    );
    await app.ev(`document.querySelector('[data-category="org"]')?.scrollIntoView()`);
    await app.shot("v02-org-wizard");
  });

  it("raised no errors in the page", () => {
    assert.deepEqual(app.errors, []);
  });
});
