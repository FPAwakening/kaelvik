import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import {
  type CoreGateway,
  guardModel,
  inspectContext,
  spansForNotice,
} from "@kaelvik/agent-runtime";
import { compact, type Message } from "@kaelvik/engine";
import { dialog } from "electron";
import type { SessionPage, SessionSummary } from "../shared.js";
import { attachmentsFrom } from "./attachments.js";
import {
  type Conversation,
  contexts,
  ctx,
  emit,
  FREE,
  handle,
  hold,
  type Queued,
  release,
} from "./context.js";
import { market } from "./extras-ipc.js";
import type { Host } from "./host.js";
import { t } from "./i18n.js";
import { validMarketProcedure } from "./market-runtime.js";
import { readMemory, updateMemory } from "./recent.js";
import { charsOf, clipForView, Recent } from "./session-cache.js";
import { completeHistory, contiguousPage } from "./session-history.js";
import { conversationMarkdown } from "./session-marks.js";
import type { StoredSession } from "./sessions.js";
import { inStore } from "./store-queue.js";
import type { Worktree } from "./worktrees.js";

/**
 * The conversation on screen: sending, steering, modes, rewinding, listing,
 * opening and deleting conversations — and the machinery that brings a stored
 * one back (tail read first, the rest behind it).
 *
 * index.ts fills `host` by calling `registerSessionIpc` at start-up; the
 * exported functions below it still calls (opening a conversation while
 * switching projects, cloning into the store) run only afterwards.
 */
let host: Host;

/** Conversations being put away, until what they last said is stored. */
export const retiring = new Map<string, Promise<void>>();
/** Conversations closed lately, whole, so going back to one does not read the store again. */
export const closedRecently = new Recent<{ project: string; session: StoredSession }>(
  48_000_000,
  6,
  (entry) => charsOf(entry.session.messages),
);
/** How many messages from its end a stored conversation is first opened with. */
const TAIL = 120;
/** Reads begun when the pointer rested on a conversation, keyed like `tails`. */
const prefetching = new Map<
  string,
  Promise<Awaited<ReturnType<CoreGateway["readSession"]>> | undefined>
>();
/** The ends of stored conversations the pointer rested on, by project and id. */
const tails = new Recent<Awaited<ReturnType<CoreGateway["readSession"]>>>(16_000_000, 8, (page) =>
  charsOf(page.messages as Message[]),
);
const PERF = process.env.KAELVIK_PERF === "1";

/** Drops this conversation's cached reads: what is remembered about it must be read again. */
export function forgetCached(id: string): void {
  closedRecently.drop(id);
  for (const each of contexts)
    if (each.workspace !== undefined) tails.drop(`${each.workspace}\0${id}`);
}

const VIEW = 150;
const VIEW_BACK = 40;

function view(c: Conversation, before: number): SessionPage {
  // `before` and `start` count from the conversation's first message, loaded or not.
  const end = Math.max(0, before - c.missing);
  const floor = Math.max(0, end - VIEW);
  let start = floor;
  while (start > 0 && start > floor - VIEW_BACK && c.history[start]?.role !== "user") start -= 1;
  // Not on a user message: begin on the model's message, never on a tool result cut from its call.
  if (c.history[start]?.role !== "user") {
    while (start < end && c.history[start]?.role === "tool") start += 1;
  }
  const { messages, clipped } = clipForView(c.history.slice(start, end));
  return { messages, start: start + c.missing, ...(clipped.length > 0 ? { clipped } : {}) };
}

/** What the window needs to show a conversation: what was said, and, if it is working, what has happened since. */
function snapshot(c: Conversation): SessionPage {
  const busy = c.running !== undefined;
  const replay = busy ? [...c.replay] : [];
  for (const snapshot of c.rolledBack ?? [])
    replay.push({ type: "rolled", snapshot, status: "rolled_back" });
  if (c.queue.length > 0) replay.push({ type: "queue", items: c.queue.map(host.queuedLabel) });
  if (c.retryWrite !== undefined)
    replay.push({ type: "notice", text: t("main.session.writeFail") });
  return {
    id: c.id,
    ...view(c, busy ? c.base : c.missing + c.history.length),
    resume: { replay, flow: host.flowState(c) },
  };
}

/** A message's text, whatever shape its content takes. */
function messageText(message: Message): string {
  return typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/** With KAELVIK_PERF=1, how long each step of opening a conversation takes goes to the log. */
function perfClock(label: string): (step: string) => void {
  const start = performance.now();
  return (step) => {
    if (PERF) console.log(`PERF ${label} ${step} ${(performance.now() - start).toFixed(1)}`);
  };
}

function sessionForText(text: unknown): Conversation | undefined {
  if (typeof text !== "string" || text.trim() === "") return undefined;
  if (ctx().active === undefined) {
    emit({
      type: "run_end",
      reason: "error",
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      error: t("main.workspace.choose"),
    });
    return undefined;
  }
  return ctx().active;
}

/** A fresh conversation. The one on screen, if it is still working, carries on in the background. */
export async function newConversation(
  options: unknown,
): Promise<{ ok: boolean; id?: string; message?: string }> {
  if (ctx().workspace === undefined) return { ok: true };
  let tree: Worktree | undefined;
  if ((options as { worktree?: unknown } | undefined)?.worktree === true) {
    try {
      tree = await host.worktrees.create(ctx().workspace ?? "", randomUUID());
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
  await host.leave();
  const fresh = await host.createConversation(undefined, tree);
  ctx().active = fresh;
  host.rememberSession(fresh.id);
  hold();
  emit({ type: "sessions" });
  return { ok: true, id: fresh.id };
}

/**
 * A stored conversation brought back to work on. One closed a moment ago comes from memory;
 * otherwise its end is read first and the rest follows in the background, so it opens as fast
 * whether it has ten messages or ten thousand.
 */
export async function restoreConversation(
  core: CoreGateway,
  project: string,
  id: string,
  mark: (step: string) => void = () => undefined,
): Promise<Conversation | undefined> {
  // Closed a moment ago: its saves must be in before it is read again.
  await retiring.get(id);
  const kept = closedRecently.take(id);
  if (kept !== undefined && kept.project === project) {
    mark("from memory");
    return host.createConversation(kept.session);
  }
  // Its end first, read in one go (or already read when the pointer rested on it); what
  // came before follows in the background. Opening costs the same however long it is.
  const key = `${project}\0${id}`;
  // Clicked while the pointer's read is still under way: that read is the one used.
  const tail =
    tails.take(key) ??
    (await prefetching.get(key)) ??
    (await core.readSession(id, undefined, TAIL).catch(() => undefined));
  tails.drop(key);
  mark(`tail ${tail?.messages.length ?? 0}/${tail?.total ?? 0}`);
  if (tail === undefined || !contiguousPage(tail)) return undefined;
  const from: StoredSession = {
    id,
    title: tail.title,
    workspace: project,
    createdAt: 0,
    updatedAt: 0,
    messages: tail.messages as Message[],
    revision: tail.revision,
    ...(tail.checkpoint === null || tail.checkpoint === undefined
      ? {}
      : { checkpoint: tail.checkpoint as NonNullable<StoredSession["checkpoint"]> }),
    ...(tail.parent !== undefined && tail.fork !== undefined
      ? { parent: tail.parent, fork: tail.fork }
      : {}),
  };
  const older =
    tail.start > 0
      ? {
          count: tail.start,
          // Through the project's core, which also answers the next click: in small pieces, and
          // given up once the conversation is put away, so a click never queues behind it.
          read: (c: Conversation) =>
            host
              .readConversation(core, id, tail.start, () => host.live.get(id) === c, 200, tail)
              .then((found) => {
                mark("rest read");
                return found?.messages ?? [];
              }),
        }
      : undefined;
  return host.createConversation(from, undefined, older);
}

export async function openConversation(
  id: unknown,
  mark: (step: string) => void = () => undefined,
): Promise<SessionPage | null> {
  const core = ctx().gateway;
  const project = ctx().workspace;
  if (typeof id !== "string" || core === undefined || project === undefined) return null;
  let target = id === ctx().active?.id ? ctx().active : host.live.get(id);
  if (
    target !== undefined &&
    (target.project !== project ||
      contexts.some((each) => each !== ctx() && each.active === target))
  )
    return null;
  if (target === undefined) {
    if (!host.storing()) return null;
    target = await restoreConversation(core, project, id, mark);
    if (target === undefined) return null;
    mark("created");
  }
  if (target !== ctx().active) {
    // The one on screen is put away in the background: its core closing need not hold this up.
    void host.leave().catch(() => undefined);
  }
  ctx().active = target;
  host.rememberSession(target.id);
  hold();
  const page = snapshot(target);
  mark("snapshot");
  return page;
}

async function ready(c: Conversation): Promise<boolean> {
  if (!(await completeHistory(c))) {
    host.tell(c, { type: "notice", text: t("main.session.readFail") });
    return false;
  }
  if (c.running === undefined) {
    await c.writes;
    if (
      c.retryWrite !== undefined &&
      c.session !== undefined &&
      !(await host.saveConversation(c, c.session, c.history))
    )
      return false;
  }
  return ctx().active === c && host.live.get(c.id) === c && !c.rewinding;
}

/**
 * Hands a message to the run in progress. It appears in the thread straight
 * away, so the person sees it was received and what it is waiting behind;
 * the run reads it at its next step.
 */
function steerIn(c: Conversation, item: Queued): void {
  c.queue.unshift({ ...item, steer: true });
  // Interrupting is the point of steering: the reply being written or the
  // command running is cut short, and the model reads the message and decides
  // whether the work continues or changes course. Between operations the
  // signal stays tripped, so the next one is interrupted as it starts.
  c.steering?.trip();
  host.tell(c, { type: "queue", items: c.queue.map(host.queuedLabel) });
  host.tell(c, {
    type: "steer_pending",
    id: item.id,
    text: item.text,
    ...host.shownAttachments(item.attachments),
  });
}

async function submit(
  text: unknown,
  attachments: unknown,
  id: unknown,
  steer: boolean,
): Promise<boolean> {
  const c = sessionForText(text);
  if (
    c === undefined ||
    typeof text !== "string" ||
    (id !== undefined && id !== c.id) ||
    !(await ready(c))
  )
    return false;
  if (c.runtimeChanging) {
    host.tell(c, { type: "notice", text: t("main.market.runtimeBusy") });
    return false;
  }
  if (!c.running && c.browser) {
    const valid = await c.browser.validatePaneHandoff();
    if (ctx().active !== c || c.rewinding) return false;
    if (!valid) {
      host.tell(c, { type: "notice", text: t("panel.preview.stale") });
      return false;
    }
  }
  const items = attachmentsFrom(attachments);
  if (!steer || c.running === undefined) {
    void host.send(c, text, items);
  } else {
    // Nothing is cut short: the run takes the message in at its next step,
    // beside whatever the command or reply in progress produces.
    steerIn(c, { id: randomUUID(), text, attachments: items });
  }
  return true;
}

/** The conversation domain's IPC surface. */
export function registerSessionIpc(h: Host): void {
  host = h;

  handle("session:send", (text: unknown, attachments: unknown, id: unknown) =>
    submit(text, attachments, id, false),
  );

  /** Makes this message the next thing the run in progress reads: it goes in at the
   * run's next step, so it guides the work without throwing away what is under way. */
  handle("session:steer", (text: unknown, attachments: unknown, id: unknown) =>
    submit(text, attachments, id, true),
  );
  handle("session:mode", async (next: unknown, procedure: unknown) => {
    const c = ctx().active;
    if (c !== undefined && !c.runtimeChanging) {
      const chosen =
        next === "sop" && typeof procedure === "string"
          ? { mode: "sop" as const, procedure, step: 0 }
          : { ...FREE, mode: next === "plan" ? ("plan" as const) : ("agent" as const) };
      if (c.running === undefined) {
        if (c.marketProcedure) {
          c.runtimeChanging = true;
          try {
            await market.saveRuntimeSelection(c.project, c.id, "sop", null);
            delete c.marketProcedure;
          } finally {
            delete c.runtimeChanging;
          }
        }
        c.flow = chosen;
        c.pendingFlow = undefined;
        await host.applyFlow(c);
      } else {
        // The system instructions and step membership of the run in progress are
        // already fixed. The choice is applied before the next message starts.
        c.pendingFlow = chosen;
      }
    }
    return host.flowState();
  });
  handle("session:approval:get", () => host.approval());
  handle("session:approval", (mode: unknown) => {
    host.setApproval(mode === "auto" ? "auto" : "ask");
    // Under "逐条确认" the core also asks before a call changes a file, so the answer can come with the diff.
    for (const core of host.cores())
      void core.setAskWrites(host.approval() === "ask").catch(() => undefined);
    emit({ type: "approval_mode", mode: host.approval() });
    return host.approval();
  });
  handle("flow:approve", async (edited: unknown) => {
    const c = ctx().active;
    if (c === undefined || !(await ready(c)) || c.running !== undefined || c.flow.mode === "agent")
      return host.flowState();
    if (c.runtimeChanging) return host.flowState();
    if (!(await validMarketProcedure(market, c, host.policy()))) {
      await host.applyFlow(c);
      host.tell(c, { type: "notice", text: t("main.market.runtimeRevoked") });
      return host.flowState();
    }
    const last = c.history.at(-1);
    const proposed =
      last?.role === "assistant"
        ? last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
        : "";
    const step = c.step;
    // Only a plan (not a procedure step's output) can be edited before it is approved.
    const revised =
      step === undefined &&
      typeof edited === "string" &&
      edited.trim() !== "" &&
      edited !== proposed
        ? edited.slice(0, 20_000)
        : undefined;
    const text = revised === undefined ? proposed : t("main.approve.revised", { text: revised });
    const title =
      step === undefined
        ? t("main.approve.plan")
        : `${step.procedure} ${step.index + 1}/${step.total} ${step.title}`;
    await c.boot;
    await c.core.recordApproval(title, text, host.account.user?.login);
    let message: string | undefined;
    if (step === undefined) {
      c.flow = { ...FREE };
      message =
        revised === undefined
          ? t("main.approve.go")
          : t("main.approve.goRevised", { text: revised });
    } else if (step.index + 1 < step.total) {
      c.flow = { ...c.flow, step: step.index + 1 };
    } else {
      c.flow = { ...FREE };
      if (c.marketProcedure) {
        await market.saveRuntimeSelection(c.project, c.id, "sop", null);
        delete c.marketProcedure;
      }
    }
    await host.applyFlow(c);
    if (c.step !== undefined) {
      message = t("main.approve.nextStep", { n: c.step.index + 1, title: c.step.title });
    }
    if (message !== undefined) {
      void host.send(c, message);
    }
    // A procedure that has just ended may have held back a policy update.
    if (c.flow.mode === "agent" && message === undefined) void host.syncPolicy("server");
    return host.flowState();
  });
  handle("session:abort", () => {
    // Stopping means stopping: nothing that was waiting starts afterwards.
    const c = ctx().active;
    if (c === undefined) return;
    c.paused = false;
    host.clearQueue(c);
    c.running?.abort();
  });
  handle("session:pause", () => {
    // Pausing stops the run but keeps the waiting messages; the next send carries on.
    const c = ctx().active;
    if (c === undefined) return;
    c.paused = true;
    c.running?.abort();
  });
  handle("session:effort:get", () => ctx().active?.effort ?? "");
  handle("session:effort", (value: unknown) => {
    const c = ctx().active;
    if (c === undefined) return;
    // Applies from the next request, like a mode picked during a run.
    if (value === "low" || value === "medium" || value === "high") c.effort = value;
    else delete c.effort;
  });
  // `/compact`: the older part of the conversation is summarized now rather than
  // when the window fills; the newest exchanges stay verbatim.
  handle("session:inspect-context", async (id: unknown, query: unknown) => {
    const c = ctx().active;
    if (
      !c ||
      id !== c.id ||
      typeof query !== "string" ||
      query.length > 48 ||
      c.rewinding ||
      !(await completeHistory(c)) ||
      ctx().active !== c ||
      host.live.get(c.id) !== c ||
      c.rewinding
    )
      return null;
    return inspectContext(c.history, c.session?.checkpoint, query);
  });
  handle("session:compact", async () => {
    const c = ctx().active;
    if (c !== undefined && !(await ready(c)))
      return { ok: false, message: t("main.session.readFail") };
    if (c === undefined || c.session === undefined || c.history.length < 3) {
      return { ok: false, message: t("main.compact.tooShort") };
    }
    if (c.running !== undefined) return { ok: false, message: t("main.compact.busy") };
    const raw = host.summaryModel() ?? host.model();
    if (raw === undefined) return { ok: false, message: t("main.compact.noModel") };
    // The whole conversation goes out for summarizing; scrub it like any request.
    const client = guardModel(raw, {
      internalDomains: () => host.policy().network.allow,
      ...(c.redactor === undefined ? {} : { redactor: c.redactor }),
      onRedaction: (_count, spans) => host.tell(c, { type: "masked", ...spansForNotice(spans) }),
    });
    const session = c.session;
    const before = session.checkpoint?.upTo ?? 0;
    const window = host.contextWindow();
    const history = c.history;
    const result = await compact(
      client,
      c.history,
      session.checkpoint,
      { maxInputTokens: window, keepTokens: Math.min(4000, window * 0.1) },
      new AbortController().signal,
    );
    if (
      ctx().active !== c ||
      c.running !== undefined ||
      c.history !== history ||
      (session.checkpoint?.upTo ?? 0) !== before
    )
      return { ok: false, message: t("main.compact.busy") };
    if (result.checkpoint.upTo <= before) {
      return { ok: false, message: t("main.compact.keepAll") };
    }
    session.checkpoint = result.checkpoint;
    if (!(await host.saveConversation(c, session, c.history)))
      return { ok: false, message: t("main.session.writeFail") };
    return {
      ok: true,
      message: result.fallback
        ? t("main.compact.fail", { n: result.checkpoint.upTo - before })
        : t(result.checkpoint.receipt?.partial ? "main.compact.partial" : "main.compact.done", {
            n: result.checkpoint.upTo - before,
          }),
    };
  });
  handle("session:unqueue", async (id: unknown, action: unknown) => {
    const c = ctx().active;
    if (c === undefined || typeof id !== "string" || (action === "steer" && !(await ready(c))))
      return null;
    const index = c.queue.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const [item] = c.queue.splice(index, 1);
    if (item === undefined) return null;
    if (action === "steer") {
      if (c.running === undefined) void host.send(c, item.text, item.attachments);
      else {
        steerIn(c, item);
        return null;
      }
    }
    host.tell(c, { type: "queue", items: c.queue.map(host.queuedLabel) });
    return action === "edit" ? { text: item.text, attachments: item.attachments } : null;
  });
  /** Wait for the parent to be durable before touching either its files or its lineage. */
  handle("session:rewind", async (input: unknown) => {
    const { start, ord } = (input ?? {}) as { start?: unknown; ord?: unknown };
    const c = ctx().active;
    if (typeof start !== "number" || typeof ord !== "number" || c === undefined) return null;
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isSafeInteger(ord) ||
      ord < 0 ||
      c.rewinding
    )
      return null;
    return host.serially(async () => {
      if (ctx().active !== c || !(await ready(c)) || c.running !== undefined || c.queue.length > 0)
        return null;
      // The page counts turns, not history: `ord` is the user message's place among
      // those on screen, which start `start` messages into the history.
      let index = -1;
      let seen = 0;
      for (let i = 0; i < c.history.length; i += 1) {
        const message = c.history[i];
        // A request to continue a cut-off reply is not one of the person's messages on the page.
        if (message?.role !== "user" || message.continuation === true) continue;
        if (i < start) continue;
        if (seen === ord) {
          index = i;
          break;
        }
        seen += 1;
      }
      if (index < 1) return null;
      c.rewinding = true;
      try {
        const snapshots = new Map<string, string>();
        for (const message of c.history.slice(index)) {
          if (message.role !== "tool") continue;
          type Change = { snapshot?: unknown; path?: unknown };
          const details = message.details as { review?: Change; reviews?: Change[] } | undefined;
          for (const change of [
            details?.review,
            ...(Array.isArray(details?.reviews) ? details.reviews : []),
          ]) {
            if (typeof change?.snapshot !== "string" || c.rolledBack?.has(change.snapshot))
              continue;
            snapshots.set(
              change.snapshot,
              typeof change.path === "string" ? change.path : change.snapshot,
            );
          }
        }
        await c.boot;
        let done = 0;
        for (const [snapshot, path] of [...snapshots].reverse()) {
          const status = await c.core.rollback(snapshot).catch(() => "unknown");
          host.tell(c, { type: "rolled", snapshot, status });
          if (status !== "rolled_back") {
            const reason =
              status === "conflict"
                ? t("change.settled.conflict")
                : status === "denied"
                  ? t("change.settled.denied")
                  : t("change.settled.unknown");
            host.tell(c, {
              type: "notice",
              text: t("main.session.rewindFail", { done, total: snapshots.size, path, reason }),
            });
            return null;
          }
          c.rolledBack ??= new Set();
          c.rolledBack.add(snapshot);
          done++;
        }
        // The store only grows, so the rewind continues as a new conversation seeded with the prefix.
        const branch = await host.createConversation();
        branch.history = [...c.history.slice(0, index)];
        branch.title = c.title === "" ? t("main.branch.rewind") : c.title;
        branch.session = {
          id: branch.id,
          title: branch.title,
          workspace: ctx().workspace ?? "",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messages: [],
          parent: c.id,
          fork: index,
        };
        if (!(await host.saveConversation(branch, branch.session, branch.history))) {
          host.tell(c, { type: "notice", text: t("main.session.writeFail") });
          return null;
        }
        emit({ type: "sessions" });
        return branch.id;
      } finally {
        delete c.rewinding;
      }
    });
  });
  /** A fresh conversation. The one on screen, if it is still working, carries on in the background. */
  handle("session:new", (options: unknown) => host.serially(() => newConversation(options)));
  /** The window has put a conversation on screen and is ready for what happens in it. */
  handle("session:ready", (id: unknown) => {
    if (id === undefined || ctx().active?.id === id) release();
  });
  handle("sessions:search", async (query: unknown) => {
    const core = ctx().gateway;
    const term = typeof query === "string" ? query.trim().toLowerCase() : "";
    if (core === undefined || term === "" || !host.storing()) return [];
    const listed = await core.listSessions().catch(() => []);
    const hits: { id: string; title: string; updatedAt: number; snippet: string }[] = [];
    for (const item of listed.slice(0, 50)) {
      const found = await host.readConversation(core, item.id).catch(() => undefined);
      if (found === undefined) continue;
      const text = found.messages
        .map(messageText)
        .find((body) => body.toLowerCase().includes(term));
      if (text === undefined) continue;
      const at = text.toLowerCase().indexOf(term);
      hits.push({
        id: item.id,
        title: item.title,
        updatedAt: item.updatedAt,
        snippet: text.slice(Math.max(0, at - 60), at + term.length + 80).replace(/\s+/g, " "),
      });
    }
    return hits;
  });
  handle("sessions:list", async () => {
    const core = ctx().gateway;
    if (core === undefined) return [];
    // The writes still landing, the store's list, the marks and the worktrees are
    // independent of one another: waiting for them together costs the slowest, not the sum.
    const draining = Promise.all([...host.live.values()].map((c) => c.writes));
    const listing = draining.then(() =>
      host.storing() ? core.listSessions().catch(() => []) : [],
    );
    const marking = host.marks.all();
    const treeing = host.worktrees.list(ctx().workspace ?? "").catch(() => []);
    await draining;
    const saved = await listing;
    // Conversations at work that have not finished a turn yet are not in the store, but are in the list.
    const unsaved: SessionSummary[] = [...host.live.values()]
      .filter(
        (c) =>
          c.project === ctx().workspace &&
          (c.running !== undefined || c.queue.length > 0 || c.retryWrite !== undefined) &&
          !saved.some((item) => item.id === c.id),
      )
      .map((c) => ({ id: c.id, title: c.title, updatedAt: Date.now() }));
    const marked = await marking;
    const trees = new Map((await treeing).map((tree) => [tree.session, tree.branch]));
    // Kept for the sidebar, which shows them under this project while another one is open.
    const project = ctx().workspace;
    if (project !== undefined) {
      const latest = [...unsaved, ...saved]
        .filter((item) => marked[item.id]?.archived !== true)
        .sort((x, y) => y.updatedAt - x.updatedAt)
        .slice(0, 8)
        .map(({ id, title, updatedAt }) => ({ id, title: marked[id]?.title ?? title, updatedAt }));
      if (
        JSON.stringify(readMemory(host.memoryFile()).sessions?.[project]) !== JSON.stringify(latest)
      ) {
        void updateMemory(host.memoryFile(), (memory) => ({
          ...memory,
          sessions: { ...memory.sessions, [project]: latest },
        })).catch(() => undefined);
      }
    }
    return [...unsaved, ...saved].map((item) => {
      const { id, title: own, updatedAt } = item;
      const c = host.live.get(id);
      const mark = marked[id] ?? {};
      const title = mark.title ?? own;
      const extra = {
        ...(mark.pinned === true ? { pinned: true } : {}),
        ...(mark.archived === true ? { archived: true } : {}),
        ...(trees.has(id) ? { branch: trees.get(id) as string } : {}),
        ...(item.parent !== undefined && item.fork !== undefined
          ? { parent: item.parent, fork: item.fork }
          : {}),
      };
      const state =
        c === undefined || (c.running === undefined && c === ctx().active)
          ? undefined
          : c.running === undefined
            ? "jobs"
            : c.waiting > 0
              ? "waiting"
              : "running";
      return { id, title, updatedAt, ...extra, ...(state === undefined ? {} : { state }) };
    });
  });
  /** Renames, pins or archives a conversation. */
  handle("sessions:mark", async (id: unknown, change: unknown) => {
    if (typeof id !== "string") return;
    await host.marks.set(id, change);
    emit({ type: "sessions" });
  });
  /** Copies the saved transcript into a branch at its end, without undoing anything. */
  handle("sessions:clone", async (id: unknown) => {
    const core = ctx().gateway;
    if (typeof id !== "string" || core === undefined || !host.storing()) return null;
    // Clone what is durable, not a half-written turn: first let queued saves land.
    const active = host.live.get(id);
    await active?.writes;
    if (
      active?.retryWrite !== undefined ||
      (active !== undefined && !(await completeHistory(active)))
    )
      return null;
    const found = await host.readConversation(core, id).catch(() => undefined);
    if (found === undefined) return null;
    const title = (await host.marks.all())[id]?.title ?? found.title;
    const copy = randomUUID();
    try {
      await inStore(() =>
        core.appendSession(copy, title, 0, found.messages, found.checkpoint, {
          parent: id,
          fork: found.messages.length,
        }),
      );
    } catch (error) {
      console.error(
        "Copying the conversation failed:",
        error instanceof Error ? error.message : error,
      );
      return null;
    }
    emit({ type: "sessions" });
    return copy;
  });
  /** Saves a conversation as Markdown where the person chooses. */
  handle("sessions:export", async (id: unknown) => {
    const core = ctx().gateway;
    const shown = ctx().window;
    if (typeof id !== "string" || core === undefined || shown === undefined) return null;
    const c = host.live.get(id);
    if (c !== undefined && !(await completeHistory(c))) {
      host.tell(c, { type: "notice", text: t("main.session.readFail") });
      return null;
    }
    const found =
      c !== undefined
        ? { title: c.title, messages: c.history }
        : host.storing()
          ? await host.readConversation(core, id)
          : undefined;
    if (found === undefined) return null;
    // Export carries content out of the sealed store: a deny rule on
    // `session_export` (or a role that may not act) refuses it, and either
    // outcome goes on the audit record (FR-DS-06).
    const permitted = await core
      .hostTools(["session_export"], true)
      .catch(() => ["session_export"]);
    if (!permitted.includes("session_export")) {
      await dialog.showMessageBox(shown, { message: t("main.export.denied") });
      return null;
    }
    const title = (await host.marks.all())[id]?.title ?? found.title;
    const picked = await dialog.showSaveDialog(shown, {
      defaultPath: `${(title || t("main.session.untitled")).replace(/[\\/:*?"<>|]/g, "_").slice(0, 60)}.md`,
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    if (picked.canceled || picked.filePath === undefined) return null;
    const user = host.account.user;
    const by =
      user === undefined
        ? undefined
        : user.name === "" || user.name === user.login
          ? user.login
          : `${user.name} (${user.login})`;
    await writeFile(
      picked.filePath,
      conversationMarkdown(title, found.messages, new Date(), { by, id }),
    );
    // Content leaves the store and the workspace here: put the export on the record.
    await core.recordSessionExport(id, picked.filePath).catch(() => undefined);
    return picked.filePath;
  });
  handle("sessions:open", (id: unknown) => {
    const mark = perfClock("open");
    const here = ctx();
    const ticket = ++here.opening;
    return host.serially(async () => {
      // Clicked past already: the window wants another one, which is opened instead.
      if (ticket !== here.opening) return null;
      mark("queued");
      const page = await openConversation(id, mark);
      if (PERF && page !== null)
        mark(`bytes=${JSON.stringify(page).length} messages=${page.messages.length}`);
      return page;
    });
  });
  /** The end of a stored conversation, read when the pointer rests on it in the list. */
  handle("sessions:prefetch", async (id: unknown) => {
    const core = ctx().gateway;
    const project = ctx().workspace;
    if (typeof id !== "string" || core === undefined || project === undefined || !host.storing())
      return;
    const key = `${project}\0${id}`;
    if (host.live.has(id) || closedRecently.get(id) !== undefined || tails.get(key) !== undefined)
      return;
    if (prefetching.has(key)) return;
    const reading = (async () => {
      await retiring.get(id);
      return core.readSession(id, undefined, TAIL).catch(() => undefined);
    })();
    prefetching.set(key, reading);
    const tail = await reading.finally(() => prefetching.delete(key));
    if (tail !== undefined) tails.put(key, tail);
  });
  /** The whole of a tool result the window was given cut down. */
  handle("sessions:output", async (toolCallId: unknown, sessionId: unknown, index: unknown) => {
    const c = ctx().active;
    if (
      typeof toolCallId !== "string" ||
      c === undefined ||
      c.id !== sessionId ||
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index < 0
    )
      return null;
    if (!(await completeHistory(c))) {
      host.tell(c, { type: "notice", text: t("main.session.readFail") });
      return null;
    }
    const found = c.history[index];
    return ctx().active === c && found?.role === "tool" && found.toolCallId === toolCallId
      ? found.content
      : null;
  });
  handle("sessions:current", () => {
    const c = ctx().active;
    return c === undefined ? null : snapshot(c);
  });
  handle("sessions:earlier", async (before: unknown) => {
    const c = ctx().active;
    if (c === undefined) return { messages: [], start: 0 };
    // Earlier than the end it was opened with: read the rest of it now, then wait for it.
    if (!(await completeHistory(c))) {
      host.tell(c, { type: "notice", text: t("main.session.readFail") });
      return { messages: [], start: c.missing };
    }
    return view(
      c,
      typeof before === "number" ? Math.max(0, Math.min(before, c.history.length)) : 0,
    );
  });
  handle("sessions:delete", (id: unknown) => host.serially(() => host.deleteConversation(id)));
  handle("review:rollback", async (snapshot: unknown) => {
    // Undone by the conversation that made the change, and not while it is still making others.
    const c = ctx().active;
    if (typeof snapshot !== "string" || c === undefined || c.running !== undefined || c.rewinding)
      return "denied";
    await c.boot;
    if (ctx().active !== c || c.running !== undefined || c.rewinding) return "denied";
    const status = await c.core.rollback(snapshot);
    if (status === "rolled_back") {
      c.rolledBack ??= new Set();
      c.rolledBack.add(snapshot);
    }
    return status;
  });
  handle("approval:answer", (id: unknown, approved: unknown, detail: unknown) => {
    if (typeof id !== "number") return;
    const given = (detail ?? {}) as {
      reason?: unknown;
      command?: unknown;
      answer?: unknown;
      answers?: unknown;
    };
    const text = (value: unknown, limit: number) =>
      typeof value === "string" && value.trim() !== "" ? value.slice(0, limit) : undefined;
    host.approvals.get(id)?.(
      approved === "session" || approved === "always" ? approved : approved === true,
      {
        reason: text(given.reason, 500),
        command: text(given.command, 8000),
        // What the person picked or typed for a question the agent asked.
        answer: text(given.answer, 4000),
        // One answer per question when a card asked several at once.
        answers: Array.isArray(given.answers)
          ? given.answers
              .map((one) => (typeof one === "string" ? one.slice(0, 4000) : ""))
              .slice(0, 8)
          : undefined,
      },
    );
  });
}
