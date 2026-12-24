import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  buildMarket,
  generateSigningKey,
  writeSamplePackages,
} from "../../../packages/extensions/dist/index.js";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

/** Serves a directory over http, the way a market or an intranet mirror would. */
async function serve(root) {
  const server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url, "http://x").pathname));
    try {
      const body = await readFile(join(root, path));
      response.writeHead(200, { "content-length": body.length });
      response.end(body);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const auditOf = (box) =>
  readFileSync(join(box.data, "audit.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line))
    .filter((record) => record.tool === "extension");

describe("the extension market", () => {
  let box;
  let model;
  let app;
  let market;
  let root;
  const key = generateSigningKey();
  const stranger = generateSigningKey();

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "kaelvik-market-e2e-"));
    const packages = await writeSamplePackages(join(root, "src"));
    await buildMarket({
      packages: [packages.hero, packages.theme],
      out: join(root, "good"),
      name: "测试市场",
      key: { id: "e2e", privateKey: key.privateKey },
    });
    // The same packages signed by a key nobody configured.
    await buildMarket({
      packages: [packages.theme],
      out: join(root, "bad"),
      name: "来路不明",
      key: { id: "e2e", privateKey: stranger.privateKey },
    });
    market = await serve(root);
    box = sandbox({ "a.txt": "one\n" });
    mkdirSync(join(box.data, "extensions"), { recursive: true });
    writeFileSync(
      join(box.data, "extensions", "activity.json"),
      JSON.stringify([
        { at: 1, action: "futureAction", target: "fixture.history" },
        { at: 2, action: "runtimeUsed", target: "fixture.runtime" },
      ]),
    );
    model = await startModel(() => ({ text: "好的。" }));
    app = await launch(box, model, {
      KAELVIK_MARKET_SOURCES: JSON.stringify([
        {
          id: "test",
          name: "测试市场",
          url: `${market.url}/good/index.json`,
          keys: { e2e: key.publicKey },
        },
        {
          id: "other",
          name: "来路不明",
          url: `${market.url}/bad/index.json`,
          keys: { e2e: key.publicKey },
        },
      ]),
    });
  });

  after(async () => {
    await app?.close();
    await model?.close();
    market?.close();
    box?.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  const click = (scope, text) =>
    app.ev(
      `[...document.querySelectorAll(${JSON.stringify(scope)})].find((b) => b.textContent.trim() === ${JSON.stringify(text)}).click()`,
    );

  it("shows a plain home page while no hero card is installed", async () => {
    await app.open("工作台");
    assert.equal(await app.ev(`!!document.querySelector(".hero")`), false);
    assert.equal(await app.ev(`!!document.querySelector(".intro .cta")`), true);
    assert.match(await app.ev(`document.querySelector(".quick").innerText`), /扩展中心/);
  });

  it("keeps the activity panel usable with newer or unknown audit actions", async () => {
    await app.open("扩展中心");
    await app.until(`!!document.querySelector('[data-tab="logs"]')`);
    await app.click(`document.querySelector('[data-tab="logs"]')`);
    await app.until(`document.querySelector(".market-activity")?.textContent.includes("其他活动")`);
    assert.ok(
      (await app.ev(`document.querySelector(".market-activity").textContent`)).includes(
        "已使用扩展能力",
      ),
    );
    await app.click(`document.querySelector('[data-tab="browse"]')`);
  });

  it("lists, searches and shows the verified details of what the markets offer", async () => {
    await app.open("扩展中心");
    await app.until(`document.querySelectorAll(".ext-card").length === 3`);
    // The source signed by an unknown key is listed, but its package cannot be verified.
    await app.setValue(`document.querySelector(".market-search")`, "英雄", "HTMLInputElement");
    await app.until(`document.querySelectorAll(".ext-card").length === 1`);
    await app.setValue(`document.querySelector(".market-search")`, "", "HTMLInputElement");
    await click(".market-bar .opt", "主题风格");
    await app.until(`document.querySelectorAll(".ext-card").length === 2`);
    await click(".market-bar .opt", "全部");
    await app.ev(
      `document.querySelector('.ext-card[data-id="kaelvik.hero-card"] .ext-open').click()`,
    );
    await app.until(`!!document.querySelector(".market-facts")`);
    const facts = await app.ev(`document.querySelector(".market-detail").innerText`);
    assert.match(facts, /已验证/);
    assert.match(facts, /e2e/);
    assert.match(facts, /在工作台首页显示一张卡片/);
  });

  it("installs the hero card: the home page shows it, and the install is on the audit record", async () => {
    await click(".market-detail button", "安装");
    await app.until(
      `document.querySelector(".market-banner.ok")?.textContent.includes("已安装") === true`,
    );
    await app.open("工作台");
    await app.until(
      `!!document.querySelector('.hero[data-extension="kaelvik.hero-card"] .hero-figure img')`,
    );
    assert.match(await app.ev(`document.querySelector(".hero h2").textContent`), /今天做点什么/);
    // The card's words come per language: English shows the English strings.
    await app.ev(`document.querySelector('.bar .icon-btn').click()`);
    await app.until(`!!document.querySelector(".pop.on")`);
    await app.ev(
      `[...document.querySelectorAll(".pop.on .opt")].find((b) => b.textContent === "English").click()`,
    );
    await app.until(`document.querySelector(".hero h2")?.textContent === "What shall we do today"`);
    // The catalog's own wording follows too: the same package lists by its English name.
    await app.open("扩展中心");
    await app.until(
      `[...document.querySelectorAll('.ext-card[data-id="kaelvik.hero-card"] b')].some((b) => b.textContent === "Hero card")`,
    );
    const english = await app.ev(
      `document.querySelector('.ext-card[data-id="kaelvik.hero-card"] .ext-text').textContent`,
    );
    assert.match(english, /home page/);
    await app.open("工作台");
    // The panel stays open after a pick, and the locale names are endonyms —
    // the way back is chosen in the same panel.
    await app.ev(
      `[...document.querySelectorAll(".pop.on .opt")].find((b) => b.textContent === "简体中文").click()`,
    );
    await app.until(`document.querySelector(".hero h2")?.textContent === "今天做点什么"`);
    const records = auditOf(box);
    assert.deepEqual(
      records.map((record) => [record.target, record.decision]),
      [["kaelvik.hero-card@1.0.0", "installed"]],
    );
    // The panel does not close on a pick; leave it the way it was found.
    await click(".pop.on button", "关闭");
    await app.until(`!document.querySelector(".pop.on")`);
  });

  it("refuses a package whose signature it cannot verify, and records the refusal", async () => {
    await app.open("扩展中心");
    await app.until(`document.querySelectorAll(".ext-card").length === 3`);
    await app.ev(
      `[...document.querySelectorAll('.ext-card[data-id="kaelvik.theme-celadon"]')].find((card) => card.innerText.includes("来路不明")).querySelector(".btn.primary").click()`,
    );
    await app.until(`!!document.querySelector(".market-banner.deny")`);
    assert.match(
      await app.ev(`document.querySelector(".market-banner.deny").textContent`),
      /签名校验失败/,
    );
    assert.equal(auditOf(box).at(-1).decision, "rejected");
  });

  it("disables, enables and uninstalls it, and the home page follows", async () => {
    await click(".market-tabs button", "已安装 1");
    await click('.ext-row[data-id="kaelvik.hero-card"] button', "停用");
    await app.until(
      `[...document.querySelectorAll('.ext-row[data-id="kaelvik.hero-card"] button')].some((b) => b.textContent === "启用")`,
    );
    await app.open("工作台");
    assert.equal(await app.ev(`!!document.querySelector(".hero")`), false);
    await app.open("扩展中心");
    await click(".market-tabs button", "已安装 1");
    await click('.ext-row[data-id="kaelvik.hero-card"] button', "启用");
    await app.until(
      `[...document.querySelectorAll('.ext-row[data-id="kaelvik.hero-card"] button')].some((b) => b.textContent === "停用")`,
    );
    await app.open("工作台");
    await app.until(`!!document.querySelector(".hero")`);
    await app.open("扩展中心");
    await click(".market-tabs button", "已安装 1");
    await click('.ext-row[data-id="kaelvik.hero-card"] button', "卸载");
    await app.until(`document.querySelector(".market-tabs").innerText.includes("已安装 0")`);
    await app.open("工作台");
    assert.equal(await app.ev(`!!document.querySelector(".hero")`), false);
    assert.equal(await app.ev(`!!document.querySelector(".intro")`), true);
    assert.deepEqual(
      auditOf(box).map((record) => record.decision),
      ["installed", "rejected", "disabled", "enabled", "uninstalled"],
    );
    // Nothing of the package is left behind.
    assert.throws(() =>
      readFileSync(
        join(box.data, "extensions", "packages", "kaelvik.hero-card", "1.0.0", "manifest.json"),
      ),
    );
  });

  it("applies a theme's design tokens and takes them off again", async () => {
    await app.open("扩展中心");
    await app.until(`document.querySelectorAll(".ext-card").length === 3`);
    await app.ev(
      `[...document.querySelectorAll('.ext-card[data-id="kaelvik.theme-celadon"]')].find((card) => card.innerText.includes("测试市场")).querySelector(".btn.primary").click()`,
    );
    await app.until(
      `document.querySelector(".market-banner.ok")?.textContent.includes("已安装") === true`,
    );
    await app.ev(`document.querySelector('.bar .icon-btn[aria-label="外观设置"]').click()`);
    // The panel renders after the press, and the theme's own entry only once
    // the installed package is loaded — wait for the option itself.
    await app.until(
      `[...document.querySelectorAll(".pop .opt")].some((b) => b.textContent.trim() === "青瓷")`,
    );
    await click(".pop .opt", "青瓷");
    await app.until(`document.documentElement.dataset.theme === "kaelvik.theme-celadon"`);
    assert.equal(
      await app.ev(`document.documentElement.style.getPropertyValue("--bg")`),
      "#0a1412",
    );
    assert.equal(
      await app.ev(`document.documentElement.style.getPropertyValue("--accent")`),
      "#3fb8a0",
    );
    await click(".pop .opt", "默认");
    await app.until(`document.documentElement.dataset.theme === ""`);
    assert.equal(await app.ev(`document.documentElement.style.getPropertyValue("--bg")`), "");
    await click(".pop button", "关闭");
  });

  it("keeps its own market sources", async () => {
    const url = `${market.url}/good/index.json?team.example`;
    await click(".market-tabs button", "市场源");
    await app.setValue(
      `document.querySelector('.market-add input[aria-label="市场源名称"]')`,
      "团队",
      "HTMLInputElement",
    );
    await app.setValue(
      `document.querySelector('.market-add input[aria-label="市场源地址"]')`,
      url,
      "HTMLInputElement",
    );
    await click(".market-add button", "添加");
    await app.until(`document.querySelector(".market-list").innerText.includes("team.example")`);
    const saved = JSON.parse(readFileSync(join(box.data, "extensions", "state.json"), "utf8"));
    assert.equal(saved.sources[0].url, url);
  });
});

describe("an independent author and a clean consumer profile", () => {
  const id = "kaelvik.skill-order-reconcile";
  const key = generateSigningKey();
  const fingerprint = createHash("sha256").update(Buffer.from(key.publicKey, "hex")).digest("hex");
  const env = { KAELVIK_MARKET_SOURCES: "[]" };
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  const browse = ".market-tabs button:first-child";
  const sources = ".market-tabs button:last-child";
  const submit = ".market-add button[type=submit]";
  const confirm = ".market-trust .primary";
  const card = `.ext-card[data-id="${id}"]`;
  let author;
  let consumer;
  let server;
  let app;
  let model;

  const publish = () =>
    buildMarket({
      packages: [join(author.workspace, "src")],
      out: join(author.workspace, "market"),
      name: "Studio",
      key: { id: "studio-1", privateKey: key.privateKey },
    });
  const state = () => app.ev("window.kaelvik.marketState()");
  const wait = (expression) => app.until(expression, 10000);
  const click = async (selector) => {
    const el = q(selector);
    await wait(`!!${el} && !${el}.matches(":disabled")`);
    await app.ev(`${el}.scrollIntoView({ block: "center", behavior: "instant" })`);
    assert.equal(await app.hitAt(el), "self", selector);
    await app.click(el);
  };

  before(async () => {
    author = sandbox();
    consumer = sandbox();
    cpSync(
      new URL(`../../../scripts/market/packages/${id}`, import.meta.url),
      join(author.workspace, "src"),
      { recursive: true },
    );
    await publish();
    server = await serve(join(author.workspace, "market"));
    model = await startModel((body) => {
      if (lastOf(body).text === "核对示例") {
        return { calls: [{ name: "skill", arguments: { name: "order-reconcile" } }] };
      }
      return { text: "好的。" };
    });
    app = await launch(consumer, model, env);
  });

  after(async () => {
    await app?.close();
    await model?.close();
    server?.close();
    consumer?.dispose();
    author?.dispose();
  });

  it("browses an unsigned index but never infers a trusted author from its URL", async () => {
    await app.open("扩展中心");
    assert.deepEqual((await state()).sources, []);
    await click(sources);
    await app.setValue(q('.market-add input[aria-label="市场源名称"]'), "Studio");
    await app.setValue(q('.market-add input[aria-label="市场源地址"]'), `${server.url}/index.json`);
    await click(submit);
    await wait(`!!${q(".market-edit")}`);
    assert.deepEqual((await state()).sources[0].signers, []);
    await click(browse);
    await click(`${card} .btn.primary`);
    await wait(`!!${q(".market-banner.deny")}`);
    assert.deepEqual((await state()).installed, []);
  });

  it("requires a deliberate fingerprint check and loads only the signed skill on demand", async () => {
    await click(sources);
    await click(".market-edit");
    await click(".market-add-key");
    await app.setValue(q(".market-key-id"), "studio-1");
    await app.setValue(q(".market-public-key"), key.publicKey.toUpperCase());
    await click(submit);
    await wait(`!!${q(".market-trust")}`);
    assert.equal(await app.ev(`${q(".market-fingerprint")}.textContent`), fingerprint);
    assert.equal(await app.ev(`${q(confirm)}.disabled`), true);
    assert.deepEqual((await state()).sources[0].signers, []);
    await click(".market-trust input");
    await click(confirm);
    await wait(`${q(".market-source-info")}?.textContent.includes("${fingerprint}") === true`);
    assert.deepEqual((await state()).sources[0].signers, [{ keyId: "studio-1", fingerprint }]);
    await click(browse);
    await click(`${card} .ext-open`);
    await wait(`${q(".market-signature")}?.textContent.includes("${fingerprint}") === true`);
    await click(".market-detail .btn.primary");
    await wait(`${q(".market-tabs")}?.textContent.includes("已安装 1") === true`);
    assert.equal((await state()).installed[0].status, "active");
    await app.open("会话");
    await app.say("核对示例");
    const messages = model.requests.at(-1).messages;
    assert.match(messages[0].content, /- order-reconcile:/);
    assert.match(
      messages.at(-1).content,
      /<skill name="order-reconcile" source="extension kaelvik\.skill-order-reconcile">[\s\S]*# 订单对账/,
    );
  });

  it("updates the source's installed version and rolls back to its verified predecessor", async () => {
    const spec = join(author.workspace, "src", "extension.json");
    const initial = JSON.parse(readFileSync(spec, "utf8"));
    writeFileSync(spec, JSON.stringify({ ...initial, version: "1.1.0" }));
    await publish();
    await app.open("扩展中心");
    await wait(`${q(card)}?.textContent.includes("v1.1.0") === true`);
    await click('.market-tabs [data-tab="updates"]');
    await click(`${card} .btn.primary`);
    await wait(`!!${q(".market-banner.ok")}`);
    await click(browse);
    await wait(`!!${q(".market-rollback")}`);
    const updated = (await state()).installed[0];
    assert.equal(updated.version, "1.1.0");
    assert.equal(updated.previousVersion, initial.version);
    await click(".market-rollback");
    await wait(`${q(".market-banner.ok")}?.textContent.includes("${initial.version}") === true`);
    assert.equal((await state()).installed[0].version, initial.version);
  });

  it("revokes through the desktop and keeps the installed skill inactive across restart", async () => {
    await click(sources);
    await click(".market-edit");
    await click(".market-drop-key");
    await click(submit);
    await wait(`!!${q(".market-trust .warn")}`);
    assert.equal(await app.ev(`${q(".market-fingerprint")}.textContent`), fingerprint);
    assert.equal((await state()).installed[0].status, "active");
    await click(confirm);
    await wait(`${q(".market-source-info")}?.textContent.includes("${fingerprint}") === false`);
    assert.equal((await state()).installed[0].status, "blocked");
    assert.deepEqual(
      auditOf(consumer).map((entry) => entry.decision),
      ["rejected", "enabled", "installed", "updated", "updated", "disabled"],
    );
    await app.close();
    app = undefined;
    app = await launch(consumer, model, env);
    assert.equal((await state()).installed[0].status, "blocked");
    await app.open("会话");
    await app.say("列出当前技能");
    assert.doesNotMatch(model.requests.at(-1).messages[0].content, /- order-reconcile:/);
  });
});
