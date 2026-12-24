import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { it } from "node:test";
import { fixtureRequestMetrics } from "./fixture-metrics.mjs";
import { launch, sandbox } from "./harness.mjs";

// A local SSE endpoint with exact usage and faults controlled by the test.
async function meteredModel(script) {
  const requests = [];
  const accounts = [];
  const server = createServer(async (request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "scripted" }, { id: "other" }] }));
      return;
    }
    const metrics = fixtureRequestMetrics(response);
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    accounts.push(
      request.headers.authorization === "Bearer e2e-key-not-a-secret"
        ? "default"
        : request.headers.authorization === "Bearer e2e-rotated-other-account"
          ? "rotated"
          : request.headers.authorization === "Bearer e2e-fixture-account-a"
            ? "account-a"
            : request.headers.authorization === "Bearer e2e-fixture-account-b"
              ? "account-b"
              : "other",
    );
    const turn = script(body, requests.length);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (data) => {
      if (!response.destroyed) {
        metrics.firstEvent();
        response.write(`data: ${JSON.stringify(data)}\n\n`);
      }
    };
    send({ choices: [{ delta: { content: turn.text ?? "Public answer" } }] });
    if (turn.control) {
      send({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  type: "function",
                  id: "control",
                  function: {
                    name: turn.control.name,
                    arguments: JSON.stringify(turn.control.arguments),
                  },
                },
              ],
            },
          },
        ],
      });
    }
    const finish = () => {
      if (response.destroyed) return;
      if (turn.disconnect) {
        response.destroy();
        return;
      }
      send({ choices: [{ delta: {}, finish_reason: turn.control ? "tool_calls" : "stop" }] });
      metrics.usage(turn.input ?? 100, turn.output ?? 10);
      send({
        choices: [],
        usage: { prompt_tokens: turn.input ?? 100, completion_tokens: turn.output ?? 10 },
      });
      response.end("data: [DONE]\n\n");
    };
    const timer = setTimeout(finish, turn.delay ?? 0);
    response.on("close", () => clearTimeout(timer));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests,
    accounts,
    url: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function setup(t, script, distinct = false) {
  const box = sandbox({ "README.md": "# Group resilience\n" });
  const model = await meteredModel(script);
  let app = await launch(box, model);
  t.after(async () => {
    await app?.close();
    await model.close();
    box.dispose();
  });
  const view = `window.kaelvik.groupView(${JSON.stringify(box.workspace)})`;
  const row = `${view}.then(v => v.groups[0])`;
  const get = () => app.ev(row);
  const act = async (action, base = undefined) => {
    const g = base ?? (await get());
    return app.ev(
      `window.kaelvik.group(${JSON.stringify({
        project: box.workspace,
        id: g?.id ?? "",
        revision: g?.revision ?? 0,
        ...action,
      })})`,
    );
  };
  const settle = () =>
    app.until(
      `${row}.then(g => g && !g.messages.some(m=>["queued","running"].includes(m.state)))`,
      30000,
    );
  const { main } = await app.ev(view);
  const saveProfiles = (includeOther) =>
    app.ev(`(async()=>{
    const current=await window.kaelvik.settings();
    const first=current.models.find(m=>m.id===${JSON.stringify(main)});
    const profiles=[{id:first.id,name:"Primary",baseUrl:first.baseUrl,model:first.model,apiKey:"",contextTokens:first.contextTokens}];
    if(${includeOther})profiles.push({name:"Alternative",baseUrl:first.baseUrl,model:"other",apiKey:"e2e-alternative",contextTokens:128000});
    const result=await window.kaelvik.saveSettings({models:profiles,roles:{main:first.id}});
    if(typeof result==="string")throw Error(result);
    return (await window.kaelvik.settings()).models.find(m=>m.model==="other")?.id;
  })()`);
  const alt = distinct ? await saveProfiles(true) : main;
  await act(
    {
      type: "create",
      draft: {
        title: "Resilience group",
        scene: "Bounded project collaboration",
        leader: "lead",
        members: [
          {
            id: "lead",
            name: "Coordinator",
            model: main,
            duty: "Summarize",
            capability: "discussion",
          },
          { id: "peer", name: "Reviewer", model: alt, duty: "Review evidence", capability: "read" },
        ],
      },
    },
    { id: "", revision: 0 },
  );
  assert.equal(model.requests.length, 0);
  const send = (text, targets = ["lead"]) => act({ type: "send", text, targets });
  const restart = async (crash = false, extraEnv = {}) => {
    if (crash) {
      const pid = app.pid;
      // This is only the isolated fixture process, never another user's app.
      if (process.platform === "win32")
        execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
      else process.kill(pid, "SIGKILL");
      await app.sleep(750);
    } else await app.close();
    app = undefined;
    app = await launch(box, model, extraEnv);
    const reopened = await app.ev(view);
    assert.equal(reopened.main, main, "environment-only model identity must survive restart");
    return app;
  };
  return { app: () => app, model, row, get, act, send, settle, restart, saveProfiles, box };
}

it("reserves a shared topic budget before parallel calls and records provider overage", async (t) => {
  const f = await setup(t, (_body, n) =>
    n === 1 ? { input: 55000, output: 1000 } : { input: 4400, output: 100, delay: 2500 },
  );
  await f.send("Establish topic usage");
  await f.settle();
  let g = await f.get();
  assert.equal(g.topics[0].tokens, 56000);
  assert.equal(g.messages.find((m) => m.sender === "lead")?.usage, 56000);
  assert.equal(f.model.requests.length, 1);
  await f.send("Both members, share the remaining budget", ["lead", "peer"]);
  const app = f.app();
  for (let tries = 0; tries < 60 && f.model.requests.length < 2; tries++) await app.sleep(50);
  assert.equal(f.model.requests.length, 2);
  g = await f.get();
  assert.equal(g.topics[0].tokens, 60000, "reservation must be persisted before the request");
  assert.equal(g.messages.filter((m) => m.state === "running").length, 1);
  await f.settle();
  g = await f.get();
  assert.equal(
    g.topics[0].tokens,
    60500,
    "actual billed usage may exceed prediction, and must be retained",
  );
  assert.equal(
    f.model.requests.length,
    2,
    "parallel dispatch cannot borrow already reserved budget",
  );
  assert.ok(
    g.messages.some((m) => m.state === "failed"),
    "other member is explicitly blocked",
  );
  await assert.rejects(f.send("No more budget"));
  assert.equal(f.model.requests.length, 2);
  await f.restart();
  assert.equal((await f.get()).topics[0].tokens, 60500);
  await assert.rejects(f.send("Still no budget after restart"));
  assert.equal(f.model.requests.length, 2);
  await f.act({ type: "budget", budget: 70000 });
  await f.send("Explicit budget increase");
  await f.settle();
  assert.equal(
    f.model.requests.length,
    3,
    JSON.stringify({
      snapshot: await f.get(),
      view: await f
        .app()
        .ev(
          `window.kaelvik.groupView(${JSON.stringify(f.box.workspace)}).then(v=>({models:v.models, main:v.main}))`,
        ),
    }),
  );
  assert.equal((await f.get()).topics[0].tokens, 65000);
  assert.deepEqual(f.app().errors, []);
});

it("does not fall back to another model when a member's selected profile disappears", async (t) => {
  const f = await setup(t, () => ({ text: "Distinct-model reply" }), true);
  await f.send("Confirm the explicit model", ["peer"]);
  await f.settle();
  assert.equal(f.model.requests.length, 1);
  assert.equal(f.model.requests[0].model, "other");
  const original = (await f.get()).members.find((m) => m.id === "peer").model;
  await f.saveProfiles(false);
  await f.send("The selected model is unavailable", ["peer"]);
  await f.settle();
  const group = await f.get();
  assert.equal(group.members.find((m) => m.id === "peer").model, original);
  const failed = group.messages.filter((m) => m.sender === "peer").at(-1);
  assert.equal(failed.state, "failed");
  assert.ok(failed.error);
  assert.equal(
    f.model.requests.length,
    1,
    "unavailable model must not silently invoke the main profile",
  );
  await f.send("Coordinator still available", ["lead"]);
  await f.settle();
  assert.equal(f.model.requests.length, 2);
  assert.equal(f.model.requests[1].model, "scripted");
  assert.deepEqual(f.app().errors, []);
});

it("does not replay disconnected controls or crashed in-flight requests after restart", async (t) => {
  const f = await setup(t, (body, n) => {
    const payload = JSON.parse(body.messages.find((m) => m.role === "user").content);
    const control = {
      name: "ask_member",
      arguments: { member: "peer", question: "A late request", source: payload.source.id },
    };
    if (n === 2) return { text: "Partial network reply", control, disconnect: true, delay: 200 };
    if (n === 4) return { text: "Pending reply before sudden exit", control, delay: 20000 };
    return { text: `Completed reply ${n}` };
  });
  await f.act({ type: "mode", mode: "auto" });
  await f.send("Preserve this completed result");
  await f.settle();
  const completed = (await f.get()).messages.find((m) => m.sender === "lead");
  assert.equal(completed.state, "done");
  await f.send("Disconnect before complete");
  await f.settle();
  let group = await f.get();
  const failed = group.messages.filter((m) => m.sender === "lead").at(-1);
  assert.equal(failed.state, "failed");
  assert.ok(failed.usage > 0, "an uncertain provider call keeps its reservation");
  assert.equal(
    group.messages.some((m) => m.sender === "peer"),
    false,
  );
  assert.equal(f.model.requests.length, 2);
  await f.restart();
  group = await f.get();
  assert.deepEqual(
    group.messages.find((m) => m.id === completed.id),
    completed,
  );
  assert.equal(group.messages.find((m) => m.id === failed.id).state, "failed");
  assert.equal(f.model.requests.length, 2);
  await f.act({ type: "retry", message: failed.id });
  await f.settle();
  assert.equal(
    f.model.requests.length,
    3,
    JSON.stringify({
      snapshot: await f.get(),
      view: await f
        .app()
        .ev(
          `window.kaelvik.groupView(${JSON.stringify(f.box.workspace)}).then(v=>({models:v.models, main:v.main}))`,
        ),
    }),
  );
  assert.ok(
    (await f.get()).messages.some((m) => m.state === "done" && m.text === "Completed reply 3"),
  );
  await f.send("Crash before model completion");
  const app = f.app();
  for (let tries = 0; tries < 100 && f.model.requests.length < 4; tries++) await app.sleep(50);
  assert.equal(f.model.requests.length, 4);
  group = await f.get();
  const inFlight = group.messages.find((m) => m.state === "running");
  assert.ok(inFlight);
  assert.ok(inFlight.usage > 0);
  const reserved = group.topics[0].tokens;
  await f.restart(true);
  group = await f.get();
  assert.equal(group.paused, true, "uncertain dispatch must reopen paused");
  assert.equal(group.messages.find((m) => m.id === inFlight.id).state, "interrupted");
  assert.equal(group.messages.find((m) => m.id === inFlight.id).usage, inFlight.usage);
  assert.equal(group.topics[0].tokens, reserved);
  assert.equal(f.model.requests.length, 4);
  await f.act({ type: "resume" });
  await f.app().sleep(500);
  assert.equal(f.model.requests.length, 4, "resuming must not replay an interrupted model request");
  assert.deepEqual(
    group.messages.find((m) => m.id === completed.id),
    completed,
  );
  assert.deepEqual(f.app().errors, []);
});

it("requires explicit member confirmation after credential rotation before sending any group data", async (t) => {
  const f = await setup(t, () => ({ text: "Authorized fixture reply" }));
  await f.send("Record a completed answer before settings change");
  await f.settle();
  const initial = await f.get();
  const finished = initial.messages.find((m) => m.sender === "lead");
  assert.equal(finished.state, "done");
  assert.deepEqual(f.model.accounts, ["default"]);
  await f.act({
    type: "task",
    draft: {
      member: "peer",
      mode: "read",
      title: "Review README",
      text: "Inspect README only",
      acceptance: "Read only",
      evidence: "",
      dependsOn: [],
    },
  });
  const approvedBeforeChange = (await f.get()).tasks[0];
  const targetExpr = `window.kaelvik.groupTarget(${JSON.stringify(f.box.workspace)},${JSON.stringify(initial.id)},${JSON.stringify(approvedBeforeChange.id)})`;
  const staleTarget = await f.app().ev(targetExpr);
  await f.restart(false, { KAELVIK_MODEL_API_KEY: "e2e-rotated-other-account" });
  const app = f.app();
  let g = await f.get();
  assert.ok(g.members.every((m) => m.needsRebind === true));
  assert.deepEqual(
    g.messages.find((m) => m.id === finished.id),
    finished,
  );
  assert.doesNotMatch(
    JSON.stringify(g),
    /"binding"|"apiKey"|e2e-rotated-other-account|e2e-key-not-a-secret/,
  );
  const previewExpr = `window.kaelvik.groupPreview(${JSON.stringify(f.box.workspace)},${JSON.stringify(g.id)},${JSON.stringify({ type: "send", text: "Do not dispatch", targets: ["lead"] })})`;
  await assert.rejects(app.ev(previewExpr));
  await f.send("Do not send old context to the new credential");
  await f.settle();
  g = await f.get();
  const blocked = g.messages.filter((m) => m.sender === "lead").at(-1);
  assert.equal(blocked.state, "failed");
  assert.ok(blocked.error);
  await assert.rejects(app.ev(targetExpr));
  await assert.rejects(
    f.act({ type: "approve", task: approvedBeforeChange.id, target: staleTarget }),
  );
  assert.equal((await f.get()).tasks[0].status, "draft");
  assert.deepEqual(
    f.model.accounts,
    ["default"],
    "credential change cannot dispatch old group data",
  );
  const draft = {
    title: g.title,
    scene: g.scene,
    leader: g.leader,
    members: g.members.map(({ id, name, duty, model, capability, locked }) => ({
      id,
      name,
      duty,
      model,
      capability,
      locked,
    })),
  };
  await f.act({ type: "edit", draft: { ...draft, title: "Renamed without reconfirming models" } });
  assert.ok((await f.get()).members.every((m) => m.needsRebind === true));
  await assert.rejects(app.ev(previewExpr));
  await app.resize(1440, 900);
  const el = (name) => `document.querySelector('[data-group="${name}"]')`;
  const press = async (query) => {
    await app.until(`!!${query} && !${query}.disabled`, 15000);
    await app.ev(`${query}.scrollIntoView({block:"nearest"})`);
    assert.equal(await app.hitAt(query), "self");
    await app.click(query);
  };
  await press(el("new"));
  await press(el("open"));
  await app.until('document.body.innerText.includes("需重新确认模型")');
  await app.shot("group-resilience-rebind-required");
  await press(
    '[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="管理成员")',
  );
  await app.until('document.querySelectorAll("[data-group=confirm-model]").length===2');
  await press('document.querySelectorAll("[data-group=confirm-model]")[0]');
  await press('document.querySelectorAll("[data-group=confirm-model]")[1]');
  await app.shot("group-resilience-rebind-confirm");
  await press(el("save"));
  await app.until(`${f.row}.then(g=>g.members.every(m=>m.needsRebind===false))`);
  await f.send("Start a new explicitly approved context");
  await f.settle();
  assert.deepEqual(f.model.accounts, ["default", "rotated"]);
  g = await f.get();
  assert.ok(g.members.every((m) => m.needsRebind === false));
  assert.doesNotMatch(
    JSON.stringify(g),
    /"binding"|"apiKey"|e2e-rotated-other-account|e2e-key-not-a-secret/,
  );
  assert.deepEqual(app.errors, []);
});

it("separately pins two profiles using the same model name and endpoint", async (t) => {
  const f = await setup(t, () => ({ text: "Isolated account reply" }));
  const app = f.app();
  const ids = await app.ev(`(async()=>{
    const current=await window.kaelvik.settings();
    const first=current.models[0];
    const saved=await window.kaelvik.saveSettings({
      models:[
        {id:first.id,name:"Same model A",baseUrl:first.baseUrl,model:first.model,apiKey:"e2e-fixture-account-a",contextTokens:first.contextTokens},
        {name:"Same model B",baseUrl:first.baseUrl,model:first.model,apiKey:"e2e-fixture-account-b",contextTokens:first.contextTokens},
      ],
      roles:{main:first.id}
    });
    if(typeof saved==="string")throw Error(saved);
    return (await window.kaelvik.settings()).models.map(m=>m.id);
  })()`);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  const g = await f.get();
  const members = g.members.map((m, i) => ({
    id: m.id,
    name: m.name,
    duty: m.duty,
    model: ids[i],
    capability: m.capability,
    locked: m.locked,
  }));
  await f.act({
    type: "edit",
    draft: { title: g.title, scene: g.scene, leader: g.leader, members },
    confirmedModels: ["lead", "peer"],
  });
  await f.send("Use the first selected profile", ["lead"]);
  await f.settle();
  await f.send("Use the second selected profile", ["peer"]);
  await f.settle();
  assert.deepEqual(f.model.accounts, ["account-a", "account-b"]);
  assert.equal(f.model.requests[0].model, f.model.requests[1].model);
  const group = await f.get();
  assert.equal(group.members[0].model, ids[0]);
  assert.equal(group.members[1].model, ids[1]);
  assert.doesNotMatch(JSON.stringify(group), /"binding"|"apiKey"|e2e-fixture-account-/);
  assert.deepEqual(app.errors, []);
});
