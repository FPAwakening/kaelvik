import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

/**
 * codebase_search end to end (ADR 0030): the model asks in plain words and
 * the host answers from the workspace's real files — first by keywords with
 * no embedding model, then, once the person gives the embedding job to a
 * model, by meaning too. The embedding service here is a stand-in whose
 * vectors only know which words are synonyms.
 */
const CONCEPTS = { login: 0, signin: 0, sign: 0, password: 0, stock: 1, recalculate: 1 };
function vector(text) {
  const out = new Array(8).fill(0);
  out[7] = 0.01;
  for (const word of text.toLowerCase().split(/[^a-z]+/)) {
    const at = CONCEPTS[word];
    if (at !== undefined) out[at] += 1;
  }
  return out;
}

function script(body) {
  const last = lastOf(body);
  if (last.role === "tool") return { text: `找到了：${last.text.slice(0, 60)}` };
  if (last.text.includes("向量")) {
    return { calls: [{ name: "codebase_search", arguments: { query: "login" } }] };
  }
  return {
    calls: [{ name: "codebase_search", arguments: { query: "recalculate the stock levels" } }],
  };
}

function toolAnswer(request) {
  const answer = (request.messages ?? []).findLast((message) => message.role === "tool");
  return answer === undefined ? "" : JSON.stringify(answer.content);
}

describe("codebase_search", () => {
  let box;
  let model;
  let app;
  let embedServer;
  const embedded = [];

  before(async () => {
    box = sandbox({
      "src/service.cs": [
        "using System;",
        "namespace Erp.Inventory {",
        "    // Recalculates stock levels after a delivery.",
        "    public class StockService {",
        "        public void Recalculate() {",
        "        }",
        "    }",
        "}",
        "",
      ].join("\n"),
      "src/auth.ts":
        "/** Checks the password and opens a session. */\nexport function signIn(name: string, password: string) {\n  return check(name, password);\n}\n",
      "build/ignored.ts": "export function signInIgnored() {}\n",
      ".gitignore": "build/\n",
    });
    embedServer = createServer(async (request, response) => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      embedded.push(...body.input);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          data: body.input.map((text, index) => ({ index, embedding: vector(text) })),
        }),
      );
    });
    await new Promise((done) => embedServer.listen(0, "127.0.0.1", done));
    model = await startModel(script);
    app = await launch(box, model);
  });

  after(async () => {
    await app?.close();
    await model?.close();
    embedServer?.close();
    box?.dispose();
  });

  it("starts deferred, activates on exact use, and answers by keywords with no embedding model", async () => {
    await app.say("库存是怎么重新计算的");
    await app.settle();
    const offered = (model.requests[0].tools ?? []).map((tool) => tool.function?.name);
    assert.ok(!offered.includes("codebase_search"), "codebase_search starts deferred");
    assert.ok(offered.includes("tool_search"), "tool_search is on offer");
    const activated = (model.requests[1].tools ?? []).map((tool) => tool.function?.name);
    assert.ok(activated.includes("codebase_search"), "exact use activates codebase_search");
    const request = model.requests.find((each) => toolAnswer(each).includes("sections for"));
    assert.ok(request !== undefined, "a request carries the codebase_search answer");
    const text = toolAnswer(request);
    assert.match(text, /src\/service\.cs:/);
    assert.match(text, /public class StockService/);
    assert.match(text, /no embedding model in use/);
    assert.doesNotMatch(text, /build\/ignored/);
    assert.equal(embedded.length, 0, "nothing was sent anywhere");
  });

  it("finds code by meaning once the embedding job is given to a model", async () => {
    const port = embedServer.address().port;
    const saved = await app.ev(`(async () => {
      const current = await window.kaelvik.settings();
      const first = current.models[0];
      const saved = await window.kaelvik.saveSettings({
        models: [
          { id: first.id, name: first.name, baseUrl: ${JSON.stringify(model.url)}, model: "scripted", apiKey: "", contextTokens: first.contextTokens },
          { name: "向量", baseUrl: "http://127.0.0.1:${port}/v1", model: "bge-stand-in", apiKey: "e2e-key-not-a-secret", contextTokens: 128000 },
        ],
        roles: { main: first.id, embedding: "new:1" },
      });
      return typeof saved === "string" ? saved : "ok";
    })()`);
    assert.equal(saved, "ok");
    // The first search with a model starts the sections' embedding in the background.
    await app.say("用向量找一下登录");
    await app.settle();
    const sent = () => embedded.some((input) => input.startsWith("src/auth.ts\n"));
    for (let waited = 0; !sent() && waited < 10_000; waited += 200) await app.sleep(200);
    assert.ok(sent(), "sections went to the embedding model");
    assert.ok(!embedded.some((input) => input.startsWith("build/")), "ignored files were not sent");
    await app.sleep(500);
    await app.say("再用向量找一下登录");
    await app.settle();
    const text = toolAnswer(model.requests.at(-1));
    assert.match(text, /embeddings \(\d+% of sections embedded\)/);
    assert.match(text, /## 1\. src\/auth\.ts:1-/);
  });
});
