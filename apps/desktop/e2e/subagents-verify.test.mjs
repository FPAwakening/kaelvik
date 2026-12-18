import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

// A writable subagent checks its own work in its worktree (ADR 0065): its first
// attempt fails the project's test, the failure goes back to it (not to the
// conversation), it fixes it, and the row and the conversation see the outcome.
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", ...args], {
    cwd,
    stdio: "pipe",
  });
const isSubagent = (body) =>
  body.messages.some(
    (message) =>
      message.role === "system" &&
      String(message.content).includes("You are a subagent doing one task"),
  );
const text = (message) =>
  typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
const tagOf = (body) => {
  for (const message of [...body.messages].reverse()) {
    const match = text(message).match(/\[calc\.js#([0-9a-f]+)\]/);
    if (match !== null) return match[1];
  }
  return undefined;
};
const BROKEN = "module.exports = (a, b) => a - b;\n";
const FIXED = "module.exports = (a, b) => a + b;\n";

describe("writable subagents verify their own work", () => {
  let box;
  let model;
  let app;
  const handedBack = { subagent: 0, main: 0 };
  before(async () => {
    box = sandbox({
      "package.json": JSON.stringify({
        name: "calc",
        private: true,
        scripts: { test: "node test.cjs" },
      }),
      "test.cjs":
        'const fs = require("fs");\nif (fs.existsSync("calc.js")) { const add = require("./calc.js"); if (add(2, 2) !== 4) { console.error("FAIL add: expected 4, got " + add(2, 2)); process.exit(1); } }\nconsole.log("ok");\n',
    });
    git(box.workspace, "init", "-q");
    git(box.workspace, "config", "core.autocrlf", "false");
    git(box.workspace, "add", "-A");
    git(box.workspace, "commit", "-qm", "start");
    model = await startModel((body) => {
      const last = body.messages.at(-1);
      const failed = last?.role === "user" && text(last).includes("Automatic verification failed");
      if (isSubagent(body)) {
        if (failed) {
          handedBack.subagent += 1;
          return {
            calls: [
              {
                name: "file_write",
                arguments: { path: "calc.js", content: FIXED, tag: tagOf(body) },
              },
            ],
          };
        }
        if (last?.role === "tool") return { text: "calc.js 写好了。" };
        return { calls: [{ name: "file_write", arguments: { path: "calc.js", content: BROKEN } }] };
      }
      if (failed) handedBack.main += 1;
      if (last?.role === "tool") return { text: "子 agent 已完成，等你决定是否合并。" };
      return {
        calls: [
          { name: "delegate", arguments: { task: "写 calc.js 的 add 函数并跑测试", title: "add" } },
        ],
      };
    });
    app = await launch(box, model);
    // Ask mode: a verified subagent waits for the person's merge, it does not merge itself.
    await app.setApproval("ask");
    await app.resize(1280, 860);
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("fixes a failing check inside its worktree and shows that it passed", async () => {
    await app.say("交给子 agent 写 add", { approve: true });
    await app.settle();
    await app.until(`!!document.querySelector(".sa-row.ready .sa-verify")`);
    assert.equal(
      await app.ev(`document.querySelector(".sa-row.ready .sa-verify").dataset.verify`),
      "passed",
    );
    assert.match(
      await app.ev(`document.querySelector(".sa-row.ready .sa-verify").textContent`),
      /验证通过/,
    );
    // The failure went back to the subagent, never to the conversation; the workspace is untouched.
    assert.equal(handedBack.subagent, 1);
    assert.equal(handedBack.main, 0);
    assert.throws(() => readFileSync(join(box.workspace, "calc.js"), "utf8"));
    const told = model.requests
      .filter((body) => !isSubagent(body))
      .flatMap((body) => body.messages)
      .filter((message) => message.role === "tool")
      .map(text)
      .join("\n");
    assert.match(told, /PASSED on check 2 after 1 fix round/);
    const log = readFileSync(join(box.data, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const id = await app.ev(`document.querySelector(".sa-row.ready").dataset.subagent`);
    const checks = log.filter((entry) => entry.agent === id && entry.tool === "verify");
    assert.deepEqual(
      checks.map((entry) => entry.decision),
      ["failed", "passed"],
      JSON.stringify(checks),
    );
    await app.shot("subagents-verified");
  });
});
