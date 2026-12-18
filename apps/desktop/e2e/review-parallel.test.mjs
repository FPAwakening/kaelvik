import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

function script(body) {
  const last = lastOf(body);
  if (last.role === "tool") {
    const tag = /^\[a\.txt#([0-9a-f]+)\]\n/.exec(last.text)?.[1];
    if (tag !== undefined) {
      return {
        calls: [{ name: "file_write", arguments: { path: "a.txt", content: "two\n", tag } }],
      };
    }
    if (last.text.includes("read it first")) {
      return { calls: [{ name: "file_read", arguments: { path: "a.txt" } }] };
    }
    return { text: `结果：${last.text.slice(0, 120)}` };
  }
  if (last.text.includes("改成 two")) {
    return { calls: [{ name: "file_write", arguments: { path: "a.txt", content: "two\n" } }] };
  }
  if (last.text.includes("示例代码")) {
    return {
      text: "看 `a.txt`：\n\n```ts\nconst answer: number = 42;\nexport function twice(n: number) {\n  return n * 2;\n}\n```\n",
    };
  }
  return { text: "好的。" };
}

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", ...args], {
    cwd,
    stdio: "pipe",
  });

const button = (scope, text) =>
  `[...document.querySelectorAll(${JSON.stringify(scope)})].find((b) => b.textContent.trim().startsWith(${JSON.stringify(text)}))`;

describe("review and parallel work", () => {
  let box;
  let model;
  let app;
  const file = () => readFileSync(join(box.workspace, "a.txt"), "utf8");
  before(async () => {
    box = sandbox({ "a.txt": "one\n" });
    git(box.workspace, "init", "-q");
    git(box.workspace, "config", "core.autocrlf", "false");
    git(box.workspace, "add", "-A");
    git(box.workspace, "commit", "-qm", "start");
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

  it("works in a separate worktree and applies the change only when asked", async () => {
    const original = await app.ev(`window.kaelvik.previewFile("a.txt")`);
    assert.equal(typeof original.ticket, "string");
    await app.ev(`document.querySelector('[aria-label="在独立工作区新建会话"]').click()`);
    await app.until(`!!document.querySelector(".wt-bar")`);
    const stale = await app.ev(
      `window.kaelvik.writeFile("a.txt", "wrong tree", ${JSON.stringify(original.ticket)})`,
    );
    assert.equal(stale.ok, false);
    await app.say("把 a.txt 改成 two", { approve: true });
    assert.equal((await app.ev(`window.kaelvik.previewFile("a.txt")`)).text, "two\n");
    // The project itself is untouched until the change is applied.
    assert.equal(file(), "one\n");
    await app.ev(`${button(".wt-bar .btn", "查看全部改动")}.click()`);
    await app.until(`!!document.querySelector(".wt-diff")`);
    assert.match(await app.ev(`document.querySelector(".wt-diff").innerText`), /two/);
    await app.shot("v03-worktree-diff");
    await app.ev(`${button(".wt-bar .btn", "应用到项目")}.click()`);
    await app.until(`!document.querySelector(".wt-diff")`);
    assert.equal(file(), "two\n");
    await app.shot("v03-worktree-applied");
  });

  it("highlights code in replies and offers to copy it", async () => {
    await app.say("给我一段示例代码");
    await app.until(`!!document.querySelector(".thread .code-block")`);
    assert.ok(
      await app.ev(`document.querySelectorAll(".thread .code-block .hljs-keyword").length > 0`),
    );
    assert.ok(await app.ev(`!!${button(".thread .code-block button", "复制")}`));
    await app.shot("v03-code-highlight");
  });

  it("offers rename, pin, archive and export for a conversation", async () => {
    // Without a keyring nothing is stored here, so a conversation waiting on a card stands in.
    await app.say("把 a.txt 改成 two", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan)")`);
    await app.until(`!!document.querySelector(".item.session .icon-btn.more")`);
    await app.ev(`document.querySelector(".item.session .icon-btn.more").click()`);
    await app.until(`!!document.querySelector(".row-menu")`);
    const items = await app.ev(
      `[...document.querySelectorAll(".row-menu [role=menuitem]")].map((b) => b.textContent)`,
    );
    for (const label of ["重命名", "置顶", "归档", "导出为 Markdown"]) {
      assert.ok(
        items.some((text) => text.startsWith(label)),
        label,
      );
    }
    await app.shot("v03-session-menu");
    await app.ev(`document.querySelector(".row-menu [role=menuitem]").click()`);
    await app.answer(false);
    await app.settle();
  });

  it("adds an MCP server from a template and asks for its placeholders first", async () => {
    await app.open("设置");
    await app.until(`!!document.querySelector(".pick.mcp-template")`);
    await app.pick(`document.querySelector(".pick.mcp-template > button")`, "SQLite 数据库");
    await app.until(`!!document.querySelector(".mcp-note")`);
    await app.ev(`document.querySelector('[data-group="mcp"]').scrollIntoView()`);
    await app.shot("v03-mcp-template");
    assert.ok(
      await app.ev(
        `[...document.querySelectorAll('[data-group="mcp"] input')].some((input) => input.value.includes("mcp-server-sqlite"))`,
      ),
    );
  });
});
