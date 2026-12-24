import assert from "node:assert/strict";
import { it } from "node:test";
import { launch, sandbox, startModel } from "./harness.mjs";

const secret = `sk-${"x9Y8".repeat(9)}`;
const el = (attr, value) => `document.querySelector('[data-${attr}="${value}"]')`;
const meet = (value) => el("meet", value);
const group = (value) => el("group", value);
const roles = {
  seats: [
    { name: "Engineer", duty: "Assess design", model: "m1", output: "Proposal" },
    { name: "Reviewer", duty: "Find risks", model: "m1", output: "Evidence" },
  ],
};
it("links a real group to a meeting, restores the link, and returns only reviewed minutes to the original topic", async (t) => {
  const box = sandbox();
  const model = await startModel((body) => {
    const data = JSON.parse(body.messages.find((m) => m.role === "user").content);
    if (data.group) return { text: "Public group evidence", thinking: "PRIVATE_GROUP_THINKING" };
    if (data.available)
      return { text: JSON.stringify(roles), thinking: "PRIVATE_MEETING_THINKING" };
    if (data.rounds)
      return {
        text: "## Decision\nThe work remains a proposal. No execution is authorized. #1",
        thinking: "PRIVATE_MEETING_THINKING",
      };
    const peer = data.previous?.find((speech) => speech.speaker !== data.role?.name);
    return {
      text: peer
        ? `#${peer.id} Consider testing the proposal before implementation.`
        : "Consider testing the proposal before implementation.",
    };
  });
  let app = await launch(box, model);
  t.after(async () => {
    await app.close();
    await model.close();
    box.dispose();
  });
  const project = JSON.stringify(box.workspace);
  const api = (name, ...args) =>
    `window.kaelvik.${name}(${args.map((v) => JSON.stringify(v)).join(",")})`;
  const view = () => app.ev(`window.kaelvik.groupView(${project})`);
  const find = async (id) => (await view()).groups.find((g) => g.id === id);
  const act = (g, request) =>
    app.ev(
      api("group", {
        project: box.workspace,
        id: g?.id ?? "",
        revision: g?.revision ?? 0,
        ...request,
      }),
    );
  const press = async (query) => {
    await app.until(`!!${query} && !${query}.disabled`, 10000);
    await app.ev(`${query}.scrollIntoView({block:"nearest"})`);
    assert.equal(await app.hitAt(query), "self", query);
    await app.click(query);
  };
  const { main } = await view();
  const draft = {
    title: "Origin group",
    scene: "Review the project",
    leader: "lead",
    members: [
      { id: "lead", name: "Coordinator", duty: "Discuss", model: main, capability: "discussion" },
      { id: "other", name: "Reviewer", duty: "Review", model: main, capability: "read" },
    ],
  };
  const origin = await act(undefined, { type: "create", draft });
  const other = await act(undefined, { type: "create", draft: { ...draft, title: "Other group" } });
  const meetingDraft = {
    title: "Forged origin",
    scene: "Must not start",
    host: main,
    seats: [],
    material: "",
    rounds: 3,
    budget: 60000,
    blind: true,
    automatic: true,
  };
  await assert.rejects(
    app.ev(
      api("meeting", {
        project: box.workspace,
        id: "",
        revision: 0,
        type: "save",
        draft: meetingDraft,
        groupSource: { group: origin.id, topic: other.topic },
      }),
    ),
  );
  assert.equal(model.requests.length, 0);
  await act(origin, {
    type: "send",
    text: `Public requirement. Never expose ${secret}`,
    targets: ["lead"],
  });
  await app.until(
    `window.kaelvik.groupView(${project}).then(v=>v.groups.find(g=>g.id===${JSON.stringify(origin.id)}).messages.some(m=>m.sender==="lead"&&m.state==="done"))`,
    12000,
  );
  const before = model.requests.length;
  assert.equal(before, 1);
  await app.resize(1440, 900);
  await press(el("nav", "groups"));
  await press(`document.querySelector('[data-group="open"][data-id="${origin.id}"]')`);
  await press(group("meeting"));
  const excerpt = 'document.querySelector("dialog[open] textarea")';
  await app.until(`!!${excerpt}`);
  assert.match(await app.ev(`${excerpt}.value`), /Public requirement/);
  assert.ok(!(await app.ev(`${excerpt}.value`)).includes(secret));
  assert.ok(!(await app.ev(`${excerpt}.value`)).includes("PRIVATE_GROUP_THINKING"));
  await app.shot("desktop-group-meeting-preview");
  await app.setValue(excerpt, "Edited group evidence", "HTMLTextAreaElement");
  await press('document.querySelector("dialog[open] footer .gc-primary")');
  await app.until(`!!${meet("group-origin")} && !!${meet("context-text")}`);
  assert.equal(await app.ev(`${meet("context-text")}.value`), "Edited group evidence");
  const scene = 'document.querySelector(".mt-prompt textarea")';
  await app.setValue(
    scene,
    "Discuss an implementation proposal without executing",
    "HTMLTextAreaElement",
  );
  await press(meet("direct"));
  await app.until(`!!${meet("minutes")}`, 40000);
  const original = await app.ev(`window.kaelvik.meetingView(${project}).then(v=>v.meetings[0])`);
  assert.equal(original.status, "finished");
  assert.deepEqual(original.groupLink, { group: origin.id, topic: origin.topic });
  assert.ok(!Object.hasOwn(original, "groupOrigin"));
  assert.ok(model.requests.slice(before).every((body) => !JSON.stringify(body).includes(secret)));
  assert.ok(
    model.requests
      .slice(before)
      .some((body) => JSON.stringify(body).includes("Edited group evidence")),
  );
  assert.equal((await app.ev(api("meetingGroupLinks", box.workspace, other.id))).length, 0);
  assert.equal(
    (await app.ev(api("meetingGroupLinks", box.workspace, origin.id)))[0].id,
    original.id,
  );

  // The group changes topic independently. Returning minutes must not redirect the
  // material into the new topic, trigger calls, or revive the old meeting.
  const current = await act(await find(origin.id), { type: "topic", title: "Next topic" });
  assert.notEqual(current.topic, origin.topic);
  const calls = model.requests.length;
  await app.close();
  app = await launch(box, model);
  await app.resize(1440, 900);
  await press(el("nav", "groups"));
  await press(`document.querySelector('[data-group="open"][data-id="${origin.id}"]')`);
  await press(group("linked-meetings"));
  await press(
    `document.querySelector('[data-group="open-linked-meeting"][data-id="${original.id}"]')`,
  );
  await app.until(`!!${meet("group-handoff")}`, 12000);
  await press(meet("group-handoff"));
  await app.until(`!!${meet("group-minutes-text")}`);
  const restored = await app.ev(`window.kaelvik.meetingView(${project}).then(v=>v.meetings[0])`);
  assert.equal(restored.groupLink.topic, origin.topic);
  assert.doesNotMatch(
    await app.ev(`${meet("group-minutes-text")}.value`),
    /PRIVATE_MEETING_THINKING/,
  );
  assert.equal((await find(origin.id)).messages.filter((m) => m.meeting).length, 0);
  await assert.rejects(
    app.ev(api("meetingGroupReturn", box.workspace, original.id, restored.revision - 1, "stale")),
  );
  await assert.rejects(
    app.ev(api("meetingGroupReturn", box.workspace, original.id, restored.revision, secret)),
  );
  assert.equal(model.requests.length, calls);
  const reviewed = "Human reviewed proposal. Nothing is dispatched.";
  await app.setValue(meet("group-minutes-text"), `${reviewed} ${secret}`, "HTMLTextAreaElement");
  await app.resize(640, 480);
  await press(meet("group-minutes-confirm"));
  await app.until(
    `${meet("group-minutes-text")} && !${meet("group-minutes-text")}.value.includes(${JSON.stringify(secret)})`,
  );
  assert.equal(
    (await find(origin.id)).messages.filter((m) => m.meeting).length,
    0,
    "masking requires another confirmation",
  );
  await app.shot("desktop-group-meeting-confirm-small");
  await press(meet("group-minutes-confirm"));
  await app.until(
    `window.kaelvik.groupView(${project}).then(v=>v.groups.find(g=>g.id===${JSON.stringify(origin.id)}).messages.some(m=>m.meeting?.id===${JSON.stringify(original.id)}))`,
  );
  const returned = await find(origin.id);
  const [note] = returned.messages.filter((m) => m.meeting);
  assert.equal(note.topic, origin.topic);
  assert.match(note.text, /Human reviewed proposal/);
  assert.ok(!note.text.includes(secret));
  assert.deepEqual(note.targets, []);
  assert.deepEqual(returned.tasks, []);
  assert.equal((await find(other.id)).messages.length, 0);
  assert.equal(model.requests.length, calls);
  const duplicate = await app.ev(
    api(
      "meetingGroupReturn",
      box.workspace,
      original.id,
      restored.revision,
      "Different duplicate text",
    ),
  );
  assert.equal(duplicate.already, true);
  assert.equal(duplicate.message, note.id);
  assert.equal((await find(origin.id)).messages.filter((m) => m.meeting).length, 1);
  const links = await app.ev(api("meetingGroupLinks", box.workspace, origin.id));
  assert.equal(links[0].returned, note.id);
  await assert.rejects(
    app.ev(
      api("meeting", {
        project: box.workspace,
        id: original.id,
        revision: restored.revision,
        type: "delete",
      }),
    ),
  );
  await assert.rejects(app.ev(api("meetingGroupLinks", `${box.workspace}-foreign`, origin.id)));
  await app.shot("desktop-group-meeting-returned");
  assert.deepEqual(app.errors, []);
});
