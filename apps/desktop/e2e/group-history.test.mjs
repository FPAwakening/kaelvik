import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

it("searches all topic history with safe read-only context, pagination, and archived storage", async (t) => {
  const box = sandbox({ "README.md": "# Project\n" });
  const model = await startModel(() => ({ text: "history needle reply" }));
  let app = await launch(box, model);
  t.after(async () => {
    await app.close();
    await model.close();
    box.dispose();
  });
  const project = JSON.stringify(box.workspace);
  const view = `window.kaelvik.groupView(${project})`;
  const get = () => app.ev(`${view}.then(v => v.groups.find(g => g.title === "History fixture"))`);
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
  const search = (request, scope = box.workspace) =>
    app.ev(`window.kaelvik.groupHistory(${JSON.stringify(scope)},${JSON.stringify(request)})`);
  const locate = (location) =>
    app.ev(`window.kaelvik.groupHistoryContext(${project},${JSON.stringify(location)})`);
  const { main } = await app.ev(view);
  const draft = {
    title: "History fixture",
    scene: "History test",
    leader: "lead",
    members: [
      { id: "lead", name: "Coordinator", duty: "Discuss", model: main, capability: "discussion" },
      { id: "qa", name: "Reviewer", duty: "Review", model: main, capability: "read" },
    ],
  };
  const created = await act({ type: "create", draft }, { id: "", revision: 0 });
  const secret = `sk-${"X7Y8".repeat(9)}`;
  const send = async (text) => {
    await act({ type: "send", targets: ["lead"], text });
    await app.until(
      `${view}.then(v=>v.groups.find(g=>g.id===${JSON.stringify(created.id)})?.messages.every(m=>!["running","queued"].includes(m.state)))`,
      30000,
    );
  };
  await send(`history needle old distinctive marker ${secret}`);
  const first = await get();
  const target = first.messages.find((m) => m.sender === "user");
  await act({ type: "topic", title: "Current topic" });
  for (let i = 0; i < 11; i++) await send(`history needle new ${i}`);
  await act({ type: "archive" });
  const archived = await get();
  assert.equal(archived.archived, true);
  assert.notEqual(archived.topic, target.topic);
  const headers = await app.ev(`window.kaelvik.groupHeaders(${project})`);
  assert.deepEqual(headers, [
    { id: archived.id, title: archived.title, updated: archived.updated, archived: true },
  ]);
  const snapshot = { topic: archived.topic, revision: archived.revision };
  const query = "history needle";
  const page = await search({ query });
  assert.equal(page.hits.length, 20);
  assert.ok(page.next);
  const next = await search({ query, cursor: page.next });
  assert.equal(next.hits.length, 4);
  assert.equal(next.next, undefined);
  assert.equal(new Set([...page.hits, ...next.hits].map((h) => h.message)).size, 24);
  assert.ok(next.hits.some((h) => h.message === target.id && h.topic === target.topic));
  assert.equal((await search({ query: secret })).hits.length, 0);
  const location = { group: archived.id, topic: target.topic, message: target.id };
  const context = await locate(location);
  assert.deepEqual(context.location, location);
  assert.match(context.messages.find((m) => m.id === target.id).text, /old distinctive marker/);
  assert.doesNotMatch(JSON.stringify(context), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(context), /"binding"|"targets"/);
  await assert.rejects(locate({ ...location, topic: archived.topic }));
  await assert.rejects(locate({ ...location, group: "another-group" }));
  await assert.rejects(search({ query }, join(box.workspace, "..")));
  assert.equal(model.requests.length, 12);
  await app.close();
  app = await launch(box, model);
  const groupAfter = await get();
  assert.equal(groupAfter.revision, snapshot.revision);
  assert.equal(groupAfter.topic, snapshot.topic);
  const el = (name) => `document.querySelector('[data-group-history="${name}"]')`;
  const press = async (selector) => {
    await app.until(`!!${selector} && !${selector}.disabled`, 15000);
    await app.ev(`${selector}.scrollIntoView({block:"nearest"})`);
    assert.equal(await app.hitAt(selector), "self", selector);
    await app.click(selector);
  };
  await app.resize(1440, 900);
  await press('document.querySelector("[data-nav=groups]")');
  await press(el("project-open"));
  await app.setValue(el("query"), "old distinctive marker");
  await press(el("submit"));
  await app.until(`!!${el("hit")}`);
  assert.equal(await app.ev(`${el("hit")}.dataset.message`), target.id);
  assert.doesNotMatch(await app.ev(`${el("hit")}.textContent`), new RegExp(secret));
  await app.shot("desktop-group-history-search");
  await press(el("hit"));
  await app.until(`!!${el("located")}`);
  assert.equal(await app.ev(`${el("located")}.dataset.message`), target.id);
  await app.shot("desktop-group-history-location");
  await app.resize(640, 480);
  await app.sleep(300);
  assert.equal(await app.hitAt(el("close")), "self");
  await app.shot("desktop-group-history-small");
  await press(el("close"));
  await app.until(`!${el("dialog")}`);
  assert.equal((await get()).topic, snapshot.topic);
  assert.equal((await get()).revision, snapshot.revision);
  assert.equal(model.requests.length, 12, "search and context never launch model work");
  assert.deepEqual(app.errors, []);
});
