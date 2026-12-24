import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fixtureRequestMetrics } from "./fixture-metrics.mjs";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

/** A successful tool turn, followed by a transport which never completes the next turn. */
async function brokenStreamModel() {
  const requests = [];
  let recovered = false;
  const server = createServer(async (request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "scripted" }] }));
      return;
    }
    const metrics = fixtureRequestMetrics(response);
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const event = (data) => {
      metrics.firstEvent();
      return response.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    const tool = (id, path, content) =>
      event({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id,
                  type: "function",
                  function: { name: "file_write", arguments: JSON.stringify({ path, content }) },
                },
              ],
            },
          },
        ],
      });
    const finish = (reason) => {
      event({ choices: [{ delta: {}, finish_reason: reason }] });
      metrics.usage(100, 10);
      event({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } });
      response.end("data: [DONE]\n\n");
    };
    if (recovered) {
      event({ choices: [{ delta: { content: "Recovery acknowledgement." } }] });
      finish("stop");
    } else if (requests.length === 1) {
      tool("call_confirmed", "confirmed.txt", "one confirmed write\n");
      finish("tool_calls");
    } else {
      event({ choices: [{ delta: { content: "PARTIAL_NOT_A_COMPLETED_REPLY" } }] });
      tool("call_unfinished", "unconfirmed.txt", "must never be committed\n");
      if (requests.length === 2) {
        // A clean EOF without the terminal event is still an interrupted turn.
        response.end();
      } else {
        // And an actual connection drop must not commit the buffered tool call.
        await delay(120);
        response.destroy();
      }
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}/v1`,
    recover: () => {
      recovered = true;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}

function ledger(box) {
  return readFileSync(join(box.data, "usage-ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

it("does not execute or bill an unterminated tool turn after a confirmed tool operation; resumes from the real history", async () => {
  const box = sandbox();
  const model = await brokenStreamModel();
  let app;
  try {
    app = await launch(box, model);
    await app.say("Write the confirmed file and finish the task.", { approve: true });
    await app.until('!!document.querySelector(".thread .notice:not(.quiet)")');
    assert.ok((await app.notice()).trim(), "the interrupted run must report an error");
    assert.ok(
      model.requests.length >= 3,
      "the confirmed tool result must have reached both the clean EOF and connection-drop attempts",
    );
    assert.equal(
      readFileSync(join(box.workspace, "confirmed.txt"), "utf8"),
      "one confirmed write\n",
    );
    assert.equal(existsSync(join(box.workspace, "unconfirmed.txt")), false);
    assert.ok(
      model.requests
        .slice(1)
        .every((request) =>
          request.messages.some(
            (message) => message.role === "tool" && message.tool_call_id === "call_confirmed",
          ),
        ),
    );
    assert.ok(
      model.requests
        .slice(1)
        .every((request) => !JSON.stringify(request.messages).includes("call_unfinished")),
    );
    const rows = ledger(box);
    assert.equal(
      rows.reduce((sum, row) => sum + row.usage.inputTokens + row.usage.outputTokens, 0),
      110,
    );
    assert.equal(
      rows.reduce((sum, row) => sum + (row.timing?.modelCalls ?? 0), 0),
      1,
    );
    assert.deepEqual(app.errors, []);

    await app.close();
    app = undefined;
    model.recover();
    const before = model.requests.length;
    app = await launch(box, model);
    await app.until(
      'document.querySelector(".thread")?.innerText.includes("Write the confirmed file")',
    );
    assert.equal(model.requests.length, before, "restart must not replay an interrupted tool turn");
    await app.say("Tell me what actually happened; do not write anything.");
    assert.equal(await app.reply(), "Recovery acknowledgement.");
    assert.equal(model.requests.length, before + 1);
    const history = model.requests.at(-1).messages;
    assert.ok(
      history.some(
        (message) => message.role === "tool" && message.tool_call_id === "call_confirmed",
      ),
    );
    assert.doesNotMatch(JSON.stringify(history), /call_unfinished|PARTIAL_NOT_A_COMPLETED_REPLY/);
    assert.equal(existsSync(join(box.workspace, "unconfirmed.txt")), false);
    assert.equal(
      readFileSync(join(box.workspace, "confirmed.txt"), "utf8"),
      "one confirmed write\n",
    );
    const recoveredRows = ledger(box);
    assert.equal(
      recoveredRows.reduce((sum, row) => sum + row.usage.inputTokens + row.usage.outputTokens, 0),
      220,
    );
    assert.equal(new Set(recoveredRows.map((row) => row.runId)).size, recoveredRows.length);
    assert.deepEqual(app.errors, []);
  } finally {
    await app?.close();
    await model.close();
    box.dispose();
  }
});

it("pauses a real running automatic check without claiming success or replaying it after restart", async () => {
  const box = sandbox({
    "package.json": JSON.stringify({
      name: "pause-verify",
      private: true,
      scripts: { test: "node test.cjs" },
    }),
    "test.cjs": [
      'const fs = require("node:fs");',
      'fs.appendFileSync("check-start.txt", process.pid + "\\n");',
      'console.log("The long verification is running");',
      'setTimeout(() => { fs.writeFileSync("check-ended.txt", "finished"); process.exitCode = 1; }, 45000);',
    ].join("\n"),
  });
  const model = await startModel((body) => {
    const last = lastOf(body);
    if (last.role === "user" && last.text === "Create the implementation.")
      return {
        calls: [
          {
            name: "file_write",
            arguments: { path: "calc.js", content: "module.exports = (a,b) => a+b;\n" },
          },
        ],
      };
    if (last.role === "tool") return { text: "Implementation written; verification pending." };
    if (last.role === "user" && last.text.includes("Automatic verification failed"))
      return { text: "Unexpected automatic repair request." };
    return { text: "No new work requested." };
  });
  const marker = join(box.workspace, "check-start.txt");
  const completed = join(box.workspace, "check-ended.txt");
  let app;
  try {
    app = await launch(box, model);
    await app.setApproval("ask");
    await app.say("Create the implementation.", { wait: false });
    await app.until('!!document.querySelector(".gate:not(.plan)")');
    assert.match(await app.card(), /calc\.js/);
    await app.answer(true);
    const deadline = Date.now() + 20000;
    while (!existsSync(marker) && Date.now() < deadline) {
      // Some policies also ask before the verifier's discovered test command.
      if (await app.ev('!!document.querySelector(".gate:not(.plan)")')) {
        const card = await app.card();
        assert.match(card, /npm run test/);
        await app.answer(true);
      }
      await delay(100);
    }
    assert.ok(existsSync(marker), "the actual project test must be running");
    const starts = readFileSync(marker, "utf8").trim().split("\n");
    assert.equal(starts.length, 1);
    assert.match(await app.reply(), /verification pending/);
    await app.until(
      '!![...document.querySelectorAll(".composer .btn")].find(b=>b.textContent==="暂停")',
    );
    const pause =
      '[...document.querySelectorAll(".composer .btn")].find(b=>b.textContent==="暂停")';
    assert.equal(await app.hitAt(pause), "self");
    await app.click(pause);
    await app.settle();
    assert.match(await app.notice(), /已暂停/);
    assert.equal(
      await app.ev('!!document.querySelector(".task-result .verify-card[data-state=passed]")'),
      false,
    );
    assert.equal(existsSync(completed), false);
    assert.equal(model.requests.length, 2, "cancellation must not start an automatic repair");
    assert.deepEqual(app.errors, []);

    await app.close();
    app = undefined;
    app = await launch(box, model);
    await app.until(
      'document.querySelector(".thread")?.innerText.includes("Create the implementation.")',
    );
    await app.sleep(800);
    assert.equal(readFileSync(marker, "utf8").trim(), starts[0]);
    assert.equal(existsSync(completed), false);
    assert.equal(
      model.requests.length,
      2,
      "reopening the window must not resume verification on its own",
    );
    assert.equal(
      await app.ev('!!document.querySelector(".task-result .verify-card[data-state=passed]")'),
      false,
    );
    assert.equal(
      readFileSync(join(box.workspace, "calc.js"), "utf8"),
      "module.exports = (a,b) => a+b;\n",
    );
    assert.deepEqual(app.errors, []);
  } finally {
    await app?.close();
    await model.close();
    box.dispose();
  }
});
