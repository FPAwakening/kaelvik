import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
const live = ".market-dev-live";
async function click(app, selector) {
  const el = q(selector);
  await app.until(`!!${el} && !${el}.disabled`);
  await app.ev(`${el}.scrollIntoView({block:"center"})`);
  assert.equal(await app.hitAt(el), "self", selector);
  await app.click(el);
}
async function debugView(app) {
  await app.open("扩展中心");
  await click(app, '.market-tabs [data-tab="developer"]');
  await app.until(`!!${q(".market-dev-toggle")}`);
  if (await app.ev('window.kaelvik.marketDev("state").then(s=>s.enabled)')) {
    await app.until(`!!${q(live)}`);
  }
}
const trace = (predicate) =>
  `window.kaelvik.marketDevLive("state").then(v=>v.traces.some(t=>${predicate}))`;

test("live hook debugger pauses a real authorized hook, continues, stops, times out, and replays metadata only", async () => {
  const box = sandbox({ "note.txt": "PRIVATE_FILE_FIXTURE" });
  const script = join(box.data, "fixture-hook.cjs");
  const marker = join(box.data, "fixture-runs.txt");
  writeFileSync(marker, "");
  writeFileSync(
    script,
    `let input="";process.stdin.on("data",d=>input+=d).on("end",()=>{const event=JSON.parse(input).event;require("node:fs").appendFileSync(${JSON.stringify(marker)},event+"\\n");console.log("PRIVATE_HOOK_OUTPUT_FIXTURE");});`,
  );
  writeFileSync(
    join(box.data, "hooks.json"),
    JSON.stringify({
      hooks: [
        { event: "prompt", command: `node "${script}"` },
        { event: "before_tool", match: "file_read", command: `node "${script}"` },
        { event: "after_tool", match: "file_read", command: `node "${script}"` },
      ],
    }),
  );
  const ran = () => readFileSync(marker, "utf8").split(/\r?\n/).filter(Boolean);
  let app;
  let model;
  try {
    model = await startModel((body) => {
      const last = lastOf(body);
      if (last.role === "tool") return { text: "Read complete." };
      if (last.text.includes("READ_FIXTURE"))
        return { calls: [{ name: "file_read", arguments: { path: "note.txt" } }] };
      return { text: "Done." };
    });
    app = await launch(box, model, { KAELVIK_MARKET_SOURCES: "[]" });
    await app.say("Warm up");
    const baseline = ran();
    assert.ok(baseline.includes("prompt"));
    await debugView(app);
    await click(app, ".market-dev-toggle input");
    await app.until(`!!${q(live)}`);
    await app.until('window.kaelvik.marketDevLive("state").then(s=>s.scopeReady && s.allowed)');
    await click(app, `${live} input[value="prompt"]`);
    await click(app, `${live} [data-live="attach"]`);
    await app.until(
      'window.kaelvik.marketDevLive("state").then(s=>s.attached && s.breakpoints.includes("prompt"))',
    );
    const before = model.requests.length;
    await app.open("会话");
    await app.say("READ_FIXTURE PRIVATE_PROMPT_FIXTURE", { wait: false });
    await debugView(app);
    await app.until(trace('t.status==="waiting" && t.event==="prompt"'));
    await app.until(`!!${q(`${live} [data-live="continue"]`)}`);
    assert.deepEqual(ran(), baseline);
    assert.equal(model.requests.length, before);
    await app.ev(`${q(live)}.scrollIntoView({block:"start"})`);
    await app.shot("desktop-28-live-hook-paused");
    await click(app, `${live} [data-live="continue"]`);
    await app.open("会话");
    await app.settle();
    assert.match(await app.reply(), /Read complete/);
    assert.ok(ran().includes("before_tool"));
    assert.ok(ran().includes("after_tool"));
    await debugView(app);
    await app.until(trace('t.status==="passed" && t.event==="after_tool"'));
    const view = await app.ev('window.kaelvik.marketDevLive("state")');
    assert.ok(
      view.traces.some(
        (t) => t.event === "prompt" && t.status === "passed" && t.output?.stdoutChars > 0,
      ),
    );
    assert.ok(view.traces.some((t) => t.event === "before_tool" && t.input.tool === "file_read"));
    for (const secret of [
      "PRIVATE_PROMPT_FIXTURE",
      "PRIVATE_FILE_FIXTURE",
      "PRIVATE_HOOK_OUTPUT_FIXTURE",
      script,
      marker,
    ]) {
      assert.equal(JSON.stringify(view).includes(secret), false);
    }
    const after = ran();
    await click(app, `${live} [data-status="passed"] summary`);
    await click(app, `${live} [data-status="passed"] [data-live="replay"]`);
    await app.until(trace('t.status==="replayed" && !!t.replayOf'));
    assert.deepEqual(ran(), after);
    await app.ev(`${q(`${live} h3`)}.scrollIntoView({block:"start"})`);
    await app.shot("desktop-29-live-hook-trace");

    async function pause(prompt) {
      await app.open("会话");
      await app.settle();
      await app.say(prompt, { wait: false });
      await debugView(app);
      await app.until(trace('t.status==="waiting"'));
    }
    const settledRequests = model.requests.length;
    await pause("Cancel fixture");
    await click(app, `${live} [data-live="stop"]`);
    await app.until(trace('t.status==="cancelled"'));
    assert.deepEqual(ran(), after);
    assert.equal(model.requests.length, settledRequests);
    await pause("Timeout fixture");
    await app.until(trace('t.status==="timeout"'), 45000);
    assert.deepEqual(ran(), after);
    assert.equal(model.requests.length, settledRequests);
    await click(app, `${live} [data-live="clear"]`);
    await app.until(
      'window.kaelvik.marketDevLive("state").then(s=>s.attached && s.traces.length===0)',
    );
    await pause("Detach fixture");
    await click(app, `${live} [data-live="detach"]`);
    await app.until(
      'window.kaelvik.marketDevLive("state").then(s=>!s.attached && s.traces.length===0)',
    );
    assert.deepEqual(ran(), after);
    assert.equal(model.requests.length, settledRequests);
    // Switching to another conversation revokes the old native scope, not merely the UI.
    await app.open("会话");
    await app.settle();
    await debugView(app);
    await click(app, `${live} input[value="prompt"]`);
    await click(app, `${live} [data-live="attach"]`);
    await app.until(
      'window.kaelvik.marketDevLive("state").then(s=>s.attached && s.breakpoints.includes("prompt"))',
    );
    await pause("Switch fixture");
    await app.open("会话");
    await click(app, '.project-sessions button[title^="新会话"]');
    await app.sleep(700);
    await debugView(app);
    await app.until(
      'window.kaelvik.marketDevLive("state").then(s=>!s.attached && s.traces.length===0)',
    );
    assert.deepEqual(ran(), after);
    assert.equal(model.requests.length, settledRequests);
  } finally {
    await app?.close();
    await model?.close();
    box.dispose();
  }
});
