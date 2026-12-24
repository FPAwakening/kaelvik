import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { decodeSubmission } from "../../../packages/extensions/dist/index.js";
import { launch, sandbox, startModel } from "./harness.mjs";

const hook = {
  event: "before_tool",
  tools: ["file_delete"],
  effect: "deny",
  reason: "private example reason",
};
const manifest = {
  id: "sample.guard",
  name: "Sample guard",
  version: "1.0.0",
  type: "hook",
  description: "Fixture",
  author: { name: "Sample" },
  engines: { kaelvik: ">=0.0.0" },
  permissions: ["agent.hook"],
  entry: "hook.json",
};
const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
const developer = ".market-dev";

async function click(app, selector) {
  const el = q(selector);
  await app.until(`!!${el} && !${el}.disabled`);
  await app.ev(`${el}.scrollIntoView({block:"center"})`);
  await app.click(el);
}

test("developer installs, tests, exports, reloads and clears verified data in an isolated workbench", async () => {
  const box = sandbox({
    "dev-source/extension.json": JSON.stringify(manifest),
    "dev-source/hook.json": JSON.stringify(hook),
  });
  let app;
  let model;
  try {
    model = await startModel(() => {
      throw new Error("Developer fixtures never call a model");
    });
    app = await launch(box, model, { KAELVIK_MARKET_SOURCES: "[]" }, { mockMarketDev: true });
    await app.open("扩展中心");
    await click(app, '.market-tabs [data-tab="developer"]');
    const toggle = q(`${developer} input[type=checkbox]`);
    await app.until(`!!${toggle} && !${toggle}.disabled`);
    assert.equal(await app.ev(`${toggle}.checked`), false);
    await app.click(toggle);
    await app.until(`${toggle}.checked`);
    if (!process.env.KAELVIK_E2E_APP) {
      const status = (result) =>
        app.until(`!!${q(`${developer} .market-dev-log[data-result="${result}"]`)}`);
      const action = (name) => click(app, `${developer} [data-action="${name}"]`);
      await action("loadDir");
      await status("valid");
      assert.match(await app.ev(`${q(".market-dev-loaded")}.textContent`), /sample.guard@1.0.0/);
      await action("simulate");
      await status("deny");
      await app.setValue(q(`${developer} .market-dev-tool`), "file_read", "HTMLSelectElement");
      await action("simulate");
      await status("pass");
      assert.equal(
        await app.ev(`${q(developer)}.innerText.includes("private example reason")`),
        false,
      );
      for (const event of [
        "after_tool",
        "prompt",
        "session_start",
        "pre_compact",
        "subagent_stop",
        "stop",
      ]) {
        await app.setValue(q(".market-dev-event"), event, "HTMLSelectElement");
        await action("simulate");
        await app.until(
          `window.kaelvik.marketDev("state").then(s=>s.logs[0]?.result==="noRule" && s.logs[0]?.input?.event===${JSON.stringify(event)})`,
        );
      }
      await app.setValue(q(".market-dev-event"), "before_tool", "HTMLSelectElement");
      await app.ev(`${q(".market-tabs")}.scrollIntoView({block:"start"})`);
      await app.shot("desktop-23-market-developer");
      await app.ev(`${q(".market-dev-log")}.scrollIntoView({block:"center"})`);
      await app.shot("desktop-24-market-developer-trace");
      await app.resize(640, 480);
      await action("save");
      await status("saved");
      const output = join(box.workspace, "dev.submission.json");
      assert.equal(
        decodeSubmission(JSON.parse(readFileSync(output, "utf8"))).manifest.id,
        "sample.guard",
      );
      await action("loadPack");
      await app.until(`window.kaelvik.marketDev("state").then(s => s.loaded?.kind === "package")`);
      await action("loadDir");
      await app.until(
        `window.kaelvik.marketDev("state").then(s => s.loaded?.kind === "directory")`,
      );
      writeFileSync(join(box.workspace, "dev-source", "hook.json"), "{invalid");
      await action("reload");
      await status("invalid");
      assert.equal(await app.ev(`${q(`${developer} [data-action="simulate"]`)}.disabled`), true);
      writeFileSync(
        join(box.workspace, "dev-source", "hook.json"),
        JSON.stringify({ ...hook, tools: ["file_read"] }),
      );
      await action("reload");
      await app.until(
        `window.kaelvik.marketDev("state").then(s => s.loaded && s.logs[0].result === "valid")`,
      );
      await action("simulate");
      await app.until(`window.kaelvik.marketDev("state").then(s => s.logs[0].result === "deny")`);
      assert.equal(
        await app.ev(
          'window.kaelvik.marketState().then(s => s.installed.some(i => i.id==="sample.guard"))',
        ),
        false,
      );
      assert.equal(
        await app.ev(
          'window.kaelvik.marketDev("simulate","private input").then(s => s.logs[0].input)',
        ),
        undefined,
      );
    }
    await click(app, `${developer} input[type=checkbox]`);
    await app.until(`!${toggle}.checked`);
    assert.deepEqual(await app.ev('window.kaelvik.marketDev("state").then(s => s.logs)'), []);
    assert.equal(model.requests.length, 0);
  } finally {
    await app?.close();
    await model?.close();
    box.dispose();
  }
});

test("configured organization cannot open a local debugging workbench", async () => {
  const box = sandbox({});
  let app;
  let model;
  try {
    model = await startModel(() => {
      throw new Error("Debugging cannot call a model");
    });
    app = await launch(box, model, {
      KAELVIK_MARKET_SOURCES: "[]",
      KAELVIK_SERVER_URL: "http://127.0.0.1:9",
    });
    await app.open("扩展中心");
    await click(app, '.market-tabs [data-tab="developer"]');
    const toggle = q(`${developer} input[type=checkbox]`);
    await app.until(`!!${toggle} && ${toggle}.disabled && !!${q(".market-dev [role=alert]")}`);
    assert.deepEqual(await app.ev('window.kaelvik.marketDev("enable")'), {
      allowed: false,
      enabled: false,
      logs: [],
    });
    assert.equal(
      await app.ev('window.kaelvik.marketDevLive("attach",["prompt"]).then(s=>s.attached)'),
      false,
    );
    assert.equal(await app.ev(`${toggle}.checked`), false);
    assert.equal(model.requests.length, 0);
  } finally {
    await app?.close();
    await model?.close();
    box.dispose();
  }
});
