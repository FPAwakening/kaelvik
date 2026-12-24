import assert from "node:assert/strict";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";
import { buildMarket, generateSigningKey } from "../../../packages/extensions/dist/index.js";
import { agent, connect } from "../magpie/kaelvik.agent.js";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

it("connects a signed integration, restores a model choice, and withdraws the resources on disable and uninstall", async () => {
  const box = sandbox();
  const model = await startModel((body) => {
    const last = lastOf(body);
    if (last.role === "tool") return { text: last.text };
    if (last.text.includes("assigned sample"))
      return { calls: [{ name: "mcp__Magpie__assigned_read", arguments: {} }] };
    return { text: "收到" };
  });
  const root = join(box.data, "config");
  const base = join(root, "magpie");
  const library = join(base, "library");
  const fixture = join(box.data, "package");
  const out = join(box.data, "store");
  const key = generateSigningKey();
  let app;
  let malformed = false;
  let redirected = 0;
  let assignedRequests = 0;
  let assignedLists = 0;
  let assignedCalls = 0;
  const gateway = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (
      req.url === "/mcp/magpie/hub/kaelvik" &&
      req.headers.authorization === "Bearer fixture-router"
    ) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const rpc = JSON.parse(body);
      if (rpc.id === undefined) {
        res.writeHead(202);
        return res.end();
      }
      if (rpc.method === "tools/list") assignedLists++;
      if (rpc.method === "tools/call") {
        if (rpc.params.name !== "assigned_read") {
          res.writeHead(400);
          return res.end();
        }
        assignedCalls++;
        return res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: "ASSIGNED-SAMPLE-OK" }] },
          }),
        );
      }
      const result =
        rpc.method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1" },
            }
          : {
              tools: [
                {
                  name: "assigned_read",
                  description: "Read sample",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            };
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    }
    if (
      req.url === "/v1/chat/completions" &&
      req.headers.authorization === "Bearer fixture-model"
    ) {
      let body = "";
      for await (const chunk of req) body += chunk;
      assignedRequests++;
      const result = await fetch(`${model.url}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      res.setHeader("content-type", result.headers.get("content-type"));
      return res.end(Buffer.from(await result.arrayBuffer()));
    }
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
    const home = join(box.data, "home");
    const target = (value) => join(home, ...value.slice(2).split("/"));
    assert.equal(agent.id, "kaelvik");
    const managedModel = target(agent.config);
    const managedMcp = target(agent.library.mcp);
    const profile = { id: "group/assigned", context: 64000, output: 8048, images: false };
    mkdirSync(join(managedModel, ".."), { recursive: true });
    mkdirSync(join(target(agent.library.skills), "assigned-skill"), { recursive: true });
    writeFileSync(
      join(target(agent.library.skills), "assigned-skill", "SKILL.md"),
      "Only this skill was assigned.",
    );
    writeFileSync(target(agent.library.instructions), "Use the scoped sample glossary.");
    writeFileSync(
      managedModel,
      JSON.stringify({
        [agent.model]: profile.id,
        ...connect({
          gateway: { v1: `http://127.0.0.1:${port}/v1`, key: "fixture-model" },
          model: profile,
        }),
      }),
    );
    writeFileSync(
      managedMcp,
      JSON.stringify({
        mcpServers: {
          magpie: {
            type: "http",
            url: `http://127.0.0.1:${port}/mcp/magpie/hub/kaelvik`,
            headers: { authorization: "Bearer fixture-router" },
          },
        },
      }),
    );
    const env = {
      HOME: home,
      USERPROFILE: home,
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
    await app.shot("desktop-17-magpie-small");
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
    await click(".mp-sync");
    await app.until('window.kaelvik.magpie("view").then(v=>v.connected && !v.failure)');
    await app.shot("desktop-16-magpie");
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
    await click('[data-option="agent"]');
    await click('[data-option="skills"]');
    await click('[data-option="instructions"]');
    await click('[data-option="mcp"]');
    await app.resize(640, 480);
    await click(".mp-sync");
    await waitText(".mp-panel", "group/assigned");
    await waitText(".mp-panel", "assigned-skill");
    await app.until('window.kaelvik.magpie("view").then(v=>v.mcp==="ready" && v.tools===1)');
    assert.ok(assignedLists > 0);
    assert.deepEqual(
      (await info()).models.map((x) => x.id),
      ["magpie:agent:group/assigned"],
    );
    await app.resize(1280, 820);
    await waitText(".mp-panel", "已连接 · 1 个工具");
    await app.ev('document.querySelectorAll(".mp-options details").forEach((el)=>{el.open=true})');
    await app.shot("desktop-21-magpie-agent");
    await app.open("会话");
    await app.say("检查分配的配置");
    assert.ok(assignedRequests > 0);
    assert.match(model.requests.at(-1).messages[0].content, /scoped sample glossary/);
    assert.doesNotMatch(model.requests.at(-1).messages[0].content, /audit-demo/);
    await app.say("Read the assigned sample.", { wait: false });
    await app.until('!!document.querySelector(".gate:not(.plan) dl")');
    assert.match(await app.card(), /Magpie .* assigned_read/);
    assert.equal(assignedCalls, 0);
    await app.answer(false);
    await app.settle();
    assert.equal(assignedCalls, 0);
    await app.say("Read the assigned sample again.", { wait: false });
    await app.until('!!document.querySelector(".gate:not(.plan) dl")');
    assert.equal(assignedCalls, 0);
    await app.answer(true);
    await app.settle();
    assert.equal(assignedCalls, 1);
    assert.match(await app.reply(), /ASSIGNED-SAMPLE-OK/);
    assert.equal(redirected, 0);
    unlinkSync(managedModel);
    await manage();
    await app.until('window.kaelvik.magpie("view").then(v=>!v.connected && v.mcp==="off")');
    assert.equal((await info()).models.length, 0);
    await click(".mp-disconnect");
    await app.until(`window.kaelvik.info().then(v=>v.modelId===${JSON.stringify(before.modelId)})`);
    await app.until(`!${q('[data-option="agent"]')}.checked && !${q(".mp-sync")}.disabled`);
    assert.equal((await info()).modelId, before.modelId);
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
