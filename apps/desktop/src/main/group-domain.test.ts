import { describe, expect, it } from "vitest";
import { GROUP_AUTOMATIC, GROUP_HOPS, type GroupDraft } from "../groups.js";
import {
  checkDependencies,
  continuedMemberIdentity,
  currentTopic,
  eligible,
  groupTask,
  makeGroup,
  nextReplies,
  proposeTask,
  relay,
  transitionGroup,
} from "./group-domain.js";
import { groupRequest } from "./group-model.js";

const catalog = {
  models: [{ id: "same", name: "Same" }],
  main: "same",
  childModel: "Same",
  writable: true,
};
const draft: GroupDraft = {
  title: "Project discussion",
  scene: "Design a robust solution",
  leader: "alpha",
  members: [
    {
      id: "alpha",
      name: "Coordinator",
      duty: "Choose direction",
      model: "same",
      capability: "discussion",
    },
    { id: "beta", name: "Engineer", duty: "Review evidence", model: "same", capability: "write" },
    { id: "gamma", name: "Tester", duty: "Plan verification", model: "same", capability: "read" },
  ],
};
const mask = (text: string) => text.replaceAll("PRIVATE", "[masked]");
describe("group domain", () => {
  it("uses stable IDs, ignores ordinary mentions, and only schedules explicit targets", () => {
    const g = makeGroup(draft, catalog);
    transitionGroup(g, { type: "send", text: "@everyone @Engineer PRIVATE", targets: [] }, catalog);
    expect(nextReplies(g).map((m) => m.sender)).toEqual(["alpha"]);
    expect(g.messages[0]?.targets).toEqual(["alpha"]);
    const [reply] = nextReplies(g);
    if (!reply) throw new Error("missing reply");
    expect(groupRequest(g, reply, mask).tools).toEqual([]);
    expect(JSON.stringify(groupRequest(g, reply, mask))).not.toContain("PRIVATE");
    reply.state = "done";
    reply.text = "completed";
    transitionGroup(
      g,
      { type: "send", text: "Follow up", targets: ["beta", "beta", "gamma"], quote: reply.id },
      catalog,
    );
    expect(nextReplies(g).map((m) => m.sender)).toEqual(["beta", "gamma"]);
    const requests = nextReplies(g).map((m) => {
      const payload = groupRequest(g, m, mask).messages[0];
      if (payload?.role !== "user") throw new Error("missing payload");
      return JSON.parse(payload.content);
    });
    expect(requests.map((value) => value.role.id)).toEqual(["beta", "gamma"]);
    expect(requests[0].previous).toEqual(requests[1].previous);
  });
  it("bounds structured relays, prevents all-round followups and duplicate questions", () => {
    const g = makeGroup(draft, catalog);
    transitionGroup(g, { type: "mode", mode: "auto" }, catalog);
    transitionGroup(g, { type: "send", text: "Initial question", targets: [] }, catalog);
    for (let hop = 0; hop <= GROUP_HOPS; hop++) {
      const m = nextReplies(g)[0];
      if (!m) throw new Error("missing reply");
      m.state = "done";
      m.text = "answer";
      const request = {
        member: m.sender === "alpha" ? "beta" : "alpha",
        question: `question ${hop}`,
        source: m.source ?? "",
      };
      relay(g, m, request);
      relay(g, m, request);
    }
    expect(currentTopic(g).automatic).toBe(GROUP_HOPS);
    expect(nextReplies(g)).toEqual([]);
    transitionGroup(g, { type: "send", text: "Round", all: true, targets: [] }, catalog);
    expect(g.messages.filter((m) => m.state === "queued").length).toBe(3);
    for (const m of g.messages.filter((m) => m.state === "queued")) {
      expect(groupRequest(g, m, mask).tools).toEqual([]);
    }
  });
  it("requires explicit new approval even after predecessor accepted", () => {
    const g = makeGroup(draft, catalog);
    transitionGroup(
      g,
      {
        type: "task",
        draft: {
          member: "beta",
          title: "Write",
          text: "Write",
          evidence: "",
          acceptance: "test",
          mode: "write",
          dependsOn: [],
        },
      },
      catalog,
    );
    const previous = g.tasks[0];
    if (!previous) throw new Error("missing task");
    transitionGroup(
      g,
      {
        type: "task",
        draft: {
          member: "gamma",
          title: "Review",
          text: "Review",
          evidence: "",
          acceptance: "",
          mode: "read",
          dependsOn: [previous.id],
        },
      },
      catalog,
    );
    const second = g.tasks[1];
    if (!second) throw new Error("missing task");
    expect(() => eligible(g, second, catalog)).toThrow();
    previous.status = "done";
    previous.resultVersion = "a".repeat(64);
    expect(() => eligible(g, second, catalog)).toThrow();
    transitionGroup(g, { type: "accept", task: previous.id }, catalog);
    expect(() => eligible(g, second, catalog)).not.toThrow();
    expect(groupTask(g, second.id).status).toBe("draft");
    transitionGroup(g, { type: "mode", mode: "discussion" }, catalog);
    expect(() => eligible(g, second, catalog)).toThrow();
  });
  it("rejects invalid, stale, canceled, cross-topic and unverified prerequisites", () => {
    const g = makeGroup(draft, catalog);
    const work = {
      member: "beta",
      title: "First",
      text: "Inspect",
      evidence: "",
      acceptance: "",
      mode: "read" as const,
      dependsOn: [] as string[],
    };
    transitionGroup(g, { type: "task", draft: work }, catalog);
    const first = g.tasks[0];
    if (!first) throw new Error("missing first");
    transitionGroup(
      g,
      { type: "task", draft: { ...work, title: "Second", dependsOn: [first.id] } },
      catalog,
    );
    const second = g.tasks[1];
    if (!second) throw new Error("missing second");
    expect(() =>
      transitionGroup(
        g,
        { type: "editTask", task: first.id, draft: { ...work, dependsOn: [second.id] } },
        catalog,
      ),
    ).toThrow();
    expect(() =>
      transitionGroup(g, { type: "task", draft: { ...work, dependsOn: ["foreign"] } }, catalog),
    ).toThrow();
    first.status = "done";
    transitionGroup(g, { type: "accept", task: first.id }, catalog);
    expect(() => eligible(g, second, catalog)).toThrow();
    first.resultVersion = "a".repeat(64);
    expect(() => checkDependencies(g, second, "b".repeat(64))).toThrow();
    expect(() => checkDependencies(g, second, "a".repeat(64))).not.toThrow();
    first.stopRequested = true;
    expect(() => eligible(g, second, catalog)).toThrow();
    expect(() => transitionGroup(g, { type: "accept", task: first.id }, catalog)).toThrow();
    delete first.stopRequested;
    first.status = "failed";
    expect(() => eligible(g, second, catalog)).toThrow();
    first.status = "review";
    expect(() => eligible(g, second, catalog)).toThrow();
    expect(() => eligible(g, { ...second, mode: "write" }, catalog)).toThrow();
    first.status = "done";
    transitionGroup(g, { type: "topic", title: "New scope" }, catalog);
    expect(() =>
      transitionGroup(g, { type: "task", draft: { ...work, dependsOn: [first.id] } }, catalog),
    ).toThrow();
    expect(() => eligible(g, second, catalog)).toThrow();
  });
  it("does not raise authority for members, and retires decisions from new topic context", () => {
    expect(() =>
      makeGroup(
        {
          ...draft,
          members: [
            ...draft.members.slice(0, 2),
            { ...draft.members[2], id: "user" },
          ] as GroupDraft["members"],
        },
        catalog,
      ),
    ).toThrow();
    const g = makeGroup(draft, catalog);
    transitionGroup(g, { type: "send", text: "First", targets: [] }, catalog);
    const m = nextReplies(g)[0];
    if (!m) throw new Error("missing reply");
    m.state = "done";
    m.text = "Public summary";
    transitionGroup(
      g,
      { type: "decision", title: "Decision", text: "Remember", source: m.id },
      catalog,
    );
    transitionGroup(g, { type: "topic", title: "Next" }, catalog);
    transitionGroup(g, { type: "send", text: "Next question", targets: [] }, catalog);
    const next = nextReplies(g)[0];
    if (!next) throw new Error("missing reply");
    expect(JSON.stringify(groupRequest(g, next, mask))).toContain("Remember");
    expect(JSON.stringify(groupRequest(g, next, mask))).not.toContain("Public summary");
    const decision = g.decisions[0];
    if (!decision) throw new Error("missing decision");
    transitionGroup(g, { type: "retire", decision: decision.id }, catalog);
    expect(JSON.stringify(groupRequest(g, next, mask))).not.toContain("Remember");
    currentTopic(g).automatic = GROUP_AUTOMATIC;
    next.state = "done";
    relay(g, next, { member: "beta", source: next.source ?? "", question: "New?" });
    expect(currentTopic(g).automatic).toBe(GROUP_AUTOMATIC);
  });
  it("allows one structured task suggestion without starting work, editable only as an unapproved draft", () => {
    const group = makeGroup(draft, catalog);
    transitionGroup(group, { type: "mode", mode: "auto" }, catalog);
    transitionGroup(group, { type: "send", text: "Assess implementation", targets: [] }, catalog);
    const message = nextReplies(group)[0];
    if (!message) throw new Error("missing reply");
    expect(groupRequest(group, message, mask).tools.map((v) => v.name)).toEqual([
      "ask_member",
      "propose_task",
    ]);
    message.state = "done";
    message.text = "Suggested review";
    const proposal = {
      member: "beta",
      mode: "read" as const,
      title: "Review",
      text: "Check current code",
      acceptance: "Evidence",
      source: message.source ?? "",
    };
    expect(proposeTask(group, message, { ...proposal, source: "stale" }, catalog)).toBe(false);
    expect(
      proposeTask(group, message, { ...proposal, member: "alpha", mode: "write" }, catalog),
    ).toBe(false);
    expect(proposeTask(group, message, proposal, catalog)).toBe(true);
    expect(proposeTask(group, message, proposal, catalog)).toBe(false);
    const task = group.tasks[0];
    if (!task) throw new Error("missing proposal");
    expect(task).toMatchObject({ proposedBy: "alpha", source: message.id, status: "draft" });
    expect(task.sessionId).toBeUndefined();
    expect(task.target).toBeUndefined();
    expect(nextReplies(group)).toEqual([]);
    const adjusted = {
      member: task.member,
      mode: task.mode,
      title: task.title,
      text: "Narrower scope",
      acceptance: task.acceptance,
      evidence: "",
      dependsOn: [],
      source: message.id,
    };
    transitionGroup(group, { type: "editTask", task: task.id, draft: adjusted }, catalog);
    expect(groupTask(group, task.id)).toMatchObject({
      text: "Narrower scope",
      proposedBy: "alpha",
      status: "draft",
    });
    transitionGroup(
      group,
      { type: "task", draft: { ...adjusted, title: "Dependent", dependsOn: [task.id] } },
      catalog,
    );
    const dependent = group.tasks[1];
    if (!dependent) throw new Error("missing dependent");
    expect(() =>
      transitionGroup(
        group,
        { type: "editTask", task: task.id, draft: { ...adjusted, dependsOn: [dependent.id] } },
        catalog,
      ),
    ).toThrow();
    transitionGroup(group, { type: "mode", mode: "manual" }, catalog);
    expect(proposeTask(group, message, { ...proposal, title: "Another" }, catalog)).toBe(false);
  });
  it("fails closed for legacy member IDs or unverifiable configurations instead of guessing a match", () => {
    expect(continuedMemberIdentity(undefined, undefined, "old", "old")).toBeUndefined();
    expect(continuedMemberIdentity("current", undefined, undefined, undefined)).toBeUndefined();
    expect(continuedMemberIdentity("current", undefined, "old", "new")).toBeUndefined();
    expect(continuedMemberIdentity("current", "other", "old", "old")).toBeUndefined();
    expect(continuedMemberIdentity("current", undefined, "same", "same")).toBe("current");
    expect(continuedMemberIdentity("current", "current", undefined, undefined)).toBe("current");
  });
});
