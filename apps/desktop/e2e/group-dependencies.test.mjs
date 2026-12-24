import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

it("gates dependent tasks on observed accepted versions and explicit approval", async (t) => {
  const box = sandbox({ "README.md": "# Dependency project\n" });
  const model = await startModel((_body, index) => ({
    text: "Verification completed",
    ...(index === 4 ? { delay: 5000 } : {}),
  }));
  const git = (...args) => execFileSync("git", args, { cwd: box.workspace, stdio: "pipe" });
  git("init", "-q");
  git("add", "README.md");
  git("-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "initial");
  let app = await launch(box, model);
  t.after(async () => {
    await app.close();
    await model.close();
    box.dispose();
  });
  const view = `window.kaelvik.groupView(${JSON.stringify(box.workspace)})`;
  const row = `${view}.then(v=>v.groups[0])`;
  const get = () => app.ev(row);
  const act = async (action, base) => {
    const g = base ?? (await get());
    return app.ev(
      `window.kaelvik.group(${JSON.stringify({ project: box.workspace, id: g?.id ?? "", revision: g?.revision ?? 0, ...action })})`,
    );
  };
  const target = async (task) =>
    app.ev(
      `window.kaelvik.groupTarget(${JSON.stringify(box.workspace)},${JSON.stringify((await get()).id)},${JSON.stringify(task.id)})`,
    );
  const wait = (task, status) =>
    app.until(
      `${row}.then(g => g.tasks.find(t=>t.id===${JSON.stringify(task.id)})?.status===${JSON.stringify(status)})`,
      30000,
    );
  const { main } = await app.ev(view);
  await act(
    {
      type: "create",
      draft: {
        title: "Dependency workflow",
        scene: "Evidence before execution",
        leader: "lead",
        members: [
          { id: "lead", name: "Lead", duty: "Verify", model: main, capability: "read" },
          { id: "review", name: "Reviewer", duty: "Check", model: main, capability: "read" },
        ],
      },
    },
    { id: "", revision: 0 },
  );
  const draft = (title, dependsOn = []) => ({
    member: "lead",
    mode: "plan",
    title,
    text: "Verify the current project",
    acceptance: "Evidence",
    evidence: "",
    dependsOn,
  });
  const create = async (title, dependsOn = []) => {
    await act({ type: "task", draft: draft(title, dependsOn) });
    return (await get()).tasks.at(-1);
  };
  const first = await create("Check original");
  const next = await create("Follow up", [first.id]);
  const approve = async (task, preview) =>
    act({ type: "approve", task: task.id, target: preview ?? (await target(task)) });
  await assert.rejects(act({ type: "editTask", task: first.id, draft: draft("Cycle", [next.id]) }));
  await assert.rejects(create("Foreign", ["another-group"]));
  await assert.rejects(target(next));
  assert.equal(model.requests.length, 0);
  const click = async (query) => {
    await app.until(`!!(${query}) && !(${query}).disabled`);
    await app.ev(`(${query}).scrollIntoView({block:"nearest"})`);
    assert.equal(await app.hitAt(query), "self");
    await app.click(query);
  };
  await app.resize(1440, 900);
  await click('document.querySelector("[data-group=new]")');
  await click('document.querySelector("[data-group=open]")');
  const dependent = 'document.querySelectorAll("[data-group=task]")[1]';
  await app.until(`!!(${dependent})?.querySelector("[data-group=dependency-edge]")`);
  assert.equal(
    await app.ev(`(${dependent}).querySelector("[data-group=task-approve]").disabled`),
    true,
  );
  assert.match(await app.ev(`(${dependent}).innerText`), /Check original/);
  await app.shot("desktop-group-dependency-waiting");
  await click('document.querySelector("[data-group=task-edit]")');
  const cycle = `document.querySelector('[data-group="dependency-option"][data-task="${next.id}"]')`;
  await app.until(`!!${cycle}`);
  assert.equal(await app.ev(`${cycle}.disabled`), true);
  await app.shot("desktop-group-dependency-cycle");
  await app.key("Escape");
  await approve(first);
  await wait(first, "done");
  const done = (await get()).tasks[0];
  assert.match(done.resultVersion, /^[0-9a-f]{64}$/);
  await assert.rejects(target(next));
  await act({ type: "accept", task: first.id });
  assert.equal(model.requests.length, 1, "accepting is not approval");
  const originalTarget = await target(next);
  assert.equal(originalTarget.workspaceVersion, done.resultVersion);
  writeFileSync(join(box.workspace, "README.md"), "# Changed evidence\n");
  await assert.rejects(approve(next, originalTarget));
  await assert.rejects(target(next));
  assert.equal(model.requests.length, 1, "stale evidence cannot initiate a provider call");
  const fresh = await create("Recheck changed evidence");
  await approve(fresh);
  await wait(fresh, "done");
  await act({ type: "accept", task: fresh.id });
  await act({ type: "editTask", task: next.id, draft: draft("Follow up", [fresh.id]) });
  assert.equal(model.requests.length, 2);
  await app.close();
  app = await launch(box, model);
  assert.equal((await get()).tasks.find((t) => t.id === next.id).status, "draft");
  const renewed = await target(next);
  assert.equal(
    renewed.workspaceVersion,
    (await get()).tasks.find((t) => t.id === fresh.id).resultVersion,
  );
  await approve(next, renewed);
  await wait(next, "done");
  assert.equal(model.requests.length, 3);
  const canceled = await create("Interrupted prerequisite");
  const blocked = await create("Cannot follow canceled", [canceled.id]);
  await approve(canceled);
  for (let n = 0; n < 100 && model.requests.length < 4; n++) await app.sleep(100);
  assert.equal(model.requests.length, 4);
  await act({ type: "stopTask", task: canceled.id });
  await wait(canceled, "failed");
  await assert.rejects(act({ type: "accept", task: canceled.id }));
  await assert.rejects(target(blocked));
  assert.equal((await get()).tasks.find((t) => t.id === blocked.id).status, "draft");
  assert.equal(model.requests.length, 4);
  await act({ type: "topic", title: "Separate topic" });
  await assert.rejects(create("Cross-topic", [first.id]));
  assert.deepEqual(app.errors, []);
});
