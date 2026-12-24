import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

it("reads only committed audit metadata, preserves page boundaries on restart and opens the log in the desktop", async (t) => {
  const box = sandbox();
  const model = await startModel(() => ({ text: "A checked outcome." }));
  let app;
  t.after(async () => {
    await app?.close();
    await model.close();
    box.dispose();
  });
  app = await launch(box, model);
  const project = JSON.stringify(box.workspace);
  const view = `window.kaelvik.groupView(${project})`;
  const profile = await app.ev(`${view}.then(v => v.main)`);
  const draft = {
    title: "Release review",
    scene: "Review a scoped change",
    leader: "lead",
    members: [
      {
        id: "lead",
        name: "Coordinator",
        duty: "Discuss",
        model: profile,
        capability: "discussion",
      },
      {
        id: "check",
        name: "Reviewer",
        duty: "Check the change",
        model: profile,
        capability: "read",
      },
    ],
  };
  const act = (id, revision, a) =>
    app.ev(
      `window.kaelvik.group(${JSON.stringify({ project: box.workspace, id, revision, ...a })})`,
    );
  let group = await act("", 0, { type: "create", draft });
  const id = JSON.stringify(group.id);
  const audit = (before, limit = 2) =>
    app.ev(`window.kaelvik.groupAudit(${project},${id},${before ?? "undefined"},${limit})`);
  const init = await audit();
  assert.deepEqual(
    init.events.map((e) => e.kind),
    ["create"],
  );
  assert.equal(init.events[0].revision, group.revision);
  group = await act(group.id, group.revision, {
    type: "send",
    text: "PRIVATE-FIXTURE-TEXT-5926",
    targets: ["lead"],
  });
  await app.until(
    `${view}.then(v => v.groups[0]?.messages.some(m => m.sender === 'lead' && m.state === 'done'))`,
  );
  group = await app.ev(`${view}.then(v => v.groups[0])`);
  const oldRevision = group.revision;
  group = await act(group.id, group.revision, { type: "pause" });
  await assert.rejects(act(group.id, oldRevision, { type: "resume" }));
  const top = await audit(undefined, 25);
  assert.deepEqual(
    top.events.map((e) => e.kind),
    ["pause", "request.settle", "request.reserve", "send", "create"],
  );
  assert.ok(top.events[1].messages.some((m) => m.from === "running" && m.to === "done"));
  assert.ok(!JSON.stringify(top).includes("PRIVATE-FIXTURE-TEXT-5926"));
  assert.ok(!JSON.stringify(top).includes("A checked outcome."));
  assert.ok(!JSON.stringify(top).includes("Coordinator"));
  assert.ok(!JSON.stringify(top).includes("binding"));
  const page = await audit();
  assert.equal(page.events.length, 2);
  const older = await audit(page.nextBefore);
  assert.deepEqual([...page.events, ...older.events], top.events.slice(0, 4));
  assert.equal((await audit(older.nextBefore)).events[0].kind, "create");
  await app.close();
  app = await launch(box, model);
  assert.deepEqual(await audit(undefined, 25), top);
  await assert.rejects(app.ev(`window.kaelvik.groupAudit(${project}, "not-a-group")`));
  await assert.rejects(app.ev(`window.kaelvik.groupAudit("other-project", ${id})`));
  await assert.rejects(audit(undefined, -1));
  const el = (name) => `document.querySelector('[data-group="${name}"]')`;
  const press = async (selector) => {
    await app.until(`!!${selector} && !${selector}.disabled`, 12000);
    await app.ev(`${selector}.scrollIntoView({block:'nearest'})`);
    await app.click(selector);
  };
  await app.resize(1440, 900);
  await press(el("new"));
  await press(el("open"));
  await press(el("audit-open"));
  await app.until(`document.querySelectorAll('[data-group="audit-event"]').length === 5`);
  await app.shot("group-audit-wide-zh");
  await app.key("Escape");
  const option = (label) =>
    `[...document.querySelectorAll(".pop.on .opt")].find(b=>b.textContent===${JSON.stringify(label)})`;
  for (const [lang, code, close, theme, small] of [
    ["English", "en", "Close", "浅色", false],
    ["日本語", "ja", "閉じる", undefined, true],
    ["한국어", "ko", "닫기", undefined, true],
  ]) {
    await press('document.querySelector(".bar .icon-btn")');
    if (theme) {
      await press(option(theme));
      await app.until('document.documentElement.dataset.mode === "light"');
    }
    await press(option(lang));
    await app.until(`document.documentElement.lang === ${JSON.stringify(code)}`);
    await press(
      `[...document.querySelectorAll(".pop.on .btn")].find(b=>b.textContent===${JSON.stringify(close)})`,
    );
    await app.resize(small ? 640 : 1440, small ? 480 : 900);
    if (small && !(await app.ev(`${el("members")}.getAttribute("aria-expanded")==="true"`)))
      await press(el("members"));
    await press(el("audit-open"));
    await app.until(`document.querySelectorAll('[data-group="audit-event"]').length === 5`);
    assert.ok(!(await app.ev('document.querySelector("dialog").innerText.includes("auditKind.")')));
    const closeAudit = 'document.querySelector("dialog[open] header button")';
    assert.equal(await app.hitAt(closeAudit), "self");
    await app.shot(`group-audit-${small ? "compact" : "wide"}-${code}`);
    await app.key("Escape");
    if (small) await app.resize(1440, 900);
  }
  assert.equal(model.requests.length, 1, "reading the log never retries or dispatches work");
  assert.deepEqual(app.errors, []);
});

it("quarantines only the group with a truncated journal and preserves the other group", async (t) => {
  const box = sandbox();
  const model = await startModel(() => ({ text: "Uncalled" }));
  let app;
  t.after(async () => {
    await app?.close();
    await model.close();
    box.dispose();
  });
  app = await launch(box, model);
  const project = JSON.stringify(box.workspace);
  const view = `window.kaelvik.groupView(${project})`;
  const main = await app.ev(`${view}.then(v=>v.main)`);
  const create = (title) =>
    app.ev(
      `window.kaelvik.group(${JSON.stringify({
        project: box.workspace,
        id: "",
        revision: 0,
        type: "create",
        draft: {
          title,
          scene: "Keep project records isolated",
          leader: "lead",
          members: [
            { id: "lead", name: "Lead", duty: "Discuss", model: main, capability: "discussion" },
            { id: "review", name: "Reviewer", duty: "Review", model: main, capability: "read" },
          ],
        },
      })})`,
    );
  const a = await create("Intact group");
  const b = await create("Simulated incomplete storage");
  await app.close();
  const dir = join(box.data, "groups");
  const scopes = await readdir(dir);
  assert.equal(scopes.length, 1);
  const journal = join(dir, scopes[0], b.id + ".audit");
  const frames = await readdir(journal);
  assert.equal(frames.length, 1);
  const file = join(journal, frames[0]);
  const raw = await readFile(file);
  const truncated = raw.subarray(0, Math.floor(raw.length / 2));
  await writeFile(file, truncated);
  app = await launch(box, model);
  const state = await app.ev(view);
  assert.deepEqual(
    state.groups.map((g) => g.id),
    [a.id],
  );
  assert.deepEqual(state.storageWarnings, [{ id: b.id }]);
  await assert.rejects(
    app.ev(
      `window.kaelvik.group(${JSON.stringify({ project: box.workspace, id: b.id, revision: b.revision, type: "resume" })})`,
    ),
  );
  const updated = await app.ev(
    `window.kaelvik.group(${JSON.stringify({ project: box.workspace, id: a.id, revision: a.revision, type: "pause" })})`,
  );
  assert.equal(updated.paused, true);
  await app.click('document.querySelector("[data-nav=groups]")');
  await app.until(
    'document.querySelector("[data-group=storage-warning]")?.textContent.includes(' +
      JSON.stringify(b.id) +
      ")",
  );
  await app.shot("group-audit-quarantine");
  assert.deepEqual(await readFile(file), truncated);
  assert.equal(model.requests.length, 0);
});
