import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

// Edit → the project's test fails → the failure goes back to the model → it fixes it → passes;
// and a model that never gets it right is stopped at the configured number of rounds.
const BROKEN = "module.exports = (a, b) => a - b;\n";
const FIXED = "module.exports = (a, b) => a + b;\n";

/** The tag of calc.js from the latest tool result that names it. */
function tagOf(body) {
  for (const message of [...body.messages].reverse()) {
    const match = String(message.content ?? "").match(/\[calc\.js#([0-9a-f]+)\]/);
    if (match !== null) return match[1];
  }
  return undefined;
}

describe("automatic verification", () => {
  let box;
  let model;
  let app;
  /** Whether the model's "fix" should actually fix it. */
  let fixes = true;
  const handedBack = [];
  before(async () => {
    box = sandbox({
      "package.json": JSON.stringify({
        name: "calc",
        private: true,
        scripts: { test: "node test.cjs" },
      }),
      "test.cjs":
        'const add = require("./calc.js");\nif (add(2, 2) !== 4) { console.error("FAIL add: expected 4, got " + add(2, 2)); process.exit(1); }\nconsole.log("ok");\n',
    });
    model = await startModel((body) => {
      const last = lastOf(body);
      if (last.role === "user" && last.text.includes("Automatic verification failed")) {
        handedBack.push(last.text);
        const content = fixes ? FIXED : `${BROKEN}// attempt ${handedBack.length}\n`;
        return {
          calls: [
            { name: "file_write", arguments: { path: "calc.js", content, tag: tagOf(body) } },
          ],
        };
      }
      if (last.role === "tool") return { text: "写好了。" };
      if (last.text.includes("写")) {
        const tag = tagOf(body);
        return {
          calls: [
            {
              name: "file_write",
              arguments: {
                path: "calc.js",
                content: BROKEN,
                ...(tag === undefined ? {} : { tag }),
              },
            },
          ],
        };
      }
      return { text: "好的。" };
    });
    app = await launch(box, model);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  const cards = () =>
    app
      .ev(
        `JSON.stringify([...document.querySelectorAll(".verify-card")].map((card) => ({ state: card.dataset.state, text: card.textContent })))`,
      )
      .then(JSON.parse);

  it("hands a failing test back to the agent and finishes once it passes", async () => {
    await app.say("写一个 add 函数", { approve: true });
    await app.settle();
    const shown = await cards();
    assert.deepEqual(
      shown.map((card) => card.state),
      ["retrying", "passed"],
      JSON.stringify(shown),
    );
    assert.match(shown[0].text, /npm run test/);
    assert.equal(
      await app.ev('document.querySelector(".task-result .verify-card").dataset.state'),
      "passed",
    );
    assert.equal(
      await app.ev('document.querySelector(".task-result .verify-row").dataset.status'),
      "passed",
    );
    assert.equal(readFileSync(join(box.workspace, "calc.js"), "utf8"), FIXED);
    assert.equal(handedBack.length, 1);
    assert.match(handedBack[0], /FAIL add: expected 4, got 0/);
    // The earlier round sits in the turn's folded work; its failing check's log unfolds in place.
    assert.match(
      await app.ev(`document.querySelector("details.work summary").textContent`),
      /自动验证 1 次未通过/,
    );
    await app.ev(`document.querySelector("details.work summary").click()`);
    await app.ev(`document.querySelector(".verify-card .verify-row summary").click()`);
    assert.match(
      await app.ev(
        `document.querySelector(".verify-card .verify-row[open] .tool-out")?.innerText ?? ""`,
      ),
      /FAIL add: expected 4, got 0/,
    );
    await app.shot("verify-passed");
  });

  it("stops at the round limit and says the checks still fail", async () => {
    fixes = false;
    handedBack.length = 0;
    assert.equal(
      await app.ev(`window.kaelvik.saveVerifySettings({ maxRounds: 1 }).then((p) => p ?? "ok")`),
      "ok",
    );
    await app.say("再写一遍 add", { approve: true });
    await app.settle();
    const shown = (await cards()).slice(2);
    assert.deepEqual(
      shown.map((card) => card.state),
      ["retrying", "failed"],
      JSON.stringify(shown),
    );
    assert.match(shown[1].text, /已自动修复 1 轮，验证仍未通过，已停下/);
    assert.equal(handedBack.length, 1);
    assert.equal(
      await app.ev(
        '[...document.querySelectorAll(".task-result .verify-card")].at(-1).dataset.state',
      ),
      "failed",
    );
  });

  it("is switched off from the composer with one click", async () => {
    await app.ev(`document.querySelector(".verify-toggle").click()`);
    await app.until(
      `document.querySelector(".verify-toggle").getAttribute("aria-pressed") === "false"`,
    );
    const before = (await cards()).length;
    fixes = true;
    await app.say("写一下 add", { approve: true });
    await app.settle();
    assert.equal((await cards()).length, before);
    assert.equal(
      await app.ev(
        '[...document.querySelectorAll(".task-result")].at(-1).querySelector("[data-verification]").dataset.verification',
      ),
      "unrecorded",
    );
    const stored = JSON.parse(readFileSync(join(box.data, "verify.json"), "utf8"));
    assert.equal(stored.enabled, false);
    assert.deepEqual(app.errors, []);
  });

  it("shows the rounds again when the conversation is reopened", async () => {
    await app.close();
    app = await launch(box, model);
    // The conversation on screen when the window closed comes back by itself, rounds included.
    await app.until(`document.querySelectorAll(".verify-card").length === 4`);
    assert.deepEqual(
      (await cards()).map((card) => card.state),
      ["retrying", "passed", "retrying", "failed"],
    );
  });
});
