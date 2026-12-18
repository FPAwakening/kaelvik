import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

const fixture = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "mcp-server.cjs",
).replaceAll("\\", "/");

function script(body) {
  // A subagent is a conversation of its own: it is told what it is, and answers once.
  if (body.messages[0].content.includes("You are a subagent")) return { text: "It is in a.txt:1." };
  const last = lastOf(body);
  if (last.role === "tool") return { text: `结果：${last.text.slice(0, 80)}` };
  if (last.text.includes("工单")) {
    return { calls: [{ name: "mcp__tickets__lookup", arguments: { number: "4821" } }] };
  }
  if (last.text.includes("调查")) {
    return { calls: [{ name: "explore", arguments: { task: "Find where one is written." } }] };
  }
  return { text: "好的。" };
}

const lastCard = `[...document.querySelectorAll('.settings .set-group[data-group="mcp"] .card.model')].at(-1)`;
const save = async (app) => {
  await app.ev(`document.querySelector(".settings .actions.save .btn.primary").click()`);
  await app.until(`!!document.querySelector(".settings .actions.save .sub")`, 40000);
  await app.sleep(300);
  return app.ev(`document.querySelector(".settings .actions.save .sub").textContent`);
};

describe("settings, external tools and subagents", () => {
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

  it("saves the personal network allowlist into every core, line by line", async () => {
    await app.open("设置");
    const group = `document.querySelector('.settings .set-group[data-group="network"]')`;
    await app.until(`!!${group}`);
    const area = `${group}.querySelector("textarea")`;

    // A bad line refuses the whole list and names the line.
    await app.setValue(area, "not a host", "HTMLTextAreaElement");
    await app.ev(`${area}.focus()`);
    await app.ev(`${area}.blur()`);
    await app.until(`!!${group}.querySelector(".sub.warn")`);
    assert.match(await app.ev(`${group}.querySelector(".sub.warn").textContent`), /not a host/);

    // A valid list saves: the textarea keeps it, and the core's audit shows the
    // personal layer replaced — proof the runtime push reached the security core.
    await app.setValue(area, "intranet.corp.example\n*.svc.corp.example", "HTMLTextAreaElement");
    await app.ev(`${area}.focus()`);
    await app.ev(`${area}.blur()`);
    await app.until(`!${group}.querySelector(".sub.warn")`);
    let audit = "";
    for (
      let tries = 0;
      tries < 40 && !audit.includes("added to the personal allowlist");
      tries += 1
    ) {
      await app.sleep(250);
      audit = existsSync(join(box.data, "audit.jsonl"))
        ? readFileSync(join(box.data, "audit.jsonl"), "utf8")
        : "";
    }
    assert.ok(audit.includes("intranet.corp.example"), audit.slice(-400));

    // Leaving and reopening the page shows what was stored, one pattern per line.
    await app.open("会话");
    await app.open("设置");
    await app.until(`!!${group}.querySelector("textarea")`);
    assert.equal(await app.ev(`${area}.value`), "intranet.corp.example\n*.svc.corp.example");

    // Clearing the list records the removal too.
    await app.setValue(area, "", "HTMLTextAreaElement");
    await app.ev(`${area}.focus()`);
    await app.ev(`${area}.blur()`);
    await app.until(`!${group}.querySelector(".sub.warn")`);
    audit = "";
    for (
      let tries = 0;
      tries < 40 && !audit.includes("removed from the personal allowlist");
      tries += 1
    ) {
      await app.sleep(250);
      audit = existsSync(join(box.data, "audit.jsonl"))
        ? readFileSync(join(box.data, "audit.jsonl"), "utf8")
        : "";
    }
    assert.ok(audit.includes("removed from the personal allowlist"), audit.slice(-400));
  });

  it("lists the configured model without ever putting its key in the page", async () => {
    await app.open("设置");
    await app.until(`!!document.querySelector(".settings .card.model")`);
    assert.equal(
      await app.ev(`document.querySelector(".settings .card.model input").value`),
      "scripted",
    );
    assert.equal(await app.ev(`document.body.innerHTML.includes("e2e-key-not-a-secret")`), false);
  });

  it("fetches the service's model list into the name field, and shows sizes as 128K", async () => {
    await app.open("设置");
    await app.until(`!!document.querySelector(".settings .card.model")`);
    const card = `[...document.querySelectorAll(".settings .card.model")].filter((c) =>
      c.innerText.includes("模型名"),
    )[0]`;
    await app.ev(
      `[...${card}.querySelectorAll(".btn")].find((b) => b.textContent === "拉取模型列表").click()`,
    );
    await app.until(
      `!!${card}.querySelector('.pick > button[aria-label="从列表选取模型"]')`,
      15000,
    );
    await app.ev(`${card}.querySelector('.pick > button[aria-label="从列表选取模型"]').click()`);
    await app.until(`!!document.querySelector(".pick-menu")`);
    assert.deepEqual(
      await app.ev(`[...document.querySelectorAll(".pick-menu button")].map((b) => b.textContent)`),
      ["fake-alpha", "fake-beta", "scripted"],
    );
    // Picking one fills the model-name field.
    await app.ev(
      `[...document.querySelectorAll(".pick-menu button")].find((b) => b.textContent === "fake-beta").click()`,
    );
    await app.sleep(200);
    assert.equal(
      await app.ev(
        `[...${card}.querySelectorAll("input")].find((i) => i.placeholder.includes("glm")).value`,
      ),
      "fake-beta",
    );
    await app.setValue(
      `[...${card}.querySelectorAll("input")].find((i) => i.placeholder.includes("glm"))`,
      "scripted",
    );
    assert.equal(
      await app.ev(
        `[...${card}.querySelectorAll(".pick > button")].some((b) => b.textContent.includes("128K"))`,
      ),
      true,
    );
  });

  it("clears a stale catalog error as soon as the connection settings are edited", async () => {
    await app.open("设置");
    await app.until(`!!document.querySelector(".settings .card.model")`);
    const card = `[...document.querySelectorAll(".settings .card.model")].filter((c) =>
      c.innerText.includes("模型名"),
    )[0]`;
    const url = `${card}.querySelector('input[placeholder*="版本号"]')`;
    const original = await app.ev(`${url}.value`);
    // Emptying the address makes the pull refuse before it even tries.
    await app.setValue(url, "");
    await app.ev(
      `[...${card}.querySelectorAll(".btn")].find((b) => b.textContent === "拉取模型列表").click()`,
    );
    await app.until(`[...${card}.querySelectorAll(".sub.warn")].length > 0`, 15000);
    assert.equal(await app.ev(`[...${card}.querySelectorAll(".sub.warn")].length`), 1);
    // Editing the address again invalidates the verdict: the error must not linger.
    await app.setValue(url, "http://127.0.0.1:1/nope");
    await app.until(`[...${card}.querySelectorAll(".sub.warn")].length === 0`);
    assert.equal(await app.ev(`[...${card}.querySelectorAll(".sub.warn")].length`), 0);
    // The draft belongs to the shared settings page: put the working address back
    // so a later save does not persist the broken one into the model the suite uses.
    await app.setValue(url, original);
  });

  it("creates, edits and deletes a skill and a command without touching files by hand", async () => {
    await app.open("设置");
    await app.until(`!!document.querySelector(".ext-group")`);
    const group = (index) => `document.querySelectorAll(".ext-group")[${index}]`;

    // A new skill saved to the project lands as .kaelvik/skills/<name>/SKILL.md.
    await app.ev(
      `[...${group(0)}.querySelectorAll(":scope > .btn")].find((b) => b.textContent === "新建技能").click()`,
    );
    await app.until(`!!${group(0)}.querySelector(".card.model")`);
    const card = `${group(0)}.querySelector(".card.model")`;
    await app.setValue(`${card}.querySelectorAll("input")[0]`, "review-code");
    await app.setValue(`${card}.querySelectorAll("input")[1]`, "审查代码改动");
    await app.setValue(
      `${card}.querySelector("textarea")`,
      "逐个文件检查改动，指出问题。",
      "HTMLTextAreaElement",
    );
    await app.ev(
      `[...${card}.querySelectorAll(".btn")].find((b) => b.textContent === "保存").click()`,
    );
    await app.until(
      `[...${group(0)}.querySelectorAll(".ext-row code")].some((c) => c.textContent === "review-code")`,
    );
    assert.match(
      readFileSync(join(box.workspace, ".kaelvik/skills/review-code/SKILL.md"), "utf8"),
      /description: 审查代码改动[\s\S]*逐个文件检查改动/,
    );

    // A new command saved to the project lands as .kaelvik/commands/<name>.md.
    await app.ev(
      `[...${group(1)}.querySelectorAll(":scope > .btn")].find((b) => b.textContent === "新建快捷指令").click()`,
    );
    await app.until(`!!${group(1)}.querySelector(".card.model")`);
    const cmd = `${group(1)}.querySelector(".card.model")`;
    await app.setValue(`${cmd}.querySelectorAll("input")[0]`, "ship");
    await app.setValue(`${cmd}.querySelectorAll("input")[1]`, "提交当前改动");
    await app.setValue(
      `${cmd}.querySelector("textarea")`,
      "整理 $ARGUMENTS 的改动并提交。",
      "HTMLTextAreaElement",
    );
    await app.ev(
      `[...${cmd}.querySelectorAll(".btn")].find((b) => b.textContent === "保存").click()`,
    );
    await app.until(
      `[...${group(1)}.querySelectorAll(".ext-row code")].some((c) => c.textContent === "/ship")`,
    );
    assert.match(
      readFileSync(join(box.workspace, ".kaelvik/commands/ship.md"), "utf8"),
      /\$ARGUMENTS/,
    );

    // Deleting removes both the row and the file.
    await app.ev(
      `[...${group(0)}.querySelectorAll(".ext-row")].find((r) => r.innerText.includes("review-code")).querySelectorAll(".btn")[1].click()`,
    );
    await app.until(
      `![...${group(0)}.querySelectorAll(".ext-row code")].some((c) => c.textContent === "review-code")`,
    );
    assert.equal(existsSync(join(box.workspace, ".kaelvik/skills/review-code/SKILL.md")), false);
  });

  it("refuses to save a model with no key and says which one", async () => {
    await app.ev(
      `[...document.querySelectorAll(".settings .set-group > .btn")].find((b) => b.textContent === "添加模型").click()`,
    );
    await app.sleep(200);
    const inputs = `[...document.querySelectorAll(".settings .card.model")].filter((c) => c.innerText.includes("模型名")).at(-1).querySelectorAll("input")`;
    await app.setValue(`${inputs}[0]`, "第二个");
    await app.setValue(`${inputs}[1]`, "m2");
    await app.setValue(`${inputs}[2]`, "https://example.invalid/v1");
    assert.match(await save(app), /「第二个」还没有填写 API Key/);
    await app.ev(
      `[...[...document.querySelectorAll(".settings .card.model")].filter((c) => c.innerText.includes("模型名")).at(-1).querySelectorAll(".btn")].find((b) => b.textContent === "删除").click()`,
    );
  });

  it("saves a model with the OpenAI Responses protocol and shows that choice after reload", async () => {
    await app.open("设置");
    await app.ev(
      `[...document.querySelectorAll(".settings .set-group > .btn")].find((b) => b.textContent === "添加模型").click()`,
    );
    await app.sleep(200);
    const card = `[...document.querySelectorAll(".settings .card.model")].filter((c) => c.innerText.includes("模型名")).at(-1)`;
    await app.setValue(`${card}.querySelector('input[placeholder*="智谱"]')`, "responses 测试");
    await app.setValue(`${card}.querySelector('input[placeholder*="接口要求"]')`, "gpt-test");
    await app.setValue(
      `${card}.querySelector('input[placeholder*="版本号"]')`,
      "http://127.0.0.1:1/v1",
    );
    await app.setValue(`${card}.querySelector('input[type=password]')`, "responses-key");
    await app.ev(`${card}.querySelector('button[aria-label="接口协议"]').click()`);
    await app.until(`!!document.querySelector(".pick-menu")`);
    await app.ev(
      `[...document.querySelectorAll(".pick-menu button")].find((b) => b.textContent.includes("OpenAI Responses")).click()`,
    );
    assert.equal(await save(app), "已保存。");
    const saved = `[...document.querySelectorAll(".settings .card.model")].filter((c) => c.querySelector('input[placeholder*="智谱"]')?.value === "responses 测试")[0]`;
    await app.until(`!!${saved}`);
    assert.equal(
      await app.ev(
        `${saved}.querySelector('button[aria-label="接口协议"]').textContent.includes("OpenAI Responses")`,
      ),
      true,
    );
    await app.ev(
      `[...${saved}.querySelectorAll(".btn")].find((b) => b.textContent === "删除").click()`,
    );
    assert.equal(await save(app), "已保存。");
  });

  it("keeps navigation, category headings and save controls in reach at every width", async () => {
    const page = `document.querySelector(".settings-scroll")`;
    const bar = `document.querySelector(".settings .save .btn.primary")`;
    const selected = `document.querySelector('.settings-nav button[aria-pressed="true"]')`;
    const layout = `(() => {
      const nav = document.querySelector(".settings-nav").getBoundingClientRect();
      const content = document.querySelector(".settings").getBoundingClientRect();
      const title = document.querySelector(".settings > h2").getBoundingClientRect();
      return {
        aligned: nav.bottom <= title.top || nav.right <= content.left,
        fits: ${page}.scrollWidth <= ${page}.clientWidth && document.documentElement.scrollWidth <= innerWidth,
        left: title.left,
        width: content.width,
      };
    })()`;
    for (const [width, height] of [
      [640, 480],
      [760, 480],
      [761, 480],
      [1366, 850],
    ]) {
      await app.resize(width, height);
      await app.until(
        `innerWidth === ${width} && document.querySelector(".app").classList.contains("thin") === ${width <= 1024}`,
      );
      await app.ev(`${page}.scrollTo(0, 0)`);
      const baseline = await app.ev(layout);
      assert.ok(baseline.aligned && baseline.fits, `settings overview at ${width}`);
      assert.equal(await app.hitAt(bar), "self");
      await app.shot(`settings-${width}`);
      const groups = await app.ev(`document.querySelectorAll(".settings-nav button").length`);
      for (let index = 0; index < groups; index++) {
        const button = `document.querySelectorAll(".settings-nav button")[${index}]`;
        assert.equal(await app.hitAt(button), "self");
        await app.click(button);
        await app.until(`${selected} === ${button}`);
        assert.deepEqual(await app.ev(layout), baseline, `category ${index} at ${width}`);
        assert.equal(await app.hitAt(`document.querySelector(".settings > h2")`), "self");
        if (await app.ev(`!document.querySelector('[data-group="crash"]').hidden`)) {
          await app.ev(`${page}.scrollTo(0, ${page}.scrollHeight)`);
          assert.equal(await app.hitAt(bar), "self");
          await app.ev(`${page}.scrollTo(0, 0)`);
        }
      }
      await app.click(selected);
      await app.until(`${selected} === null`);
    }
    await app.resize(1280, 800);
  });

  it("selects a search result with Enter and restores all navigation buttons", async () => {
    const filter = `document.querySelector(".settings-filter")`;
    const buttons = `document.querySelectorAll(".settings-nav button")`;
    const count = await app.ev(`${buttons}.length`);
    await app.click(filter);
    await app.type("快捷键");
    await app.until(`${buttons}.length === 1`);
    assert.equal(
      await app.hitAt(`document.querySelector(".settings .save .btn.primary")`),
      "collapsed",
    );
    await app.key("Enter");
    await app.until(`${filter}.value === "" && ${buttons}.length === ${count}`);
    const active = `document.querySelector('.settings-nav button[aria-pressed="true"]')`;
    assert.equal(await app.ev(`${active}.textContent`), "快捷键");
    await app.click(active);
    await app.until(`${active} === null`);
  });

  it("keeps a model's advanced section open when its last option is cleared", async () => {
    await app.open("设置");
    const card = `[...document.querySelectorAll(".settings .card.model")][0]`;
    await app.ev(`${card}.querySelector(".model-advanced summary").click()`);
    await app.until(`${card}.querySelector(".model-advanced").open === true`);
    const vision = `${card}.querySelector('.model-advanced input[type=checkbox]')`;
    await app.ev(`${vision}.click()`);
    assert.equal(await app.ev(`${vision}.checked`), true);
    await app.ev(`${vision}.click()`);
    assert.equal(await app.ev(`${vision}.checked`), false);
    assert.equal(
      await app.ev(`${card}.querySelector(".model-advanced").open`),
      true,
      "clearing the last advanced value must not fold the section",
    );
    await app.ev(`${card}.querySelector(".model-advanced summary").click()`);
  });

  it("adds an external tool server and reports it running", async () => {
    await app.ev(
      `[...document.querySelectorAll(".settings .set-group > .btn")].find((b) => b.textContent === "添加外部工具服务").click()`,
    );
    await app.sleep(200);
    const inputs = `${lastCard}.querySelectorAll("input:not([type=checkbox])")`;
    await app.setValue(`${inputs}[0]`, "tickets");
    await app.setValue(`${inputs}[1]`, `node ${fixture}`);
    assert.equal(await save(app), "已保存。");
    await app.until(
      `${lastCard}.querySelector(".actions .sub")?.textContent === "已连接 · 1 个工具"`,
    );
  });

  it("asks before every call to an external tool, even when commands run without asking", async () => {
    await app.open("会话");
    await app.ev(
      `[...document.querySelectorAll('.seg.approval button')].find((b) => b.textContent === "自动执行").click()`,
    );
    await app.say("查一下工单", { wait: false });
    await app.until(`!!document.querySelector(".gate:not(.plan) dl")`);
    assert.match(
      await app.card(),
      /调用外部工具（MCP）[\s\S]*tickets · lookup \{"number":"4821"\}[\s\S]*沙箱内/,
    );
    assert.equal(
      await app.ev(
        `[...document.querySelectorAll(".gate:not(.plan) .btn")].some((b) => b.textContent.includes("本会话内允许") || b.textContent.includes("总是允许"))`,
      ),
      false,
    );
    await app.answer(true);
    await app.settle();
    assert.match(await app.reply(), /WAITING-ON-VENDOR/);
    assert.ok(
      model.requests.at(-1).tools.some((tool) => tool.function.name === "mcp__tickets__lookup"),
    );
  });

  it("does not offer external tools while planning", async () => {
    await app.ev(
      `[...document.querySelectorAll(".seg.mode button")].find((b) => b.textContent === "计划").click()`,
    );
    await app.sleep(500);
    await app.say("你好");
    const offered = model.requests.at(-1).tools.map((tool) => tool.function.name);
    assert.equal(
      offered.some((name) => name.startsWith("mcp__")),
      false,
    );
    assert.ok(!offered.includes("explore"), "explore starts deferred even in planning mode");
    assert.ok(offered.includes("tool_search"));
    await app.ev(
      `[...document.querySelectorAll(".seg.mode button")].find((b) => b.textContent === "执行").click()`,
    );
    await app.sleep(300);
  });

  it("hands an investigation to a subagent that is given only tools that look", async () => {
    await app.say("调查一下");
    const subagent = model.requests.find((request) =>
      request.messages[0].content.includes("You are a subagent"),
    );
    assert.deepEqual(subagent.tools.map((tool) => tool.function.name).sort(), [
      "codebase_search",
      "file_find",
      "file_list",
      "file_read",
      "file_search",
      "repo_outline",
      "symbol_search",
    ]);
    assert.deepEqual(subagent.messages.slice(1), [
      { role: "user", content: "Find where one is written." },
    ]);
    assert.match(await app.reply(), /It is in a\.txt:1\./);
    await app.ev(`[...document.querySelectorAll(".work")].at(-1).setAttribute("open", "")`);
    assert.match(
      await app.ev(`[...document.querySelectorAll(".thread .tool")].at(-1).innerText`),
      /子代理调查[\s\S]*scripted · 0 步/,
    );
  });

  it("does not send a picture to a model not marked as able to see", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    await app.ev(`(() => {
      const bytes = Uint8Array.from(atob("${png}"), (c) => c.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], "dot.png", { type: "image/png" }));
      document.querySelector(".composer textarea").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await app.until(`!!document.querySelector(".attach-row img")`);
    const before = model.requests.length;
    await app.say("图里是什么");
    assert.match(await app.notice(), /没有标记为支持图片/);
    assert.equal(model.requests.length, before);
  });

  it("shows each language server's state and switches one off for every open conversation", async () => {
    await app.open("设置");
    const rows = `document.querySelectorAll('[data-group="language-servers"] [data-language]')`;
    await app.until(`${rows}.length === 5`, 15000);
    assert.deepEqual(await app.ev(`[...${rows}].map((row) => row.dataset.language)`), [
      "typescript",
      "python",
      "rust",
      "go",
      "java",
    ]);
    const state = (language) =>
      app.ev(
        `document.querySelector('[data-group="language-servers"] [data-language="${language}"] [data-state]').dataset.state`,
      );
    assert.ok(["available", "missing"].includes(await state("java")), await state("java"));
    await app.ev(
      `document.querySelector('[data-group="language-servers"] [data-language="java"] label.check input').click()`,
    );
    await app.ev(
      `[...document.querySelectorAll('[data-group="language-servers"] .btn.primary')][0].click()`,
    );
    await app.until(
      `document.querySelector('[data-group="language-servers"] .actions .sub')?.textContent.includes("已保存")`,
    );
    await app.until(
      `document.querySelector('[data-group="language-servers"] [data-language="java"] [data-state]')?.dataset.state === "disabled"`,
    );
    const saved = JSON.parse(readFileSync(join(box.data, "language-servers.json"), "utf8"));
    assert.deepEqual(saved.servers, [{ language: "java", command: "", enabled: false }]);
  });

  it("isolates a single settings category on rail click, quick-fills provider presets, trims endpoint suffixes and folds stored models", async () => {
    await app.open("设置");
    await app.ev(
      `[...document.querySelectorAll(".settings-nav button")].find((b) => b.textContent === "联网搜索").click()`,
    );
    await app.until(
      `getComputedStyle(document.querySelector('.set-group[data-group="model"]')).display === "none" && getComputedStyle(document.querySelector('.set-group[data-group="search"]')).display !== "none"`,
    );
    // Only the chosen subject is on screen, not merely marked hidden.
    assert.deepEqual(
      await app.ev(
        `[...document.querySelectorAll(".set-group")].filter((g) => getComputedStyle(g).display !== "none").map((g) => g.dataset.group)`,
      ),
      ["search"],
    );
    // A filtered-out group has no box at all, so real input cannot reach it either.
    assert.equal(
      await app.hitAt(`document.querySelector('.set-group[data-group="model"]')`),
      "collapsed",
    );
    // The page's save bar covers this group, so it stays; a group that saves itself drops it.
    const bar = `getComputedStyle(document.querySelector(".settings .actions.save")).display`;
    assert.notEqual(await app.ev(bar), "none");
    await app.ev(
      `[...document.querySelectorAll(".settings-nav button")].find((b) => b.textContent === "快捷键").click()`,
    );
    await app.until(`${bar} === "none"`);
    await app.ev(
      `[...document.querySelectorAll(".settings-nav button")].find((b) => b.textContent === "联网搜索").click()`,
    );
    await app.until(`${bar} !== "none"`);
    await app.ev(
      `[...document.querySelectorAll(".settings-nav button")].find((b) => b.textContent === "联网搜索").click()`,
    );
    await app.until(
      `getComputedStyle(document.querySelector('.set-group[data-group="model"]')).display !== "none"`,
    );

    // Stored model cards fold and unfold cleanly.
    await app.ev(`document.querySelector(".model-fold-btn").click()`);
    await app.until(`!!document.querySelector(".card.model.collapsed")`);
    await app.ev(`document.querySelector(".model-fold-btn").click()`);
    await app.until(`!document.querySelector(".card.model.collapsed")`);

    // Adding a model offers presets and trims endpoint suffixes on demand.
    await app.ev(
      `[...document.querySelectorAll(".settings .set-group > .btn")].find((b) => b.textContent === "添加模型").click()`,
    );
    await app.until(`!!document.querySelector(".preset-strip")`);
    await app.ev(
      `[...document.querySelectorAll(".preset-pill")].find((b) => b.textContent === "DeepSeek").click()`,
    );
    const fresh = `[...document.querySelectorAll('.set-group[data-group="model"] .card.model')].find((c) => c.querySelector('.preset-strip'))`;
    assert.equal(
      await app.ev(`${fresh}.querySelector('input[placeholder*="接口要求"]').value`),
      "deepseek-chat",
    );
    await app.setValue(
      `${fresh}.querySelector('input[placeholder*="版本号"]')`,
      "https://api.deepseek.com/v1/chat/completions",
    );
    await app.until(`!!${fresh}.querySelector(".url-hint")`);
    await app.ev(`${fresh}.querySelector(".url-hint .link-btn").click()`);
    assert.equal(
      await app.ev(`${fresh}.querySelector('input[placeholder*="版本号"]').value`),
      "https://api.deepseek.com/v1",
    );
    await app.ev(
      `[...${fresh}.querySelectorAll(".btn")].find((b) => b.textContent === "删除").click()`,
    );
  });

  it("raised no errors in the page", () => {
    assert.deepEqual(app.errors, []);
  });
});
