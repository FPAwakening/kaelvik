import { randomUUID } from "node:crypto";
import {
  dependencyState,
  GROUP_AUTOMATIC,
  GROUP_BUDGET,
  GROUP_HOPS,
  type Group,
  type GroupAction,
  type GroupDraft,
  type GroupExecutionMode,
  type GroupMember,
  type GroupMessage,
  type GroupTask,
  type GroupTaskDraft,
  type GroupTopic,
} from "../groups.js";
import { t } from "./i18n.js";
import { type Catalog, ensure } from "./meeting-domain.js";

const unique = (arr: readonly string[]) => [...new Set(arr)];
const text = (value: unknown, max: number, needed = true): string => {
  ensure(typeof value === "string" && value.length <= max && (!needed || value.trim()));
  return value.trim();
};
const id = (value: unknown): string => {
  const v = text(value, 128);
  ensure(/^[\w-]+$/.test(v) && v !== "user");
  return v;
};
/** An old record needs proof of an identical completed request, never a display-name match. */
export function continuedMemberIdentity(
  current: string | undefined,
  saved: string | undefined,
  priorRequest: string | undefined,
  currentRequest: string | undefined,
): string | undefined {
  if (!current) return undefined;
  if (saved !== undefined) return saved === current ? current : undefined;
  return priorRequest && currentRequest && priorRequest === currentRequest ? current : undefined;
}

export const currentTopic = (g: Group): GroupTopic => {
  const topic = g.topics.find((v) => v.id === g.topic);
  ensure(topic);
  return topic;
};
export const memberOf = (g: Group, member: string): GroupMember => {
  const row = g.members.find((m) => m.id === member);
  ensure(row);
  return row;
};
const running = (g: Group) => g.messages.some((m) => m.state === "running" || m.state === "queued");
export const working = (g: Group) =>
  g.tasks.some((t) => ["running", "review", "unknown"].includes(t.status));
export function validatedDraft(d: GroupDraft, catalog: Catalog): GroupDraft {
  ensure(d && Array.isArray(d.members) && d.members.length >= 2 && d.members.length <= 5);
  const members = d.members.map((m) => {
    ensure(m && ["discussion", "read", "write"].includes(m.capability));
    ensure(m.capability !== "write" || catalog.writable, "denied");
    ensure(
      catalog.models.some((v) => v.id === m.model),
      "denied",
    );
    return {
      id: id(m.id),
      name: text(m.name, 60),
      duty: text(m.duty, 2000),
      model: text(m.model, 256),
      capability: m.capability,
      locked: m.locked === true,
    };
  });
  ensure(unique(members.map((m) => m.id)).length === members.length);
  ensure(unique(members.map((m) => m.name.toLowerCase())).length === members.length);
  ensure(members.some((m) => m.id === d.leader));
  return {
    title: text(d.title, 128),
    scene: text(d.scene, 8000, false),
    leader: d.leader,
    members,
  };
}
const newTopic = (title: string): GroupTopic => ({
  id: randomUUID(),
  title,
  budget: GROUP_BUDGET,
  tokens: 0,
  automatic: 0,
});
export function makeGroup(draft: GroupDraft, c: Catalog): Group {
  const d = validatedDraft(draft, c);
  const topic = newTopic(d.title);
  return {
    ...d,
    id: randomUUID(),
    revision: 0,
    updated: Date.now(),
    mode: "manual",
    paused: false,
    archived: false,
    topic: topic.id,
    topics: [topic],
    messages: [],
    tasks: [],
    decisions: [],
  };
}
export const groupTask = (g: Group, task: string): GroupTask => {
  const row = g.tasks.find((t) => t.id === task);
  ensure(row);
  return row;
};
export function eligible(g: Group, t: GroupTask, c: Catalog) {
  ensure(!g.archived && !g.paused && g.mode !== "discussion", "denied");
  ensure(t.topic === g.topic && t.status === "draft", "stale");
  const member = memberOf(g, t.member);
  const writes = t.mode === "write" || t.mode === "execute";
  ensure(
    member.capability !== "discussion" && (!writes || member.capability === "write"),
    "denied",
  );
  ensure(!writes || c.writable, "denied");
  checkDependencies(g, t);
  ensure(
    !writes ||
      !g.tasks.some(
        (v) =>
          v.id !== t.id &&
          ["write", "execute"].includes(v.mode) &&
          ["running", "review", "unknown"].includes(v.status),
      ),
    "limit",
  );
  ensure(g.tasks.filter((v) => ["running", "unknown"].includes(v.status)).length < 2, "limit");
  ensure(
    !g.tasks.some((v) => v.member === member.id && ["running", "unknown"].includes(v.status)),
    "limit",
  );
  ensure(!g.messages.some((m) => m.sender === member.id && m.state === "running"), "limit");
  ensure(currentTopic(g).tokens + 512 < currentTopic(g).budget, "limit");
}
/** Every direct prerequisite is a user-accepted, completed result from this topic.
 * A saved malformed graph is never accepted at dispatch.
 */
export function checkDependencies(g: Group, task: GroupTask, version?: string) {
  validDependencyGraph(g, task.topic, task.id, task.dependsOn);
  for (const id of task.dependsOn) {
    const predecessor = groupTask(g, id);
    ensure(dependencyState(predecessor) === "ready", "dependency");
    if (version !== undefined && predecessor.resultVersion !== version)
      throw new Error(t("group.main.dependencyChanged"));
  }
}
function validDependencyGraph(g: Group, topic: string, editing: string | undefined, ids: string[]) {
  ensure(Array.isArray(ids) && ids.length <= 128, "dependency");
  const active = new Set<string>(editing ? [editing] : []);
  const checked = new Set<string>();
  // Iterative traversal avoids recursion on untrusted persisted history.
  for (const id of ids) {
    const stack = [{ id, exit: false }];
    while (stack.length) {
      const next = stack.pop();
      if (!next) break;
      if (next.exit) {
        active.delete(next.id);
        checked.add(next.id);
        continue;
      }
      ensure(!active.has(next.id), "dependency");
      if (checked.has(next.id)) continue;
      const row = g.tasks.find((v) => v.id === next.id && v.topic === topic);
      ensure(row && Array.isArray(row.dependsOn) && row.dependsOn.length <= 128, "dependency");
      ensure(checked.size + active.size < 4096, "limit");
      active.add(next.id);
      stack.push({ id: next.id, exit: true }, ...row.dependsOn.map((id) => ({ id, exit: false })));
    }
  }
}
function reply(
  _g: Group,
  member: GroupMember,
  source: GroupMessage,
  automatic: boolean,
): GroupMessage {
  return {
    id: randomUUID(),
    topic: source.topic,
    at: Date.now(),
    sender: member.id,
    name: member.name,
    model: member.model,
    text: "",
    targets: [],
    state: "queued",
    depth: automatic ? source.depth + 1 : 0,
    source: source.id,
    ...(automatic ? { automatic: true } : {}),
  };
}
export function interrupt(g: Group, targets?: readonly string[], automatedOnly = false) {
  for (const m of g.messages) {
    if (
      (m.state === "queued" || m.state === "running") &&
      (!targets || targets.includes(m.sender)) &&
      (!automatedOnly || m.automatic)
    )
      m.state = "interrupted";
  }
}
export function transitionGroup(g: Group, a: GroupAction, c: Catalog) {
  ensure(!g.archived, "denied");
  switch (a.type) {
    case "edit": {
      ensure(!running(g) && !working(g), "limit");
      const draft = validatedDraft(a.draft, c);
      for (const existing of g.members) {
        const next = draft.members.find((v) => v.id === existing.id);
        ensure(
          next !== undefined ||
            !g.tasks.some((t) => t.member === existing.id && t.status === "draft"),
          "limit",
        );
      }
      Object.assign(g, draft);
      return;
    }
    case "send": {
      ensure(
        Array.isArray(a.targets) &&
          a.targets.every((target) => g.members.some((m) => m.id === target)),
      );
      const quote = a.quote
        ? g.messages.find((m) => m.id === a.quote && m.state === "done")
        : undefined;
      ensure(!a.quote || quote);
      ensure(a.all !== true || a.targets.length === 0);
      const recipients =
        a.all === true
          ? g.members.map((m) => m.id)
          : a.targets.length
            ? unique(a.targets)
            : [quote && g.members.some((m) => m.id === quote.sender) ? quote.sender : g.leader];
      ensure(currentTopic(g).tokens < currentTopic(g).budget, "limit");
      const message: GroupMessage = {
        id: randomUUID(),
        topic: g.topic,
        at: Date.now(),
        sender: "user",
        name: "",
        text: text(a.text, 20000),
        targets: recipients,
        state: "done",
        depth: a.all === true ? GROUP_HOPS : 0,
        ...(quote ? { quote: quote.id } : {}),
      };
      if (a.immediate) {
        interrupt(g, a.targets.length || a.all || quote ? recipients : undefined);
        if (!a.targets.length && !a.all && !quote) g.paused = true;
      }
      g.messages.push(
        message,
        ...recipients.map((id) => ({
          ...reply(g, memberOf(g, id), message, false),
          depth: message.depth,
        })),
      );
      return;
    }
    case "mode":
      ensure(["manual", "auto", "discussion"].includes(a.mode));
      if (a.mode === "discussion") ensure(!working(g), "limit");
      if (a.mode !== "auto") interrupt(g, undefined, true);
      g.mode = a.mode;
      return;
    case "pause":
      g.paused = true;
      interrupt(g);
      return;
    case "resume":
      g.paused = false;
      return;
    case "takeover":
      g.mode = "manual";
      g.paused = false;
      interrupt(g);
      return;
    case "retry": {
      const m = g.messages.find((v) => v.id === a.message);
      ensure(m && ["failed", "interrupted"].includes(m.state) && m.topic === g.topic);
      const source = g.messages.find((v) => v.id === m.source && v.state === "done");
      ensure(source && currentTopic(g).tokens < currentTopic(g).budget);
      const fresh = reply(g, memberOf(g, m.sender), source, false);
      fresh.depth = GROUP_HOPS;
      g.messages.push(fresh);
      return;
    }
    case "archive":
      ensure(!working(g), "limit");
      interrupt(g);
      g.archived = true;
      g.paused = true;
      return;
    case "topic": {
      ensure(!running(g) && !working(g), "limit");
      const topic = newTopic(text(a.title, 128));
      g.topics.push(topic);
      g.topic = topic.id;
      return;
    }
    case "selectTopic":
      ensure(!running(g) && !working(g) && g.topics.some((v) => v.id === a.topic), "limit");
      g.topic = a.topic;
      return;
    case "budget":
      ensure(
        Number.isSafeInteger(a.budget) &&
          a.budget > currentTopic(g).budget &&
          a.budget <= 2_000_000,
      );
      currentTopic(g).budget = a.budget;
      return;
    case "decision": {
      ensure(g.messages.some((m) => m.id === a.source && m.state === "done"));
      g.decisions.push({
        id: randomUUID(),
        title: text(a.title, 128),
        text: text(a.text, 8000),
        source: a.source,
        retired: false,
      });
      return;
    }
    case "retire": {
      const row = g.decisions.find((d) => d.id === a.decision && !d.retired);
      ensure(row);
      row.retired = true;
      return;
    }
    case "task":
      g.tasks.push({
        id: randomUUID(),
        topic: g.topic,
        status: "draft",
        ...validatedTask(g, a.draft),
      });
      return;
    case "editTask": {
      const task = groupTask(g, a.task);
      ensure(task.status === "draft" && task.topic === g.topic, "stale");
      const draft = validatedTask(g, a.draft, task.id);
      // Replace only the editable fields; a model proposal never implies authorization.
      const edited: GroupTask = {
        id: task.id,
        topic: task.topic,
        status: "draft",
        ...draft,
        ...(task.proposedBy ? { proposedBy: task.proposedBy } : {}),
      };
      g.tasks[g.tasks.indexOf(task)] = edited;
      return;
    }
    case "accept": {
      const t = groupTask(g, a.task);
      ensure(t.topic === g.topic && t.status === "done" && !t.stopRequested);
      t.accepted = true;
      return;
    }
    default:
      ensure(false);
  }
}
function validatedTask(g: Group, d: GroupTaskDraft, editing?: string): GroupTaskDraft {
  const member = memberOf(g, d.member);
  ensure(
    ["read", "write", "plan", "execute"].includes(d.mode) && member.capability !== "discussion",
  );
  ensure(!["write", "execute"].includes(d.mode) || member.capability === "write", "denied");
  validDependencyGraph(g, g.topic, editing, d.dependsOn);
  ensure(!d.source || g.messages.some((m) => m.id === d.source && m.state === "done"));
  return {
    member: member.id,
    mode: d.mode,
    title: text(d.title, 128),
    text: text(d.text, 16000),
    acceptance: text(d.acceptance, 8000, false),
    evidence: text(d.evidence, 8000, false),
    dependsOn: unique(d.dependsOn),
    ...(d.source ? { source: d.source } : {}),
  };
}
export interface TaskProposal {
  member: string;
  mode: GroupExecutionMode;
  title: string;
  text: string;
  acceptance: string;
  source: string;
}

/** A proposal has no execution identity, tool grant, reservation or launch. */
export function proposeTask(g: Group, m: GroupMessage, request: TaskProposal, c: Catalog) {
  const topic = currentTopic(g);
  if (
    g.mode !== "auto" ||
    g.paused ||
    g.archived ||
    m.state !== "done" ||
    m.topic !== g.topic ||
    m.depth >= GROUP_HOPS ||
    topic.tokens >= topic.budget ||
    request.source !== m.source ||
    !g.members.some((v) => v.id === m.sender)
  )
    return false;
  const target = g.members.find((v) => v.id === request.member);
  if (
    !target ||
    !c.models.some((v) => v.id === target.model) ||
    (["write", "execute"].includes(request.mode) && !c.writable)
  )
    return false;
  try {
    const draft = validatedTask(g, {
      member: request.member,
      mode: request.mode,
      title: request.title,
      text: request.text,
      acceptance: request.acceptance,
      evidence: "",
      source: m.id,
      dependsOn: [],
    });
    if (
      g.tasks.some(
        (t) =>
          t.topic === g.topic &&
          t.proposedBy === m.sender &&
          t.member === draft.member &&
          t.mode === draft.mode &&
          t.text === draft.text &&
          t.title === draft.title,
      )
    )
      return false;
    g.tasks.push({
      id: randomUUID(),
      topic: g.topic,
      status: "draft",
      proposedBy: m.sender,
      ...draft,
    });
    return true;
  } catch {
    return false;
  }
}
export function relay(
  g: Group,
  m: GroupMessage,
  request: { member: string; question: string; source: string },
) {
  const t = currentTopic(g);
  if (
    g.mode !== "auto" ||
    g.paused ||
    g.archived ||
    m.topic !== g.topic ||
    m.state !== "done" ||
    m.depth >= GROUP_HOPS ||
    t.automatic >= GROUP_AUTOMATIC ||
    t.tokens >= t.budget ||
    request.source !== m.source ||
    request.member === m.sender ||
    !g.members.some((v) => v.id === request.member) ||
    typeof request.question !== "string" ||
    !request.question.trim() ||
    request.question.length > 2000
  )
    return;
  // Repeated questions are not new evidence, even if a new control call has a new id.
  if (
    g.messages.some(
      (old) =>
        old.topic === m.topic &&
        old.sender === m.sender &&
        old.automatic &&
        old.targets.includes(request.member) &&
        old.text === request.question.trim(),
    )
  )
    return;
  const question: GroupMessage = {
    id: randomUUID(),
    topic: m.topic,
    at: Date.now(),
    sender: m.sender,
    name: m.name,
    ...(m.model ? { model: m.model } : {}),
    text: request.question.trim(),
    targets: [request.member],
    state: "done",
    depth: m.depth,
    source: m.id,
    automatic: true,
  };
  t.automatic++;
  g.messages.push(question, reply(g, memberOf(g, request.member), question, true));
}
export function nextReplies(g: Group): GroupMessage[] {
  if (g.paused || g.archived) return [];
  const busy = new Set(g.messages.filter((m) => m.state === "running").map((m) => m.sender));
  for (const t of g.tasks.filter((v) => ["running", "unknown"].includes(v.status)))
    busy.add(t.member);
  const room = Math.max(0, 2 - busy.size);
  const items: GroupMessage[] = [];
  for (const m of g.messages
    .filter((m) => m.state === "queued")
    .sort((a, b) => Number(!!a.automatic) - Number(!!b.automatic))) {
    if (items.length >= room) break;
    if (!busy.has(m.sender)) {
      items.push(m);
      busy.add(m.sender);
    }
  }
  return items;
}
