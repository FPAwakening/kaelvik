import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildMarket, generateSigningKey } from "../../../packages/extensions/dist/index.js";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

test("market contributions use the authorized host paths and fail closed after revocation", async () => {
  const box = sandbox({ "notes.txt": "MARKET SPECIALIST EVIDENCE" });
  const packages = [];
  const key = generateSigningKey();
  const out = join(box.workspace, "market");
  let app;
  let model;
  let calls = 0;
  let lists = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const rpc = JSON.parse(body);
    if (rpc.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    const names = ["keep", "other"];
    if (rpc.method === "tools/list") lists++;
    if (rpc.method === "tools/call") calls++;
    const result =
      rpc.method === "initialize"
        ? {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "Runtime", version: "1" },
          }
        : rpc.method === "tools/list"
          ? {
              tools: names.map((name) => ({
                name,
                description: name,
                inputSchema: { type: "object", properties: {} },
              })),
            }
          : { content: [{ type: "text", text: "AUTHORIZED MCP RESULT" }] };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  const add = (type, permission, entry) => {
    const dir = join(box.workspace, "sources", type);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "extension.json"),
      JSON.stringify({
        id: `test.${type}`,
        version: "1.0.0",
        name: `Runtime ${type}`,
        type,
        description: `A test ${type}`,
        author: { name: "Test" },
        engines: { kaelvik: ">=0.0.0" },
        entry: "entry.json",
        permissions: [permission],
      }),
    );
    writeFileSync(join(dir, "entry.json"), JSON.stringify(entry));
    packages.push(dir);
  };
  const build = () =>
    buildMarket({
      packages,
      out,
      name: "Runtime",
      key: { id: "test", privateKey: key.privateKey },
    });
  const click = async (selector) => {
    const q = `document.querySelector(${JSON.stringify(selector)})`;
    await app.until(`!!${q}`);
    await app.ev(`${q}.scrollIntoView({block:"center"})`);
    await app.click(q);
  };
  const install = async (id) => {
    const catalog = await app.ev("window.kaelvik.marketCatalog()");
    const item = catalog.items.find((x) => x.id === id);
    assert.ok(item, JSON.stringify(catalog));
    const result = await app.ev(
      `window.kaelvik.marketInstall("local",${JSON.stringify(id)},${JSON.stringify(item.sha256)})`,
    );
    assert.equal(result.error, undefined, JSON.stringify(result));
  };
  const manage = async (id) => {
    await app.open("扩展中心");
    assert.ok(
      await app.ev('!!document.querySelector(".market-tabs")'),
      await app.ev("document.body.textContent"),
    );
    await click('[data-tab="installed"]');
    await click(`[data-id="${id}"] .ext-manage`);
  };
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    add("hook", "agent.hook", {
      event: "before_tool",
      tools: ["shell_run"],
      effect: "deny",
      reason: "Do not run shell",
    });
    add("subagent", "agent.subagent", {
      name: "sample_specialist",
      description: "Read the notes",
      instructions: "SPECIALIST INSTRUCTIONS",
      tools: ["file_read"],
    });
    add("sop", "agent.procedure", { procedureId: "fix-defect" });
    await build();
    model = await startModel((body) => {
      const last = lastOf(body);
      if (body.messages[0]?.content?.includes("SPECIALIST INSTRUCTIONS")) {
        assert(!body.tools.some((t) => t.function.name === "shell_run"));
        if (last.role === "tool") return { text: "SPECIALIST COMPLETED" };
        return { calls: [{ name: "file_read", arguments: { path: "notes.txt" } }] };
      }
      if (last.role === "tool") return { text: "COMPLETE" };
      if (last.text.includes("call-shell"))
        return { calls: [{ name: "shell_run", arguments: { command: "echo disallowed" } }] };
      if (last.text.includes("call-specialist"))
        return {
          calls: [
            { name: "subagent", arguments: { agent: "sample_specialist", task: "Read notes" } },
          ],
        };
      if (last.text.includes("call-keep"))
        return { calls: [{ name: "mcp__Runtime__keep", arguments: {} }] };
      if (last.text.includes("call-other"))
        return { calls: [{ name: "mcp__Runtime__other", arguments: {} }] };
      return { text: "COMPLETE" };
    });
    const env = {
      KAELVIK_MARKET_SOURCES: JSON.stringify([
        {
          id: "local",
          name: "Runtime",
          url: pathToFileURL(join(out, "index.json")).href,
          keys: { test: key.publicKey },
        },
      ]),
    };
    app = await launch(box, model, env);
    await app.say("start");
    await install("test.hook");
    await install("test.subagent");
    await install("test.sop");
    await app.say("call-shell");
    assert.match(JSON.stringify(model.requests.at(-1)), /test\.hook/);
    await app.say("call-specialist");
    assert.ok(model.requests.some((x) => JSON.stringify(x).includes("MARKET SPECIALIST EVIDENCE")));
    assert.ok(model.requests.some((x) => JSON.stringify(x).includes("SPECIALIST COMPLETED")));
    const result = await app.ev(`window.kaelvik.settings().then(s=>window.kaelvik.saveSettings({
      models:s.models.map(m=>({...m,apiKey:""})),roles:s.roles,mcp:[{
        name:"Runtime",commandLine:"http://127.0.0.1:${server.address().port}/mcp",enabled:true,env:"",dir:"",network:""
      }]
    }))`);
    assert.equal(typeof result, "object", JSON.stringify(result));
    await app.until('window.kaelvik.settings().then(s=>s.mcp.some(m=>m.status.state==="ready"))');
    const beforeReferences = lists;
    await app.open("设置");
    await click("[data-mcp-references] summary");
    await app.until('!!document.querySelector("[data-mcp-reference]")');
    const reference = await app.ev('document.querySelector("[data-mcp-reference]").innerText');
    const serverId = await app.ev(
      'document.querySelector("[data-mcp-reference]").dataset.mcpReference',
    );
    assert.match(reference, /keep/);
    assert.match(reference, /other/);
    assert.ok(reference.includes(serverId));
    assert.ok(!reference.includes("http://"));
    assert.equal(
      lists,
      beforeReferences,
      "reading saved reference info does not query or start MCP",
    );
    await app.shot("desktop-25-mcp-reference");
    add("mcp", "agent.mcp", { serverId, tools: ["keep"] });
    await build();
    const before = lists;
    await install("test.mcp");
    assert.equal(
      lists,
      before,
      "installing a reference does not start a server or fetch a tool list",
    );
    await manage("test.mcp");
    await click('[data-use-runtime="test.mcp"]');
    await app.until('!!document.querySelector("[data-reset-mcp]")');
    await app.shot("desktop-24-session-runtime");
    await app.open("会话");
    await app.say("call-other");
    assert.equal(calls, 0);
    await app.say("call-keep", { approve: true });
    assert.equal(calls, 1);
    assert.match(JSON.stringify(model.requests.at(-1)), /AUTHORIZED MCP RESULT/);
    await app.ev('window.kaelvik.marketSetEnabled("test.mcp",false)');
    await app.say("call-keep");
    assert.equal(calls, 1);
    await app.close();
    app = undefined;
    app = await launch(box, model, env);
    await app.open("会话");
    await app.say("call-keep");
    assert.equal(calls, 1, "retiring and reopening the conversation retains a broken restriction");
    await manage("test.sop");
    await click('[data-use-runtime="test.sop"]');
    await app.open("会话");
    await app.say("workflow review");
    assert.match(model.requests.at(-1).messages[0].content, /step 1 of/);
    await app.ev('window.kaelvik.marketSetEnabled("test.sop",false)');
    const requests = model.requests.length;
    await app.say("do not run");
    assert.equal(model.requests.length, requests);
    await app.ev('window.kaelvik.setMode("agent")');
    await app.say("explicit mode change");
    assert.ok(model.requests.length > requests);
  } finally {
    await app?.close();
    await model?.close();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    box.dispose();
  }
});
