import { setTimeout as delay } from "node:timers/promises";
import { gitBranch } from "@kaelvik/agent-runtime";
import type { Message } from "@kaelvik/engine";
import type {
  GroupMeetingLink,
  GroupMeetingReturn,
  Meeting,
  MeetingContext,
  MeetingRequest,
  MeetingStream,
  MeetingTarget,
  MeetingTask,
  MeetingView,
} from "../meetings.js";
import { ctx, handle, runForProject } from "./context.js";
import type { GroupMeetingBridge } from "./group-meeting.js";
import type { Host } from "./host.js";
import { t } from "./i18n.js";
import { conversationExcerpt } from "./meeting-context.js";
import {
  createMeeting,
  dispatch,
  ensure,
  queuedInput,
  type RecordState,
  receive,
  settle,
  transition,
} from "./meeting-domain.js";
import {
  getMeetingTaskStatus,
  MeetingExecutionError,
  startMeetingExecution,
} from "./meeting-execution.js";
import {
  discuss,
  MeetingRetry,
  meetingCatalog,
  meetingGuard,
  type ResolveModel,
} from "./meeting-model.js";
import { MeetingRecords } from "./meeting-records.js";
import { completeHistory } from "./session-history.js";

function identity(host: Host, project: string) {
  ensure(
    project && project === ctx().workspace && host.policy().project?.role !== "none",
    "denied",
  );
  return JSON.stringify([project, host.account.user?.login ?? "", host.serverAtStart.url]);
}

function visible(
  value: RecordState,
  streams?: Map<string, MeetingStream>,
  returned?: string,
): Meeting {
  const {
    suspended: _suspended,
    order: _order,
    fill: _fill,
    firstId: _first,
    groupOrigin,
    ...m
  } = value;
  if (groupOrigin)
    m.groupLink = {
      group: groupOrigin.group,
      topic: groupOrigin.topic,
      ...(returned ? { returned } : {}),
    };
  if (m.status === "running" && streams)
    m.live = [...streams.values()].filter((v) => m.pending.includes(v.seat));
  return m;
}
type Update = Pick<MeetingTask, "sessionId" | "status" | "result">;

export function registerMeetingIpc(host: Host, resolve: ResolveModel, groups: GroupMeetingBridge) {
  const stores = new Map<string, MeetingRecords>();
  type Job = {
    controller: AbortController;
    streams: Map<string, MeetingStream>;
    latest: RecordState;
  };
  const jobs = new Map<string, Job>();
  const returning = new Map<string, number>();
  const deleting = new Set<string>();
  function records(project: string) {
    const scope = identity(host, project);
    let store = stores.get(scope);
    if (!store) {
      store = new MeetingRecords(scope);
      stores.set(scope, store);
    }
    return store;
  }
  function assertScope(store: MeetingRecords, project: string, m?: RecordState) {
    ensure(identity(host, project) === store.scope, "denied");
    if (m?.groupOrigin) ensure(groups.scope(project) === m.groupOrigin.scope, "denied");
  }
  async function find(store: MeetingRecords, project: string, id: string) {
    const m = (await store.list()).find((row) => row.id === id);
    ensure(m, "stale");
    assertScope(store, project, m);
    return m;
  }
  function lockKey(store: MeetingRecords, id: string) {
    return JSON.stringify([store.scope, id]);
  }
  function boundedMinutes(text: string) {
    // Mask before truncation. Never split the trailing UTF-16 surrogate.
    return meetingGuard(host)
      .mask(text)
      .slice(0, 8000)
      .replace(/[\uD800-\uDBFF]$/, "");
  }
  function target(project: string): MeetingTarget {
    const info = host.info();
    return {
      branch: gitBranch(project) ?? "",
      approval: host.approval(),
      policy: host.policy().version,
      child: info.viaGateway ? info.modelId : (host.settings.profile("explore")?.id ?? ""),
    };
  }
  async function advance(store: MeetingRecords, project: string, job: Job) {
    const { controller, streams } = job;
    const { signal } = controller;
    const initial = job.latest;
    // Kept for the whole job: a second attempt the budget defers to a later pass is still the second.
    const retried = new Set<string>();
    while (job.latest.status === "running" && !signal.aborted) {
      const snapshot = job.latest;
      const queue = snapshot.pending.filter((id) => !snapshot.failures?.some((f) => f.seat === id));
      const batch = { reserved: 0 };
      const models = new Map<string, string[]>();

      for (const seat of queue) {
        const model = snapshot.seats.find((s) => s.id === seat)?.model ?? snapshot.host;
        models.set(model, [...(models.get(model) ?? []), seat]);
      }
      const speak = async (seat: string, again?: { rejected: boolean }): Promise<void> => {
        const base = job.latest;
        const turn = `${base.round} ${base.phase} ${seat}`;
        const stream: MeetingStream = {
          seat,
          started: Date.now(),
          thinking: false,
          text: "",
          ...(again ? { retrying: true } : {}),
        };
        streams.set(seat, stream);
        const work = structuredClone(base);
        let failure = "";
        let wait: number | undefined;
        let rejected = false;
        let retry = false;
        let response: Awaited<ReturnType<typeof discuss>>;
        const choices = meetingCatalog(host);
        try {
          assertScope(store, project, initial);
          response = await discuss(
            host,
            resolve,
            project,
            work,
            seat,
            choices,
            signal,
            stream,
            batch,
            again?.rejected,
          );
          if (!response) {
            streams.delete(seat);
            return;
          }
          assertScope(store, project, initial);
        } catch (error) {
          failure = error instanceof Error ? error.message : t("meeting.failed");
          if (error instanceof MeetingRetry) wait = error.delayMs;
        }
        const saved = await store.update(initial.id, (next) => {
          if (signal.aborted) {
            if (!next || work.calls <= base.calls) return;
            next.calls += work.calls - base.calls;
            next.tokens += work.tokens - base.tokens;
            return next;
          }
          if (
            next?.status !== "running" ||
            next.round !== base.round ||
            next.phase !== base.phase ||
            !next.pending.includes(seat)
          )
            return;
          next.calls += work.calls - base.calls;
          next.tokens += work.tokens - base.tokens;
          if (response && !failure) {
            try {
              receive(next, seat, response.model, response.answer, choices);
              next.pending = next.pending.filter((s) => s !== seat);
              retried.delete(turn);
            } catch {
              wait = 0;
              rejected = true;
              failure =
                next.phase === "recommend"
                  ? t("meeting.rolesFailed")
                  : next.phase === "summary"
                    ? t("meeting.minutesFailed")
                    : t("meeting.format");
            }
          }
          if (failure && wait !== undefined && !retried.has(turn)) {
            retried.add(turn);
            retry = true;
          } else if (failure) {
            next.failures ??= [];
            next.failures.push({ seat, reason: failure, draft: stream.text });
          }
          return next;
        });
        if (saved && saved.revision > job.latest.revision) job.latest = saved;
        if (retry && wait) {
          streams.set(seat, {
            seat,
            started: Date.now(),
            thinking: false,
            text: "",
            retrying: true,
          });
          await delay(wait, undefined, { signal }).catch(() => undefined);
        }
        streams.delete(seat);
        if (
          retry &&
          !signal.aborted &&
          job.latest.status === "running" &&
          job.latest.phase === base.phase &&
          (base.phase === "answer" || !queuedInput(job.latest))
        )
          await speak(seat, { rejected });
      };
      await Promise.all(
        [...models.values()].map(async (seats) => {
          for (const seat of seats) {
            if (
              signal.aborted ||
              job.latest.status !== "running" ||
              (job.latest.phase !== "answer" && queuedInput(job.latest))
            )
              return;
            await speak(seat);
          }
        }),
      );
      if (signal.aborted) return;
      const settled = await store.update(initial.id, (next) => {
        if (!next || signal.aborted || next.status !== "running") return;
        assertScope(store, project, next);
        settle(next, meetingCatalog(host));
        return next;
      });
      if (settled?.status !== "running") return;
      if (settled.revision >= job.latest.revision) job.latest = settled;
    }
  }
  function updateTask(store: MeetingRecords, id: string, taskId: string, update: Update) {
    return store.update(id, (m) => {
      const item = m?.tasks.find((v) => v.id === taskId);
      if (!item || (item.sessionId && update.sessionId && item.sessionId !== update.sessionId))
        return;
      if (!["running", "review", "unknown"].includes(item.status)) return;
      if (item.status === "review" && update.status === "running") return;
      if (
        item.status === update.status &&
        item.sessionId === update.sessionId &&
        (!update.result || item.result === update.result)
      )
        return;
      item.status = update.status;
      if (update.sessionId) item.sessionId = update.sessionId;
      else if (update.status === "failed") delete item.sessionId;
      if (update.result) item.result = update.result.slice(0, 32000);
      return m;
    });
  }
  async function view(project: string): Promise<MeetingView> {
    const store = records(project);
    const groupScope = groups.scope(project);
    const rows = (await store.list()).filter(
      (m) => !m.groupOrigin || m.groupOrigin.scope === groupScope,
    );
    for (const m of rows) {
      assertScope(store, project, m);
      for (const task of m.tasks) {
        if (!["running", "unknown", "review"].includes(task.status) || !task.sessionId) continue;
        const latest = await getMeetingTaskStatus(host, project, task.sessionId, task);
        if (latest) await updateTask(store, m.id, task.id, latest);
      }
    }
    const meetings: Meeting[] = [];
    for (const m of await store.list()) {
      if (m.groupOrigin && m.groupOrigin.scope !== groupScope) continue;
      let returned: string | undefined;
      if (m.groupOrigin && m.status === "finished") {
        // A corrupt/unavailable group store must not broaden access, but an
        // already saved meeting remains readable in its own verified scope.
        returned = await groups.returned(project, m.groupOrigin, m.id).then(
          (result) => result?.message,
          () => undefined,
        );
      }
      assertScope(store, project, m);
      meetings.push(visible(m, jobs.get(m.id)?.streams, returned));
    }
    assertScope(store, project);
    ensure(groups.scope(project) === groupScope, "denied");
    return { ...meetingCatalog(host), meetings, target: target(project) };
  }
  async function act(a: MeetingRequest) {
    const store = records(a.project);
    const { id, project } = a;
    if (a.type === "delete") {
      const key = lockKey(store, id);
      ensure(!returning.has(key) && !deleting.has(key), "stale");
      deleting.add(key);
      try {
        const existing = await find(store, project, id);
        // Keep a returned note's source resolvable. A meeting that has not returned
        // any minutes may still be explicitly deleted.
        if (existing.groupOrigin)
          ensure(!(await groups.returned(project, existing.groupOrigin, id)), "denied");
        assertScope(store, project, existing);
        const removed = await store.remove(id, a.revision);
        assertScope(store, project, removed);
        return visible(removed);
      } finally {
        deleting.delete(key);
      }
    }
    let groupOrigin: RecordState["groupOrigin"];
    if (a.groupSource !== undefined) {
      ensure(
        !id &&
          a.revision === 0 &&
          (a.type === "save" || a.type === "recommend") &&
          typeof a.groupSource.group === "string" &&
          typeof a.groupSource.topic === "string" &&
          host.storing(),
        "denied",
      );
      groupOrigin = await groups.origin(project, a.groupSource.group, a.groupSource.topic);
    }
    let launch: ReturnType<typeof dispatch> | undefined;
    const confirmTarget = () => {
      assertScope(store, project);
      if (a.type !== "dispatch") return;
      const current = target(project);
      ensure(
        a.target &&
          a.target.branch === current.branch &&
          a.target.approval === current.approval &&
          a.target.policy === current.policy &&
          a.target.child === current.child,
        "stale",
      );
    };
    let replace = false;
    const m = await store.update(id, (prev) => {
      confirmTarget();
      if (!prev) {
        ensure(
          id === "" && a.revision === 0 && (a.type === "save" || a.type === "recommend"),
          "stale",
        );
        prev = createMeeting(a.draft);
        if (groupOrigin) prev.groupOrigin = groupOrigin;
      } else ensure(!groupOrigin, "stale");
      assertScope(store, project, prev);
      // The edited, explicitly accepted excerpt is checked again in the host.
      // Subsequent edits to a linked draft are masked under the same current policy.
      if (prev.groupOrigin && (a.type === "save" || a.type === "recommend")) {
        ensure(typeof a.draft.material === "string" && a.draft.material.length <= 50000);
        a = {
          ...a,
          draft: {
            ...a.draft,
            material: meetingGuard(host).mask(a.draft.material).slice(0, 50000),
          },
        };
      }
      ensure(
        prev.revision === a.revision ||
          (a.type === "pause" && prev.status === "running") ||
          (a.type === "retry" && prev.status === "paused") ||
          a.type === "interject" ||
          a.type === "compose" ||
          a.type === "mode" ||
          (a.type === "summary" && prev.status === "running"),
        "stale",
      );
      const catalog = meetingCatalog(host);
      if (a.type === "dispatch") {
        ensure(prev.status === "finished", "stale");
        launch = dispatch(prev, a.task, catalog, meetingGuard(host).mask);
      } else {
        replace =
          prev.status !== "running" ||
          a.type === "pause" ||
          (a.type === "summary" && prev.phase !== "answer") ||
          (a.type === "interject" &&
            ((a.immediate === true && prev.phase !== "answer") || prev.phase === "summary"));
        if (replace && prev.status === "running" && prev.phase !== "recommend") {
          for (const stream of jobs.get(id)?.streams.values() ?? []) {
            if (stream.text && prev.pending.includes(stream.seat)) {
              prev.fragments ??= [];
              prev.fragments.push({
                round: prev.round,
                seat: stream.seat,
                sequence: prev.revision + 1,
                text: stream.text.slice(0, 16000),
              });
            }
          }
        }
        transition(prev, a, catalog);
      }
      return prev;
    });
    ensure(m, "stale");
    assertScope(store, project, m);
    const current = jobs.get(id);
    if (replace) current?.controller.abort();
    else if (current && m.status === "running") {
      if (m.revision >= current.latest.revision) current.latest = m;
      return visible(m, current.streams);
    }
    if (launch) {
      const taskId = launch.taskId;
      const update = (result: Update) => updateTask(store, m.id, taskId, result);
      let sessionId: string;
      try {
        assertScope(store, project, m);
        const started = await startMeetingExecution(
          host,
          { ...launch, project },
          (u) => void update(u).catch(() => undefined),
          () => {
            assertScope(store, project, m);
            confirmTarget();
          },
        );
        sessionId = started.sessionId;
      } catch (error) {
        const failed = await update({
          status: "failed",
          result:
            error instanceof MeetingExecutionError ? error.message : t("meeting.dispatchFailed"),
        });
        assertScope(store, project, m);
        return visible(failed ?? m);
      }
      const started = await update({ status: "running", sessionId });
      assertScope(store, project, m);
      return visible(started ?? m);
    }
    if (m.status === "running") {
      const controller = new AbortController();
      const streams = new Map<string, MeetingStream>();
      const job = { controller, streams, latest: m };
      jobs.set(m.id, job);
      void advance(store, project, job)
        .catch(async () => {
          if (controller.signal.aborted) return;
          await store
            .update(m.id, (prev) => {
              if (!prev || controller.signal.aborted || prev.status !== "running") return;
              prev.status = "paused";
              prev.error = t("meeting.storage");
              return prev;
            })
            .catch(() => undefined);
        })
        .finally(() => {
          if (jobs.get(m.id)?.controller === controller) jobs.delete(m.id);
        });
    }
    assertScope(store, project, m);
    return visible(m, jobs.get(m.id)?.streams);
  }
  async function context(project: string, id: unknown): Promise<MeetingContext> {
    const scope = identity(host, project);
    ensure(typeof id === "string" && id);
    const live = host.live.get(id);
    const core = ctx().gateway;
    let messages: readonly Message[] | undefined;
    if (live) {
      ensure(live.project === project, "denied");
      if (await completeHistory(live)) messages = live.history;
    } else if (core && host.storing()) messages = (await host.readConversation(core, id))?.messages;
    ensure(identity(host, project) === scope, "denied");
    if (!messages) throw new Error(t("main.session.readFail"));
    const { redactor, internalDomains } = meetingGuard(host);
    return conversationExcerpt(messages, (text) => redactor.mask(text, internalDomains()));
  }
  async function linkedMeetings(project: string, group: string): Promise<GroupMeetingLink[]> {
    ensure(typeof group === "string" && group);
    const scope = groups.scope(project);
    const store = records(project);
    const result: GroupMeetingLink[] = [];
    for (const m of await store.list()) {
      const origin = m.groupOrigin;
      if (!origin || origin.scope !== scope || origin.group !== group) continue;
      assertScope(store, project, m);
      const returned = await groups.returned(project, origin, m.id);
      result.push({
        id: m.id,
        title: meetingGuard(host).mask(m.title),
        topic: origin.topic,
        status: m.status,
        ...(returned ? { returned: returned.message } : {}),
      });
    }
    assertScope(store, project);
    ensure(groups.scope(project) === scope, "denied");
    return result;
  }
  async function minutesPreview(project: string, id: string, revision: number, edited?: string) {
    const store = records(project);
    const m = await find(store, project, id);
    ensure(m.groupOrigin && m.status === "finished" && m.revision === revision, "stale");
    ensure(edited === undefined || (typeof edited === "string" && edited.length <= 8000));
    const text = boundedMinutes(edited ?? m.summary);
    ensure(text.trim());
    return text;
  }
  async function returnMinutes(
    project: string,
    id: string,
    revision: number,
    edited: string,
  ): Promise<GroupMeetingReturn> {
    ensure(typeof edited === "string" && edited.length <= 8000 && edited.trim());
    const store = records(project);
    const key = lockKey(store, id);
    ensure(!deleting.has(key), "stale");
    returning.set(key, (returning.get(key) ?? 0) + 1);
    try {
      const m = await find(store, project, id);
      ensure(m.groupOrigin && m.status === "finished" && m.revision === revision, "stale");
      // Do not silently change the confirmed version. The editor can preview the
      // newly masked text and explicitly confirm again.
      ensure(boundedMinutes(edited) === edited, "stale");
      assertScope(store, project, m);
      const result = await groups.returnMinutes(project, m.groupOrigin, m.id, revision, edited);
      assertScope(store, project, m);
      return result;
    } finally {
      const remaining = (returning.get(key) ?? 1) - 1;
      if (remaining) returning.set(key, remaining);
      else returning.delete(key);
    }
  }
  handle("meetings:group-preview", (project: string, group: string, topic: string) =>
    runForProject(project, () => groups.preview(project, group, topic)),
  );
  handle("meetings:group-links", (project: string, group: string) =>
    runForProject(project, () => linkedMeetings(project, group)),
  );
  handle(
    "meetings:group-minutes-preview",
    (project: string, id: string, revision: number, edited?: string) =>
      runForProject(project, () => minutesPreview(project, id, revision, edited)),
  );
  handle("meetings:group-return", (project: string, id: string, revision: number, edited: string) =>
    runForProject(project, () => returnMinutes(project, id, revision, edited)),
  );
  handle("meetings:context", (project: string, id: unknown) =>
    runForProject(project, () => context(project, id)),
  );
  handle("meetings:list", (project: string) => runForProject(project, () => view(project)));
  handle("meetings:act", (a: MeetingRequest) => runForProject(a.project, () => act(a)));
}
