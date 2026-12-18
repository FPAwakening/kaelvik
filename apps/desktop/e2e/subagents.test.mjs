import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", ...args], {
    cwd,
    stdio: "pipe",
  });

const toolNames = (body) => (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name);
const isSubagent = (body) =>
  body.messages.some(
    (message) =>
      message.role === "system" &&
      String(message.content).includes("You are a subagent doing one task"),
  );
const taskOf = (body) => {
  const first = body.messages.find((message) => message.role === "user");
  return typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
};
const toolResults = (body) =>
  body.messages
    .filter((message) => message.role === "tool")
    .map((message) => String(message.content));
const lastIsTool = (body) => body.messages.at(-1)?.role === "tool";
const idsIn = (texts) => [...new Set(texts.join("\n").match(/sa-[0-9a-f]{8}/g) ?? [])];

/** A writable subagent's script: read the file named in its task, then write it, then report. */
function subagent(body) {
  const task = taskOf(body);
  const target = /FILE=(\S+)/.exec(task)?.[1] ?? "x.txt";
  const content = /CONTENT=(\S+)/.exec(task)?.[1] ?? "x";
  const results = toolResults(body);
  if (!lastIsTool(body)) {
    if (task.includes("EDIT"))
      return { calls: [{ name: "file_read", arguments: { path: target } }] };
    return {
      calls: [{ name: "file_write", arguments: { path: target, content: `${content}\n` } }],
    };
  }
  const tag = /^\[[^\]]*#([0-9a-f]{8})\]/.exec(results.at(-1) ?? "")?.[1];
  if (task.includes("EDIT") && results.length === 1 && tag !== undefined) {
    const old = readFileSync(join(globalThis.workspace, target), "utf8");
    return {
      calls: [
        {
          name: "file_write",
          arguments: { path: target, content: old.replace("two", content), tag },
        },
      ],
    };
  }
  return { text: `已完成：${target}` };
}

describe("writable subagents", () => {
  let box;
  let model;
  let app;
  /** What the main agent is asked to do next, by the test. */
  let plan = () => ({ text: "好的。" });
  before(async () => {
    box = sandbox({ "shared.txt": "one\ntwo\nthree\n", "keep.txt": "keep\n" });
    globalThis.workspace = box.workspace;
    git(box.workspace, "init", "-q");
    git(box.workspace, "config", "core.autocrlf", "false");
    git(box.workspace, "add", "-A");
    git(box.workspace, "commit", "-qm", "start");
    model = await startModel((body) => (isSubagent(body) ? subagent(body) : plan(body)));
    app = await launch(box, model);
    await app.setApproval("ask");
    await app.resize(1280, 860);
    await app.ev("window.confirm = () => true");
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  const audit = () =>
    readFileSync(join(box.data, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

  /** Answers every confirmation card until the run ends, and returns what the cards said. */
  async function answerAll(approve = () => true) {
    const cards = [];
    const idle = `!document.querySelector('.composer .send-btn[aria-label="停止"]')`;
    for (let n = 0; n < 20; n += 1) {
      await app.until(`!!document.querySelector(".gate:not(.plan)") || ${idle}`);
      const card = await app.card();
      if (card === "") break;
      cards.push(card);
      await app.answer(approve(card));
      await app.sleep(250);
    }
    await app.settle();
    return cards;
  }

  it("runs two side by side in worktrees of their own, asks for their writes by name, and merges both", async () => {
    plan = (body) => {
      if (!lastIsTool(body)) {
        return {
          calls: [
            {
              name: "delegate",
              arguments: { task: "FILE=one.txt CONTENT=first", title: "写 one" },
            },
            {
              name: "delegate",
              arguments: { task: "FILE=two.txt CONTENT=second", title: "写 two" },
            },
          ],
        };
      }
      const results = toolResults(body);
      if (results.length === 2) {
        return {
          calls: idsIn(results).map((id) => ({ name: "subagent_merge", arguments: { id } })),
        };
      }
      return { text: "都合并好了。" };
    };
    // The writable kind starts deferred; exact use activates it for the rest of the conversation.
    await app.say("把两件事分给子 agent", { wait: false });
    const cards = await answerAll();
    const mainRequests = model.requests.filter((body) => !isSubagent(body));
    assert.ok(!toolNames(mainRequests[0]).includes("delegate"), "delegate starts deferred");
    assert.ok(toolNames(mainRequests.at(-1)).includes("delegate"), "delegate is activated");
    // Two writes, each asked for as the subagent's, and one merge card per subagent.
    assert.equal(
      cards.filter((card) => card.includes("来自子 agent")).length,
      2,
      cards.join("\n---\n"),
    );
    assert.equal(
      cards.filter((card) => card.includes("合并子 agent")).length,
      2,
      cards.join("\n---\n"),
    );
    assert.equal(readFileSync(join(box.workspace, "one.txt"), "utf8"), "first\n");
    assert.equal(readFileSync(join(box.workspace, "two.txt"), "utf8"), "second\n");
    // A subagent is never offered delegation, merging, submitting or project memory.
    for (const body of model.requests.filter(isSubagent)) {
      const names = toolNames(body);
      assert.ok(!names.includes("delegate") && !names.includes("subagent_merge"));
      assert.ok(!names.includes("git_submit") && !names.includes("remember"));
    }
    await app.until(`document.querySelectorAll(".sa-row.merged").length === 2`);
    // The merged files are in the conversation's changes, each undoable like the agent's own edits.
    assert.match(await app.ev(`document.querySelector("#panel-toggle").textContent`), /改动\s*2/);
    const log = audit();
    const ids = [...new Set(log.filter((entry) => entry.agent).map((entry) => entry.agent))];
    assert.equal(ids.length, 2);
    for (const id of ids) {
      const theirs = log.filter((entry) => entry.agent === id);
      assert.ok(
        theirs.some((entry) => entry.tool === "file_write" && entry.decision === "approved"),
      );
      assert.ok(theirs.every((entry) => entry.project === "project"));
      const lifecycle = log
        .filter((entry) => entry.tool === "subagent" && entry.target === id)
        .map((entry) => entry.decision);
      assert.deepEqual(lifecycle, ["started", "finished", "merged"]);
    }
    await app.shot("subagents-merged");
  });

  it("keeps a clashing subagent's work apart, reports the clash, and discards it on request", async () => {
    plan = (body) =>
      lastIsTool(body)
        ? { text: "子 agent 改好了，等你决定。" }
        : {
            calls: [
              {
                name: "delegate",
                arguments: { task: "EDIT FILE=shared.txt CONTENT=sub", title: "改第二行" },
              },
            ],
          };
    await app.say("让子 agent 改 shared.txt 第二行", { wait: false });
    await answerAll();
    await app.until(`!!document.querySelector(".sa-row.ready")`);
    const id = await app.ev(`document.querySelector(".sa-row.ready").dataset.subagent`);
    // Its change is only in its worktree.
    assert.equal(readFileSync(join(box.workspace, "shared.txt"), "utf8"), "one\ntwo\nthree\n");
    // The diff shows from the row, with the existing worktree diff view.
    await app.ev(
      `[...document.querySelectorAll('.sa-row.ready .btn')].find((b) => b.textContent === "查看改动").click()`,
    );
    await app.until(`!!document.querySelector(".sa-diff .wt-file")`);
    assert.match(await app.ev(`document.querySelector(".sa-diff").innerText`), /shared\.txt/);
    await app.shot("subagents-diff");
    // Meanwhile the person changes the same line.
    writeFileSync(join(box.workspace, "shared.txt"), "one\nmine\nthree\n");
    await app.ev(
      `[...document.querySelectorAll('.sa-row.ready .btn')].find((b) => b.textContent === "合并到工作区").click()`,
    );
    await app.until(`!!document.querySelector(".sa-row.conflict")`);
    assert.equal(readFileSync(join(box.workspace, "shared.txt"), "utf8"), "one\nmine\nthree\n");
    const said = await app.ev(
      `[...document.querySelectorAll(".thread .notice")].at(-1)?.textContent ?? ""`,
    );
    assert.match(said, /冲突.*shared\.txt/);
    const tree = await app.ev(
      `document.querySelector(".sa-row.conflict .sa-message")?.title ?? ""`,
    );
    assert.match(tree, /shared\.txt/);
    await app.ev(
      `[...document.querySelectorAll('.sa-row.conflict .btn')].find((b) => b.textContent === "丢弃").click()`,
    );
    await app.until(`!!document.querySelector(".sa-row.discarded")`);
    const decisions = audit()
      .filter((entry) => entry.tool === "subagent" && entry.target === id)
      .map((entry) => entry.decision);
    assert.deepEqual(decisions, ["started", "finished", "conflict", "discarded"]);
    const worktrees = git(box.workspace, "worktree", "list").toString();
    assert.ok(!worktrees.includes(id), worktrees);
  });

  it("is not offered while planning, nor when switched off in settings", async () => {
    await app.ev(
      `[...document.querySelectorAll(".seg.mode button")].find((b) => b.textContent === "计划").click()`,
    );
    await app.sleep(300);
    plan = () => ({ text: "计划中。" });
    const before = model.requests.length;
    await app.say("先想想");
    assert.ok(!toolNames(model.requests[before]).includes("delegate"));
    await app.ev(
      `[...document.querySelectorAll(".seg.mode button")].find((b) => b.textContent === "执行" || b.textContent === "Agent").click()`,
    );
    await app.sleep(300);
    // Switched off: the read-only investigation stays, the writable kind goes.
    assert.equal(
      await app.ev("window.kaelvik.setSubagentPrefs({ writable: false }).then((p) => p.writable)"),
      false,
    );
    const next = model.requests.length;
    await app.say("再来");
    const names = toolNames(model.requests[next]);
    assert.ok(!names.includes("delegate"), names.join(","));
    assert.ok(!names.includes("explore"), "explore starts deferred");
    assert.ok(names.includes("tool_search"));
    await app.ev("window.kaelvik.setSubagentPrefs({ writable: true })");
    assert.ok(existsSync(join(box.data, "subagents.json")));
  });

  it("merges a finished subagent on its own while every confirmation is delegated", async () => {
    await app.setApproval("auto");
    try {
      plan = (body) => {
        if (!lastIsTool(body)) {
          return {
            calls: [
              {
                name: "delegate",
                arguments: { task: "FILE=auto.txt CONTENT=merged", title: "写 auto" },
              },
            ],
          };
        }
        return { text: "子 agent 已自动合并。" };
      };
      await app.say("让子 agent 写 auto.txt");
      await app.until(`!!document.querySelector(".sa-row.merged")`);
      assert.equal(readFileSync(join(box.workspace, "auto.txt"), "utf8"), "merged\n");
      const lifecycle = audit()
        .filter((entry) => entry.tool === "subagent")
        .map((entry) => entry.decision);
      assert.ok(lifecycle.includes("merged"), lifecycle.join(","));
    } finally {
      await app.setApproval("ask");
    }
  });
});
