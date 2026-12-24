import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

async function fixture(t, respond) {
  const box = sandbox({ "README.md": "# Example project\n" });
  const model = await startModel(respond);
  let app;
  t.after(async () => {
    await app?.close();
    await model.close();
    box.dispose();
  });
  const run = (...args) =>
    execFileSync("git", args, {
      cwd: box.workspace,
      stdio: "pipe",
    });
  run("init", "-q");
  run("add", "README.md");
  run("-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "commit", "-qm", "initial");
  const restart = async () => {
    await app?.close();
    app = await launch(box, model);
    return app;
  };
  await restart();
  const view = `window.kaelvik.groupView(${JSON.stringify(box.workspace)})`;
  const first = `${view}.then(v => v.groups[0])`;
  const get = () => app.ev(first);
  const act = async (action, base = undefined) => {
    const g = base ?? (await get());
    const request = {
      project: box.workspace,
      id: g?.id ?? "",
      revision: g?.revision ?? 0,
      ...action,
    };
    return app.ev(`window.kaelvik.group(${JSON.stringify(request)})`);
  };
  const settle = () =>
    app.until(
      `${first}.then(g => g && !g.messages.some(m => ["queued", "running"].includes(m.state)))`,
      30000,
    );
  const { main } = await app.ev(view);
  const draft = {
    title: "Project group",
    scene: "Improve the project",
    leader: "lead",
    members: [
      {
        id: "lead",
        model: main,
        name: "Coordinator",
        duty: "Review requirements",
        capability: "discussion",
      },
      {
        id: "writer",
        model: main,
        name: "Developer",
        duty: "Implement and test only approved tasks",
        capability: "write",
      },
    ],
  };
  const group = await act({ type: "create", draft }, { id: "", revision: 0 });
  assert.equal(model.requests.length, 0, "creating a group may not send a business prompt");
  assert.equal(group.members.length, 2);
  return {
    box,
    model,
    get,
    act,
    settle,
    restart,
    app: () => app,
    target: async (task) => {
      const group = await get();
      return app.ev(
        `window.kaelvik.groupTarget(${JSON.stringify(box.workspace)},${JSON.stringify(group.id)},${JSON.stringify(task)})`,
      );
    },
  };
}

it("routes only explicit recipients, keeps identities independent, and restores history", async (t) => {
  const f = await fixture(t, (_body, n) => ({
    text: n === 1 ? "First reply @all @Coordinator" : "Independently reviewed",
  }));
  const app = f.app();
  await f.act({
    type: "send",
    text: "Inspect @Coordinator, literal text only",
    targets: ["writer"],
  });
  await f.settle();
  assert.equal(f.model.requests.length, 1);
  let group = await f.get();
  assert.equal(group.messages.filter((m) => m.sender === "writer" && m.state === "done").length, 1);
  assert.equal(group.messages.filter((m) => m.sender === "lead").length, 0);
  assert.equal(f.model.requests[0].tools?.length ?? 0, 0);
  assert.match(JSON.stringify(f.model.requests[0].messages), /Developer|Implement and test/);
  await f.act({ type: "send", text: "Default recipient", targets: [] });
  await f.settle();
  assert.equal(f.model.requests.length, 2);
  group = await f.get();
  assert.equal(group.messages.filter((m) => m.sender === "lead" && m.state === "done").length, 1);
  assert.equal(f.model.requests[0].model, f.model.requests[1].model);
  assert.match(JSON.stringify(f.model.requests[1].messages), /Coordinator|Review requirements/);
  await f.act({ type: "mode", mode: "discussion" });
  await f.act({ type: "send", text: "Discuss only", targets: ["lead", "writer"] });
  await f.settle();
  assert.equal(f.model.requests.length, 4);
  assert.ok(f.model.requests.slice(2).every((r) => !r.tools?.length));
  const source = (await f.get()).messages.find((m) => m.sender === "lead" && m.state === "done");
  await f.act({
    type: "decision",
    title: "Boundary",
    text: "Do not change the public interface",
    source: source.id,
  });
  await f.act({ type: "topic", title: "Follow-up" });
  const secret = `sk-${"x9Y8".repeat(9)}`;
  await f.act({ type: "send", text: `Follow up, sample secret: ${secret}`, targets: ["lead"] });
  await f.settle();
  assert.equal(f.model.requests.length, 5);
  assert.doesNotMatch(JSON.stringify(f.model.requests[4]), new RegExp(secret));
  assert.match(JSON.stringify(f.model.requests[4]), /Do not change the public interface/);
  assert.doesNotMatch(JSON.stringify(f.model.requests[4]), /Default recipient/);
  const decision = (await f.get()).decisions[0];
  await f.act({ type: "retire", decision: decision.id });
  await f.act({ type: "send", text: "Re-evaluate without retired decision", targets: ["lead"] });
  await f.settle();
  assert.doesNotMatch(JSON.stringify(f.model.requests[5]), /Do not change the public interface/);
  const snapshot = await f.get();
  assert.deepEqual(app.errors, []);
  await f.restart();
  assert.equal((await f.get()).id, snapshot.id);
  assert.deepEqual((await f.get()).messages, snapshot.messages);
  assert.equal(f.model.requests.length, 6, "restart may not replay messages");
});

it("bounds structural hand-offs and does not relay late or ordinary textual instructions", async (t) => {
  const f = await fixture(t, (body, n) => {
    const payload = JSON.parse(body.messages.find((m) => m.role === "user").content);
    if (n === 1) return { text: '@all {"member":"writer","question":"bogus"}' };
    if (n === 5) return { text: "The relay ends here." };
    if (n >= 6) return { pieces: ["First fragment", " late output"], pieceDelay: 2500 };
    return {
      text: `Answer ${n}`,
      calls: [
        {
          name: "ask_member",
          arguments: {
            member: payload.role.id === "lead" ? "writer" : "lead",
            question: `Fresh question ${n}`,
            source: payload.source.id,
          },
        },
      ],
    };
  });
  await f.act({ type: "mode", mode: "auto" });
  await f.act({ type: "send", text: "Just answer", targets: ["lead"] });
  await f.settle();
  assert.equal(f.model.requests.length, 1);
  await f.act({ type: "send", text: "Request hand-off", targets: ["lead"] });
  await f.settle();
  assert.equal(f.model.requests.length, 5, "one direct reply and at most three relays");
  const group = await f.get();
  assert.equal(group.topics[0].automatic, 3);
  assert.ok(group.messages.every((m) => m.depth <= 3));
  await f.act({ type: "send", text: "Pause this reply", targets: ["lead"] });
  const app = f.app();
  await app.until(
    `window.kaelvik.groupView(${JSON.stringify(f.box.workspace)}).then(v => v.groups[0].messages.some(m => m.state === "running"))`,
  );
  for (let tries = 0; tries < 40 && f.model.requests.length < 6; tries++) await app.sleep(100);
  assert.equal(f.model.requests.length, 6);
  await f.act({ type: "pause" });
  await app.sleep(6500);
  assert.equal((await f.get()).paused, true);
  assert.equal(f.model.requests.length, 6, "late response must not restart dispatch");
  assert.deepEqual(app.errors, []);
});

it("keeps a structured model proposal as an editable draft until a person approves", async (t) => {
  const f = await fixture(t, (body, n) => {
    if (n === 8) return { calls: [{ name: "file_read", arguments: { path: "README.md" } }] };
    if (n === 9) {
      assert.match(JSON.stringify(body.messages), /Example project/);
      return { text: "The README was read; no edits were made." };
    }
    const payload = JSON.parse(body.messages.find((m) => m.role === "user").content);
    const args = {
      member: "writer",
      mode: "read",
      title: "Proposed review",
      text: "Inspect README only",
      acceptance: "Return evidence; do not edit",
      source: payload.source.id,
    };
    const call = (overrides = {}) => ({
      name: "propose_task",
      arguments: { ...args, ...overrides },
    });
    if (n === 1) {
      assert.ok(!body.tools?.length, "manual mode offers no controls");
      return { text: "Unauthorized proposal", calls: [call()] };
    }
    if (n === 2) return { text: JSON.stringify(call()) };
    if (n === 3) return { text: "Invalid source", calls: [call({ source: "wrong" })] };
    if (n === 4)
      return {
        text: "Unauthorized write recipient",
        calls: [call({ member: "lead", mode: "write" })],
      };
    if (n === 5)
      return {
        text: "Conflicting group controls",
        calls: [
          call(),
          {
            name: "ask_member",
            arguments: { member: "writer", question: "Conflicting relay", source: args.source },
          },
        ],
      };
    if (n === 6) return { pieces: ["A draft may arrive late."], pieceDelay: 3000, calls: [call()] };
    assert.equal(n, 7);
    assert.ok(body.tools?.some((tool) => tool.function?.name === "propose_task"));
    return { text: "I suggest examining the README.", calls: [call()] };
  });
  const app = f.app();
  await app.setApproval("auto");
  const send = () => f.act({ type: "send", text: "Consider a review", targets: ["lead"] });
  await send();
  await f.settle();
  assert.equal((await f.get()).tasks.length, 0);
  assert.equal(f.model.requests.length, 1);
  await f.act({ type: "mode", mode: "auto" });
  for (let n = 2; n <= 5; n++) {
    await send();
    await f.settle();
    assert.equal((await f.get()).tasks.length, 0, `invalid proposal ${n}`);
    assert.equal(f.model.requests.length, n, "no hand-off or execution may be launched");
  }
  await send();
  for (let tries = 0; tries < 50 && f.model.requests.length < 6; tries++) await app.sleep(100);
  assert.equal(f.model.requests.length, 6);
  await f.act({ type: "pause" });
  await app.sleep(3500);
  assert.equal((await f.get()).tasks.length, 0, "a canceled response cannot create a draft");
  await f.act({ type: "resume" });
  await send();
  await f.settle();
  let group = await f.get();
  assert.equal(group.tasks.length, 1);
  const proposed = group.tasks[0];
  assert.equal(proposed.status, "draft");
  assert.equal(proposed.member, "writer");
  assert.equal(proposed.mode, "read");
  assert.equal(proposed.proposedBy, "lead");
  assert.equal(proposed.topic, group.topic);
  assert.equal(group.messages.find((m) => m.id === proposed.source)?.sender, "lead");
  assert.equal(group.messages.find((m) => m.id === proposed.source)?.state, "done");
  assert.equal(proposed.sessionId, undefined);
  assert.equal(proposed.target, undefined);
  assert.equal(f.model.requests.length, 7, "a suggestion never starts a real task");
  await app.resize(1440, 900);
  const el = (name) => `document.querySelector('[data-group="${name}"]')`;
  const press = async (name) => {
    const q = el(name);
    await app.until(`!!${q} && !${q}.disabled`, 15000);
    await app.ev(`${q}.scrollIntoView({block:"nearest"})`);
    assert.equal(await app.hitAt(q), "self", name);
    await app.click(q);
  };
  await press("new");
  await press("open");
  await app.until(`!!${el("task-edit")}`);
  assert.match(await app.ev(`${el("proposal-source")}.textContent`), /Coordinator/);
  await app.shot("desktop-group-proposal");
  await press("task-edit");
  await app.setValue(el("task-title"), "Human-reviewed proposal");
  await app.setValue(el("task-text"), "Inspect README; no writes permitted", "HTMLTextAreaElement");
  await press("task-save");
  await app.until(
    `window.kaelvik.groupView(${JSON.stringify(f.box.workspace)}).then(v => v.groups[0].tasks[0].title === "Human-reviewed proposal")`,
  );
  group = await f.get();
  assert.equal(group.tasks.length, 1);
  assert.equal(group.tasks[0].id, proposed.id);
  assert.equal(group.tasks[0].status, "draft");
  assert.equal(group.tasks[0].proposedBy, "lead");
  assert.equal(f.model.requests.length, 7);
  await press("task-approve");
  await app.until(`!!${el("approve")}`);
  assert.match(await app.ev(`${el("approval-proposal")}.textContent`), /Coordinator/);
  assert.equal(f.model.requests.length, 7, "preview is not authorization");
  await app.shot("desktop-group-proposal-approval");
  await press("approve");
  await app.until(
    `window.kaelvik.groupView(${JSON.stringify(f.box.workspace)}).then(v => v.groups[0].tasks[0].status === "done")`,
    30000,
  );
  group = await f.get();
  assert.equal(group.tasks.length, 1);
  assert.ok(group.tasks[0].sessionId);
  assert.equal(f.model.requests.length, 9);
  assert.match(JSON.stringify(f.model.requests[7].messages), /no writes permitted/);
  assert.equal(readFileSync(join(f.box.workspace, "README.md"), "utf8"), "# Example project\n");
  assert.deepEqual(app.errors, []);
  await f.restart();
  assert.equal((await f.get()).tasks[0].status, "done");
  assert.equal(f.model.requests.length, 9, "restart may not replay the approved read");
});

async function otherWindow(app, path) {
  const pages = async () =>
    (await (await fetch(`http://127.0.0.1:${app.port}/json`)).json()).filter(
      (p) => p.type === "page",
    );
  const before = new Set((await pages()).map((p) => p.id));
  await app.ev(`window.kaelvik.spawnProject(${JSON.stringify(path)})`);
  let target;
  for (let tries = 0; tries < 100 && !target; tries++) {
    target = (await pages()).find((p) => !before.has(p.id));
    if (!target) await app.sleep(100);
  }
  assert.ok(target, "second window created");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let sequence = 0;
  const awaiting = new Map();
  socket.onmessage = ({ data }) => {
    const reply = JSON.parse(data);
    if (awaiting.has(reply.id)) {
      awaiting.get(reply.id)(reply);
      awaiting.delete(reply.id);
    }
  };
  const ev = async (expression) => {
    const id = ++sequence;
    const sent = new Promise((resolve) => awaiting.set(id, resolve));
    socket.send(
      JSON.stringify({
        id,
        method: "Runtime.evaluate",
        params: { expression, returnByValue: true, awaitPromise: true },
      }),
    );
    const reply = await sent;
    if (reply.result?.exceptionDetails)
      throw new Error(reply.result.exceptionDetails.exception?.description ?? "page error");
    return reply.result?.result?.value;
  };
  for (let tries = 0; tries < 100; tries++) {
    if (await ev("!!window.kaelvik").catch(() => false)) return { ev, close: () => socket.close() };
    await app.sleep(100);
  }
  socket.close();
  throw new Error("second window not ready");
}

it("requires an explicit approval and accepts the same revision no more than once", async (t) => {
  const f = await fixture(t, (_body, index) =>
    index === 1
      ? {
          calls: [
            { name: "file_write", arguments: { path: "approved.txt", content: "approved\n" } },
          ],
        }
      : { text: "Work completed" },
  );
  const app = f.app();
  await app.setApproval("auto");
  const write = join(f.box.workspace, "approved.txt");
  const taskDraft = (title, mode, dependsOn = []) => ({
    member: "writer",
    title,
    mode,
    text: "Write approved.txt with the agreed content",
    acceptance: "Only approved.txt changes",
    evidence: "",
    dependsOn,
  });
  await f.act({ type: "task", draft: taskDraft("Approved change", "write") });
  const task = (await f.get()).tasks[0];
  await f.act({ type: "task", draft: taskDraft("Independent review", "read", [task.id]) });
  assert.equal(f.model.requests.length, 0);
  assert.equal(existsSync(write), false);
  const target = await f.target(task.id);
  assert.equal(target.available, true);
  const base = await f.get();
  const approval = { type: "approve", task: task.id, target };
  const other = join(f.box.workspace, "..", "second");
  mkdirSync(other);
  const second = await otherWindow(app, other);
  try {
    await assert.rejects(second.ev(`window.kaelvik.groupView(${JSON.stringify(f.box.workspace)})`));
    await assert.rejects(
      second.ev(
        `window.kaelvik.group(${JSON.stringify({
          ...approval,
          project: f.box.workspace,
          id: base.id,
          revision: base.revision,
        })})`,
      ),
    );
  } finally {
    second.close();
  }
  const results = await Promise.allSettled([f.act(approval, base), f.act(approval, base)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  await app.until(
    `window.kaelvik.groupView(${JSON.stringify(f.box.workspace)}).then(v => v.groups[0].tasks[0].status === "review")`,
    45000,
  );
  const group = await f.get();
  assert.equal(group.tasks[1].status, "draft");
  assert.equal(existsSync(write), false, "worktree may not merge itself");
  assert.equal(group.tasks[0].sessionId.length > 0, true);
  assert.equal(f.model.requests.length, 2, "duplicate approval must not launch another tool run");
  assert.equal(existsSync(write) ? readFileSync(write, "utf8") : "", "");
  await app.resize(1440, 900);
  const press = async (selector) => {
    const query = `document.querySelector(${JSON.stringify(selector)})`;
    await app.until(`!!${query} && !${query}.disabled`);
    await app.ev(`${query}.scrollIntoView({block:"nearest"})`);
    assert.equal(await app.hitAt(query), "self", selector);
    await app.click(query);
  };
  await press('[data-group="new"]');
  await press('[data-group="open"]');
  await app.shot("desktop-group-review");
  await press('[data-group="task-session"]');
  await press(".sa-row.ready .btn");
  await app.until('!!document.querySelector(".sa-diff .wt-file")');
  assert.match(await app.ev('document.querySelector(".sa-diff").innerText'), /approved\.txt/);
  assert.equal(existsSync(write), false);
  await app.shot("desktop-group-isolated-diff");
  await press(".sa-row.ready .btn.primary");
  await app.until('!!document.querySelector(".sa-row.merged")');
  assert.equal(readFileSync(write, "utf8"), "approved\n");
  await app.until(
    `window.kaelvik.groupView(${JSON.stringify(f.box.workspace)}).then(v => v.groups[0].tasks[0].status === "done")`,
  );
  assert.equal((await f.get()).tasks[1].status, "draft");
  await f.act({ type: "accept", task: task.id });
  assert.equal((await f.get()).tasks[1].status, "draft");
  assert.equal(
    f.model.requests.length,
    2,
    "accepting an outcome must not authorize dependent work",
  );
  const merged = (await f.get()).tasks[0];
  assert.match(merged.resultVersion, /^[0-9a-f]{64}$/);
  const downstream = (await f.get()).tasks[1];
  const approvedVersion = await f.target(downstream.id);
  assert.equal(approvedVersion.workspaceVersion, merged.resultVersion);
  assert.equal(f.model.requests.length, 2, "dependency target preview never dispatches");
  assert.deepEqual(app.errors, []);
});
it("creates a real group through the desktop and can send in the small viewport", async (t) => {
  const box = sandbox();
  const model = await startModel(() => ({
    text: "Review the request before making any project changes.",
  }));
  const app = await launch(box, model);
  t.after(async () => {
    await app.close();
    await model.close();
    box.dispose();
  });
  const el = (name, suffix = "") => `document.querySelector('[data-group="${name}"]${suffix}')`;
  const press = async (query) => {
    await app.until(`!!${query} && !${query}.disabled`, 15000);
    await app.ev(`${query}.scrollIntoView({block:"nearest"})`);
    assert.equal(await app.hitAt(query), "self", query);
    await app.click(query);
  };
  await app.resize(1280, 860);
  await press(el("new"));
  await press(el("create"));
  await app.until(`!!${el("title")}`);
  await app.setValue(el("title"), "Product engineering");
  await app.setValue(el("scene"), "Test", "HTMLTextAreaElement");
  await press(el("recommend"));
  await app.until(`${el("recommend")}.disabled === false`);
  assert.equal(model.requests.length, 0, "short descriptions use the editable local template");
  await app.setValue(
    'document.querySelectorAll("[data-group=capability]")[1]',
    "read",
    "HTMLSelectElement",
  );
  await app.shot("desktop-group-create");
  await press(el("save"));
  await app.until(`!!${el("composer")}`, 15000);
  await app.resize(640, 480);
  await app.sleep(250);
  await press(el("members"));
  await app.shot("desktop-group-small-members");
  await app.key("Escape");
  await app.sleep(150);
  assert.equal(await app.hitAt(el("composer")), "self");
  await press(el("mention"));
  await press(el("target"));
  await app.setValue(el("composer"), "Check the request", "HTMLTextAreaElement");
  await press(el("preview"));
  await app.until('!!document.querySelector("dialog[open]")');
  assert.equal(model.requests.length, 0, "outbound preview may not count as a model call");
  await app.shot("desktop-group-small-preview");
  await app.key("Escape");
  await app.shot("desktop-group-small-compose");
  await press(el("send"));
  await app.until(
    'document.body.innerText.includes("Review the request before making any project changes.")',
    15000,
  );
  assert.equal(model.requests.length, 1);
  await app.shot("desktop-group-small-chat");
  await app.setValue(el("composer"), "Request one answer from each member", "HTMLTextAreaElement");
  await press(el("mention"));
  await press(el("all"));
  await app.shot("desktop-group-small-all");
  assert.equal(model.requests.length, 1, "everyone must be confirmed");
  await press(el("confirm-all"));
  await app.until('document.querySelectorAll("[data-group=message][data-state=done]").length >= 5');
  assert.equal(model.requests.length, 3);
  await press(el("task-create"));
  await app.setValue(el("task-title"), "Review current design");
  await app.setValue(el("task-text"), "Check evidence in read-only mode", "HTMLTextAreaElement");
  await app.shot("desktop-group-small-task");
  await press(el("task-save"));
  await press(el("members"));
  await press(el("task-approve"));
  await app.until(`!!${el("approve")}`);
  assert.equal(await app.hitAt(el("approve")), "self");
  assert.equal(model.requests.length, 3, "previewing approval must not execute");
  await app.shot("desktop-group-small-approval");
  await app.key("Escape");
  await app.key("Escape");
  await app.resize(1440, 900);
  await app.sleep(250);
  await app.shot("desktop-group-chat");
  await app.click('document.querySelector("button[title=外观]")');
  const option = (label) =>
    `[...document.querySelectorAll(".pop.on .opt")].find((b)=>b.textContent===${JSON.stringify(label)})`;
  await app.until(`!!${option("浅色")}`);
  await app.click(option("浅色"));
  await app.until('document.documentElement.dataset.mode === "light"');
  for (const [language, label, close] of [
    ["English", "Groups", "Close"],
    ["日本語", "グループチャット", "閉じる"],
    ["한국어", "그룹 채팅", "닫기"],
  ]) {
    await app.click(option(language));
    await app.until(`${el("new")}?.innerText.includes(${JSON.stringify(label)})`);
    assert.equal(await app.ev(`${el("composer")}.disabled`), false);
    if (language === "English") {
      await app.click(
        `[...document.querySelectorAll(".pop.on .btn")].find(b=>b.textContent===${JSON.stringify(close)})`,
      );
      await app.shot("desktop-group-light-en");
      await app.click('document.querySelector("button[title=Appearance]")');
      await app.until(`!!${option("日本語")}`);
    }
  }
  await app.click(option("简体中文"));
  await app.until(`${el("new")}?.innerText.includes("群聊")`);
  await app.click('[...document.querySelectorAll(".pop.on .btn")].find(b=>b.textContent==="关闭")');
  await app.shot("desktop-group-light-zh");
  assert.deepEqual(app.errors, []);
});

it("read, plan, and isolated execution use actual sessions with fresh approval", async (t) => {
  const f = await fixture(t, (body, n) => {
    if (n === 1) return { calls: [{ name: "file_read", arguments: { path: "README.md" } }] };
    if (n === 2) {
      assert.match(JSON.stringify(body.messages), /Example project/);
      return { text: "Read the README; no edits made." };
    }
    if (n === 3) return { text: "1. Inspect README\n2. Propose a separate change." };
    if (n === 4)
      return {
        calls: [{ name: "file_write", arguments: { path: "isolated.txt", content: "isolated\n" } }],
      };
    if (n === 5) return { text: "Isolated change is ready for review." };
    return { delay: 5000, text: "Stopped review must not create changes." };
  });
  const app = f.app();
  await app.setApproval("auto");
  const draft = (mode, title) => ({
    member: "writer",
    mode,
    title,
    text: "Inspect project evidence and check the requested scope",
    acceptance: "No unauthorized edits",
    evidence: "",
    dependsOn: [],
  });
  const create = async (mode, title) => {
    await f.act({ type: "task", draft: draft(mode, title) });
    return (await f.get()).tasks.at(-1);
  };
  const approve = async (task, target) =>
    f.act({
      type: "approve",
      task: task.id,
      target: target ?? (await f.target(task.id)),
    });
  const wait = async (task, states) => {
    await app.until(
      `window.kaelvik.groupView(${JSON.stringify(f.box.workspace)}).then(v => ${JSON.stringify(states)}.includes(v.groups[0].tasks.find(t=>t.id===${JSON.stringify(task.id)}).status))`,
      30000,
    );
    return (await f.get()).tasks.find((t) => t.id === task.id);
  };
  const read = await create("read", "Read project");
  await approve(read);
  const readDone = await wait(read, ["done"]);
  assert.ok(readDone.sessionId);
  assert.match(readDone.result, /README/);
  assert.equal(f.model.requests.length, 2);
  const plan = await create("plan", "Plan only");
  await approve(plan);
  await app.until(
    `window.kaelvik.groupView(${JSON.stringify(f.box.workspace)}).then(v => !!v.groups[0].tasks.find(t=>t.id===${JSON.stringify(plan.id)}).sessionId)`,
  );
  for (let tries = 0; tries < 100 && f.model.requests.length < 3; tries++) await app.sleep(100);
  assert.equal(f.model.requests.length, 3);
  assert.ok(!f.model.requests[2].tools?.some((tool) => tool.function?.name === "file_write"));
  // The scripted plan responds immediately. Wait for its completed record
  // rather than issuing a stale stop between its running and done revisions.
  // The cancellable request at the end of this test separately covers stop.
  const planState = await wait(plan, ["done"]);
  assert.ok(planState.sessionId);
  assert.equal(existsSync(join(f.box.workspace, "isolated.txt")), false);
  const execute = await create("execute", "Execute isolated");
  const stale = await f.target(execute.id);
  execFileSync(
    "git",
    [
      "-c",
      "user.name=e2e",
      "-c",
      "user.email=e2e@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "new baseline",
    ],
    { cwd: f.box.workspace, stdio: "pipe" },
  );
  await assert.rejects(approve(execute, stale));
  assert.equal(f.model.requests.length, 3);
  await approve(execute);
  const ready = await wait(execute, ["review"]);
  assert.ok(ready.sessionId);
  assert.equal(existsSync(join(f.box.workspace, "isolated.txt")), false);
  assert.equal(f.model.requests.length, 5);
  const stop = await create("read", "Cancel review");
  await approve(stop);
  for (let tries = 0; tries < 100 && f.model.requests.length < 6; tries++) await app.sleep(100);
  assert.equal(f.model.requests.length, 6);
  await f.act({ type: "stopTask", task: stop.id });
  const stopped = await wait(stop, ["failed", "unknown"]);
  assert.ok(stopped.sessionId);
  await app.ev(`window.kaelvik.openSession(${JSON.stringify(ready.sessionId)})`);
  const tree = await app.ev("window.kaelvik.worktree()");
  assert.equal(readFileSync(join(tree.path, "isolated.txt"), "utf8"), "isolated\n");
  execFileSync(
    "git",
    [
      "-c",
      "user.name=e2e",
      "-c",
      "user.email=e2e@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "changed before review",
    ],
    { cwd: f.box.workspace, stdio: "pipe" },
  );
  const application = await app.ev("window.kaelvik.applyWorktree()");
  assert.equal(application.ok, false, "the prior review cannot be applied to a changed baseline");
  assert.equal(existsSync(join(f.box.workspace, "isolated.txt")), false);
  assert.deepEqual(app.errors, []);
});
