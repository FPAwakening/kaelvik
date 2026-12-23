import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";
import { buildMarket, generateSigningKey } from "../../../packages/extensions/dist/index.js";
import { launch, sandbox, startModel } from "./harness.mjs";

it("connects a signed integration, restores a model choice, and withdraws the resources on disable and uninstall", async () => {
  const box = sandbox();
  const model = await startModel(() => ({ text: "收到" }));
  const root = join(box.data, "config");
  const base = join(root, "magpie");
  const library = join(base, "library");
  const fixture = join(box.data, "package");
  const out = join(box.data, "store");
  const key = generateSigningKey();
  let app;
  let malformed = false;
  let redirected = 0;
  const gateway = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/hello")
      return res.end(JSON.stringify({ name: "magpie", version: "1.2.3" }));
    if (req.url === "/v1/models" && req.headers.authorization === "Bearer magpie-kaelvik") {
      if (malformed) {
        res.writeHead(302, { location: "/redirect" });
        return res.end();
      }
      return res.end(JSON.stringify({ data: [{ id: "group/review" }, { id: "demo/test" }] }));
    }
    redirected++;
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const port = gateway.address().port;
  const q = (s) => `document.querySelector(${JSON.stringify(s)})`;
  const click = async (s) => {
    await app.until(`!!${q(s)}`);
    await app.ev(`${q(s)}.scrollIntoView({block:'center'})`);
    assert.equal(await app.hitAt(q(s)), "self", s);
    await app.click(q(s));
  };
  const waitText = (s, text) =>
    app.until(`${q(s)}?.textContent.includes(${JSON.stringify(text)})===true`);
  const info = () => app.ev("window.kaelvik.info()");
  const manage = async () => {
    await app.open("扩展中心");
    await click('[data-tab="installed"]');
    await click(".ext-row .ext-manage");
  };
  try {
    mkdirSync(fixture, { recursive: true });
    mkdirSync(join(library, "skills", "audit-demo"), { recursive: true });
    writeFileSync(join(base, "settings.json"), JSON.stringify({ port }));
    writeFileSync(join(library, "instructions.md"), "Use the custom demo glossary.");
    writeFileSync(join(library, "skills", "audit-demo", "SKILL.md"), "Inspect a demo audit.");
    writeFileSync(
      join(fixture, "extension.json"),
      JSON.stringify({
        id: "kaelvik.magpie",
        name: "Magpie",
        version: "1.0.0",
        type: "integration",
        description: "Local gateway",
        author: { name: "Test" },
        engines: { kaelvik: ">=0.0.0" },
        permissions: ["integration.magpie"],
        entry: "integration.json",
      }),
    );
    writeFileSync(join(fixture, "integration.json"), JSON.stringify({ adapter: "magpie" }));
    await buildMarket({
      packages: [fixture],
      out,
      name: "Test",
      key: { id: "tester", privateKey: key.privateKey },
    });
    const env = {
      XDG_CONFIG_HOME: root,
      KAELVIK_MARKET_SOURCES: JSON.stringify([
        {
          id: "test",
          name: "Test",
          url: pathToFileURL(join(out, "index.json")).href,
          keys: { tester: key.publicKey },
        },
      ]),
    };
    app = await launch(box, model, env);
    const before = await info();
    assert.ok((await app.ev('window.kaelvik.magpie("sync")')).error);
    await app.open("扩展中心");
    await click(".ext-open");
    await app.until(`!!${q(".market-facts")}`);
    await click(".market-detail .btn.primary");
    await click(".ext-card .ext-manage");
    await app.resize(640, 480);
    await click(".mp-detect");
    await waitText(".mp-panel", "1.2.3");
    await click('[data-option="skills"]');
    await click('[data-option="instructions"]');
    await click(".mp-sync");
    await waitText(".mp-panel", "group/review");
    await waitText(".mp-panel", "audit-demo");
    assert.equal((await info()).models.length, before.models.length + 2);
    assert.equal((await info()).modelId, before.modelId);
    assert.ok(!JSON.stringify(await info()).includes("magpie-kaelvik"));
    malformed = true;
    await click(".mp-sync");
    await waitText(".mp-panel", "无法读取模型列表");
    assert.equal(redirected, 0);
    assert.equal((await info()).models.length, before.models.length + 2);
    malformed = false;
    await app.resize(1280, 820);
    await app.open("会话");
    await app.say("检查指令");
    assert.match(model.requests.at(-1).messages[0].content, /custom demo glossary/);
    assert.match(model.requests.at(-1).messages[0].content, /audit-demo/);
    const chosen = (await info()).models.find((m) => m.name.includes("group/review"));
    await app.ev(`window.kaelvik.pickModel(${JSON.stringify(chosen.id)})`);
    await app.close();
    app = undefined;
    app = await launch(box, model, env);
    assert.equal((await info()).modelId, chosen.id);
    await manage();
    await click(".installed-detail .ext-actions .btn:first-child");
    await waitText(".installed-detail", "已停用");
    assert.equal((await info()).modelId, before.modelId);
    assert.equal((await info()).models.length, before.models.length);
    await click(".installed-detail .ext-actions .btn:first-child");
    await waitText(".mp-panel", "group/review");
    await click(".mp-disconnect");
    await waitText(".mp-panel", "尚未连接");
    assert.equal((await info()).models.length, before.models.length);
    await click(".mp-sync");
    await waitText(".mp-panel", "group/review");
    await click(".installed-detail .ext-actions .btn:last-child");
    await waitText(".installed-detail", "卸载将清除");
    await click(".installed-detail .ext-actions .btn:last-child");
    await waitText(".market-tabs", "已安装 0");
    assert.equal((await info()).modelId, before.modelId);
    await click('[data-tab="logs"]');
    await waitText(".market-activity", "已卸载");
    assert.deepEqual(app.errors, []);
  } finally {
    await app?.close();
    await model.close();
    gateway.close();
    box.dispose();
  }
});
