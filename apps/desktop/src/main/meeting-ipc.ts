import { setTimeout as delay } from "node:timers/promises";
import { gitBranch } from "@kaelvik/agent-runtime";
import type { Message } from "@kaelvik/engine";
import type {
  Meeting,
  MeetingContext,
  MeetingRequest,
  MeetingStream,
  MeetingTarget,
  MeetingTask,
  MeetingView,
} from "../meetings.js";
import { ctx, handle, runForProject } from "./context.js";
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

function visible(value: RecordState, streams?: Map<string, MeetingStream>): Meeting {
  const { suspended: _suspended, order: _order, fill: _fill, firstId: _first, ...m } = value;
  if (m.status === "running" && streams)
    m.live = [...streams.values()].filter((v) => m.pending.includes(v.seat));
  return m;
}
type Update = Pick<MeetingTask, "sessionId" | "status" | "result">;

export function registerMeetingIpc(host: Host, resolve: ResolveModel) {
  const stores = new Map<string, MeetingRecords>();
  type Job = {
    controller: AbortController;
    streams: Map<string, MeetingStream>;
    latest: RecordState;
  };
  const jobs = new Map<string, Job>();
  function records(project: string) {
    const scope = identity(host, project);
    let store = stores.get(scope);
    if (!store) {
      store = new MeetingRecords(scope);
      stores.set(scope, store);
    }
    return store;
  }
  function assertScope(store: MeetingRecords, project: string) {
    ensure(identity(host, project) === store.scope, "denied");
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
          assertScope(store, project);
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
          assertScope(store, project);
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
        assertScope(store, project);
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
    const rows = await store.list();
    for (const m of rows) {
      for (const task of m.tasks) {
        if (!["running", "unknown", "review"].includes(task.status) || !task.sessionId) continue;
        const latest = await getMeetingTaskStatus(host, project, task.sessionId, task);
        if (latest) await updateTask(store, m.id, task.id, latest);
      }
    }
    const meetings = (await store.list()).map((m) => visible(m, jobs.get(m.id)?.streams));
    assertScope(store, project);
    return { ...meetingCatalog(host), meetings, target: target(project) };
  }
  async function act(a: MeetingRequest) {
    const store = records(a.project);
    const { id, project } = a;
    if (a.type === "delete") {
      const removed = await store.remove(id, a.revision);
      assertScope(store, project);
      return visible(removed);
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
        assertScope(store, project);
        const started = await startMeetingExecution(
          host,
          { ...launch, project },
          (u) => void update(u).catch(() => undefined),
          confirmTarget,
        );
        sessionId = started.sessionId;
      } catch (error) {
        const failed = await update({
          status: "failed",
          result:
            error instanceof MeetingExecutionError ? error.message : t("meeting.dispatchFailed"),
        });
        assertScope(store, project);
        return visible(failed ?? m);
      }
      const started = await update({ status: "running", sessionId });
      assertScope(store, project);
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
    assertScope(store, project);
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
  handle("meetings:context", (project: string, id: unknown) =>
    runForProject(project, () => context(project, id)),
  );
  handle("meetings:list", (project: string) => runForProject(project, () => view(project)));
  handle("meetings:act", (a: MeetingRequest) => runForProject(a.project, () => act(a)));
}
