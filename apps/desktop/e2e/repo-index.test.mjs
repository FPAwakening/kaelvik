import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

/**
 * The index tools end to end: the model asks symbol_search and repo_outline,
 * the host answers from the workspace's real files through the whole chain —
 * limited, the core's host gate, the index build.
 */
function script(body) {
  const last = lastOf(body);
  if (last.role === "tool") {
    if (last.text.includes("StockService")) {
      return {
        calls: [{ name: "repo_outline", arguments: {} }],
      };
    }
    return { text: `地图看到了：${last.text.slice(0, 80)}` };
  }
  return {
    calls: [{ name: "symbol_search", arguments: { pattern: "StockService" } }],
  };
}

describe("repo index tools", () => {
  let box;
  let model;
  let app;

  before(async () => {
    box = sandbox({
      "src/service.cs": [
        "using System;",
        "namespace Erp.Inventory {",
        "    public class StockService {",
        "        public void Recalculate() {",
        "        }",
        "    }",
        "}",
        "",
      ].join("\n"),
      "src/util.py": "def helper():\n    pass\n",
    });
    model = await startModel(script);
    app = await launch(box, model);
  });

  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("starts deferred and activates each index tool on exact use", async () => {
    await app.say("帮我找 StockService");
    assert.ok(model.requests.length >= 3, "the tool chain reached the model");
    const names = (request) => (request.tools ?? []).map((tool) => tool.function?.name);
    assert.ok(!names(model.requests[0]).includes("symbol_search"), "symbol_search starts deferred");
    assert.ok(!names(model.requests[0]).includes("repo_outline"), "repo_outline starts deferred");
    assert.ok(names(model.requests[0]).includes("tool_search"), "tool_search is on offer");
    assert.ok(names(model.requests[1]).includes("symbol_search"), "symbol_search is activated");
    assert.ok(names(model.requests[2]).includes("repo_outline"), "repo_outline is activated");
  });

  it("answers symbol_search from the workspace's real files", async () => {
    await app.settle();
    // The scripted model's second turn saw the tool's answer: it is in the
    // transcript of the request that carries the repo_outline call.
    const withOutline = model.requests.find((request) =>
      (request.messages ?? []).some(
        (message) =>
          message.role === "tool" && JSON.stringify(message.content).includes("StockService"),
      ),
    );
    assert.ok(withOutline !== undefined, "a request carries the symbol_search answer");
    const answer = withOutline.messages.find((message) => message.role === "tool");
    const text = JSON.stringify(answer.content);
    assert.match(text, /src\/service\.cs:3/);
    assert.match(text, /class StockService/);
  });

  it("answers repo_outline with the project map", async () => {
    await app.settle();
    const last = model.requests.at(-1);
    const outlineAnswer = (last.messages ?? []).find(
      (message) =>
        message.role === "tool" && JSON.stringify(message.content).includes("service.cs"),
    );
    assert.ok(outlineAnswer !== undefined, "the outline answer reached the model");
    assert.match(JSON.stringify(outlineAnswer.content), /StockService/);
  });
});
