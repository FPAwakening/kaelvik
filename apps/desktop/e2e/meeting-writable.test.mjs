import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { launch, sandbox, startModel, steps } from "./harness.mjs";

async function openMinutes(t) {
  const box = sandbox({ "README.md": "Refunds\n" });
  const git = (...args) => execFileSync("git", args, { cwd: box.workspace, stdio: "pipe" });
  const file = join(box.workspace, "refund.txt");
  const model = await startModel(
    steps(
      { text: "退款申请号唯一。" },
      { text: "重复回调不能重复退款。" },
      {
        text: JSON.stringify({
          summary: "按退款申请号去重。",
          tasks: [{ title: "记录防重规则", text: "写入 refund.txt", refs: [1] }],
        }),
      },
      { calls: [{ name: "file_write", arguments: { path: "refund.txt", content: "unique\n" } }] },
      { text: "已记录防重规则。" },
    ),
  );
  let app;
  const view = `window.kaelvik.meetingView(${JSON.stringify(box.workspace)})`;
  const act = ({ id = "", revision = 0 }, action) => {
    const request = { project: box.workspace, id, revision, ...action };
    return app.ev(`window.kaelvik.meeting(${JSON.stringify(request)})`);
  };
  const click = async (selector) => {
    const el = `document.querySelector('${selector}')`;
    await app.until(`${el}?.disabled === false`, 15000);
    await app.ev(`${el}.scrollIntoView({block:"nearest"})`);
    assert.equal(await app.hitAt(el), "self", selector);
    await app.click(el);
  };
  const task = `${view}.then(v => v.meetings[0].tasks[0])`;
  t.after(async () => {
    await app?.close();
    await model.close();
    box.dispose();
  });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("add", "README.md");
  git("-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "commit", "-qm", "start");
  app = await launch(box, model);
  await app.resize(1280, 860);
  await app.setApproval("auto");
  const { main } = await app.ev(view);
  const draft = await act(
    {},
    {
      type: "save",
      draft: {
        title: "退款防重",
        scene: "渠道会重复回调",
        host: main,
        seats: ["后端", "财务"].map((name, i) => ({
          id: `role${i}`,
          name,
          model: main,
          duty: "检查退款规则",
          output: "防重标准",
          locked: true,
        })),
        material: "",
        rounds: 2,
        budget: 60000,
        blind: true,
      },
    },
  );
  await act(draft, { type: "round" });
  await app.until(`${view}.then(v => v.meetings[0].status === "waiting")`, 15000);
  await act(await app.ev(`${view}.then(v => v.meetings[0])`), { type: "summary" });
  await app.until(`${view}.then(v => v.meetings[0].status === "finished")`, 15000);
  await click('[data-nav="meetings"]');
  await click('[data-meet="row"]');
  const setMode = async (value) => {
    const mode = 'document.querySelector("[data-meet=task-mode]")';
    await app.until(`!!${mode}`);
    await app.setValue(mode, value, "HTMLSelectElement");
    await app.until(`${mode}.value === ${JSON.stringify(value)}`);
  };
  return { app, file, model, click, task, setMode };
}

it("keeps a meeting writer's changes separate until manual review even in auto mode", async (t) => {
  const { app, file, click, task, setMode } = await openMinutes(t);
  await click('[data-meet="task-row"]');
  await setMode("write");
  await app.shot("meeting-writer");
  await click('[data-meet="task-dispatch"]');
  await app.until(`${task}.then(t => t.status !== "draft" && t.status !== "running")`, 30000);
  const pending = await app.ev(task);
  assert.equal(pending.status, "review", pending.result);
  assert.match(pending.result, /审阅独立工作树/);
  assert.equal(existsSync(file), false);
  await app.until(
    'document.querySelector(".meetings").innerText.includes("审阅独立工作树")',
    15000,
  );
  assert.equal(await app.ev('!!document.querySelector("[data-meet=task-accept]")'), false);
  await click('[data-meet="task-session"]');
  await click(".sa-row.ready .btn");
  await app.until('!!document.querySelector(".sa-diff .wt-file")');
  assert.match(await app.ev('document.querySelector(".sa-diff").innerText'), /refund\.txt/);
  assert.equal(existsSync(file), false);
  await click(".sa-row.ready .btn.primary");
  await app.until('!!document.querySelector(".sa-row.merged")');
  assert.equal(readFileSync(file, "utf8"), "unique\n");
  await app.until(`${task}.then(t => t.status === "done")`, 15000);
  const merged = await app.ev(task);
  assert.equal(merged.sessionId, pending.sessionId);
  assert.match(merged.result, /已由你合并到工作区/);
  assert.ok(!merged.accepted);
  assert.deepEqual(app.errors, []);
});

it("runs a meeting task once in a new worktree session and links back to its minutes", async (t) => {
  const { app, file, model, click, task, setMode } = await openMinutes(t);
  await click('[data-meet="task-row"]');
  await setMode("execute");
  await click(".meetings .mt-card > label.mt-check input");
  const before = model.requests.length;
  await click('[data-meet="task-dispatch"]');
  await app.until(`${task}.then(t => t.status !== "draft" && t.status !== "running")`, 30000);
  const done = await app.ev(task);
  assert.equal(done.status, "done", done.result);
  assert.equal(done.mode, "execute");
  assert.equal(done.branch, true);
  assert.match(done.result, /已记录防重规则/);
  await app.until('!!document.querySelector(".wt-bar")', 15000);
  const page = await app.ev("window.kaelvik.currentSession()");
  assert.equal(page.id, done.sessionId);
  const users = page.messages.filter((m) => m.role === "user" && !m.continuation);
  assert.equal(users.length, 1);
  assert.match(JSON.stringify(users[0].content), /记录防重规则/);
  const tree = await app.ev("window.kaelvik.worktree()");
  assert.equal(readFileSync(join(tree.path, "refund.txt"), "utf8"), "unique\n");
  assert.equal(existsSync(file), false);
  await click('[data-meet="return-meeting"]');
  const minutes = 'document.querySelector("[data-meet=minutes]")';
  await app.until(`!!${minutes}`, 15000);
  assert.equal(await app.ev(`${minutes}.textContent`), "按退款申请号去重。");
  await click('[data-meet="task-session"]');
  await app.until('!!document.querySelector(".wt-bar")', 15000);
  assert.equal((await app.ev("window.kaelvik.currentSession()")).id, done.sessionId);
  const turns = model.requests.slice(before);
  assert.deepEqual(
    turns.map((body) => body.messages.at(-1).role),
    ["user", "tool"],
  );
  assert.equal(existsSync(file), false);
  assert.deepEqual(app.errors, []);
});
