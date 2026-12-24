import { randomUUID } from "node:crypto";
import type { Message } from "@kaelvik/engine";
import type { MeetingTask } from "../meetings.js";
import { type Conversation, ctx, ownerOf, runForProject } from "./context.js";
import type { Host } from "./host.js";
import { t } from "./i18n.js";
import type { MeetingTurn } from "./meeting-turn.js";
import { completeHistory } from "./session-history.js";
import { subagentLimit } from "./subagent-prefs.js";

export class MeetingExecutionError extends Error {}

export interface ExecutionRequest extends Omit<MeetingTurn, "end"> {
  sessionId?: string;
  text: string;
  branch: boolean;
  project: string;
  group?: boolean;
}

export interface ExecutionUpdate {
  sessionId: string;
  status: "running" | "review" | "done" | "failed";
  result: string;
}

const active = new Map<string, { project: string; mode: MeetingTurn["mode"] }>();

function completed(
  sessionId: string,
  messages: readonly Message[],
  error?: string,
): ExecutionUpdate | undefined {
  if (error) return { sessionId, status: "failed", result: error.slice(0, 8000) };
  const last = messages.at(-1);
  if (last?.role === "tool" && last.isError) {
    return { sessionId, status: "failed", result: last.content.slice(0, 8000) };
  }
  if (last?.role !== "assistant" || last.stopReason !== "end") return undefined;
  const text = last.content
    .flatMap((p) => (p.type === "text" ? [p.text] : []))
    .join("\n")
    .trim()
    .slice(0, 8000);
  if (last.verification && last.verification.status !== "passed") {
    return {
      sessionId,
      status: "failed",
      result: [last.verification.note ?? t("sub.verify.failed"), text].join("\n"),
    };
  }
  return text ? { sessionId, status: "done", result: text } : undefined;
}

export async function getMeetingTaskStatus(
  host: Host,
  project: string,
  sessionId: string,
  task?: Pick<MeetingTask, "id" | "status" | "mode">,
): Promise<ExecutionUpdate | undefined> {
  if (ctx().workspace !== project || !sessionId) return undefined;
  const live = host.live.get(sessionId);
  if (live && live.project !== project) return undefined;
  if (task?.status === "review" && !(await host.marks.all())[sessionId]?.meetingReview)
    return undefined;
  const working = active.get(sessionId)?.project === project;
  if (live?.running && !working && task?.status === "unknown") return undefined;
  if (live?.running || working) {
    return { sessionId, status: "running", result: live?.waiting ? t("meeting.run.approval") : "" };
  }
  const interrupted =
    task?.status === "unknown"
      ? { sessionId, status: "failed" as const, result: t("meeting.run.interrupted") }
      : undefined;
  let messages: readonly Message[];
  if (live) {
    if (live.missing > 0 && !(await completeHistory(live))) return undefined;
    messages = live.history;
  } else {
    const gateway = ctx().gateway;
    if (!gateway) return undefined;
    const stored = await host.readConversation(
      gateway,
      sessionId,
      undefined,
      () => ctx().gateway === gateway,
    );
    if (ctx().gateway !== gateway || ctx().workspace !== project) return undefined;
    if (!stored) {
      const review =
        !task || task.mode === "write"
          ? await reviewStatus(host, project, sessionId, undefined)
          : undefined;
      if (review || !interrupted) return review;
      const sessions = await gateway.listSessions().catch(() => undefined);
      return sessions && !sessions.some((entry) => entry.id === sessionId)
        ? interrupted
        : undefined;
    }
    messages = stored.messages;
  }
  const start = messages.findIndex(
    (m) => m.role === "user" && "meetingTask" in m && (!task || m.meetingTask === task.id),
  );
  if (start === -1 && messages.length) return undefined;
  const next = messages.findIndex((m, i) => i > start && m.role === "user" && !m.continuation);
  const turn = messages.slice(start, next === -1 ? undefined : next);
  const finished = completed(sessionId, turn);
  if (task && task.mode !== "write") return finished ?? interrupted;
  const review = await reviewStatus(host, project, sessionId, finished);
  if (review) return review;
  const delegated = turn.find((m) => m.role === "tool" && m.toolName === "delegate");
  if (delegated?.role === "tool" && !delegated.isError) {
    const detail = delegated.details?.subagent;
    if (
      detail &&
      typeof detail === "object" &&
      !Array.isArray(detail) &&
      Array.isArray(detail.files) &&
      detail.files.length > 0
    )
      return undefined;
  }
  return finished ?? interrupted;
}

async function reviewStatus(
  host: Host,
  project: string,
  sessionId: string,
  finished: ExecutionUpdate | undefined,
): Promise<ExecutionUpdate | undefined> {
  const pending = (await host.subagentTrees.list(sessionId)).find(
    (tree) => tree.manualReview && tree.workspace === project,
  );
  if (pending) {
    const verification = pending.verification?.status;
    const label =
      verification === undefined ? t("meeting.run.unverified") : t(`sub.verify.${verification}`);
    return {
      sessionId,
      status: "review",
      result: [t("meeting.run.review", { verification: label }), finished?.result]
        .filter(Boolean)
        .join("\n"),
    };
  }
  const decision = (await host.marks.all())[sessionId]?.meetingReview;
  if (decision === "discarded")
    return { sessionId, status: "failed", result: t("meeting.run.discarded") };
  if (decision === "merged")
    return {
      sessionId,
      status: "done",
      result: [t("meeting.run.merged"), finished?.result].filter(Boolean).join("\n"),
    };
  return undefined;
}

async function dispatch(
  host: Host,
  c: Conversation,
  request: ExecutionRequest,
): Promise<ExecutionUpdate> {
  const turn: MeetingTurn = {
    mode: request.mode,
    taskId: request.taskId,
    ...(request.group ? { group: true } : {}),
    ...(request.tokenLimit !== undefined ? { tokenLimit: request.tokenLimit } : {}),
    ...(request.modelId && (request.group || request.mode === "plan" || request.mode === "execute")
      ? { modelId: request.modelId }
      : {}),
  };
  const sessionId = c.id;
  try {
    await host.send(c, request.text, [], turn);
    await c.writes;
    const end = turn.end;
    const problem = c.retryWrite
      ? t("main.session.writeFail")
      : end?.reason === "completed"
        ? undefined
        : end?.error || t("meeting.run.failed");
    const finished = completed(sessionId, end?.messages ?? c.history, problem);
    if (request.mode === "write") {
      const review = await reviewStatus(host, request.project, sessionId, finished);
      if (review) return review;
    }
    return finished ?? { sessionId, status: "failed", result: t("meeting.run.failed") };
  } catch {
    return {
      sessionId,
      status: "failed",
      result: t("meeting.run.failed"),
    };
  } finally {
    active.delete(c.id);
    if (host.live.get(c.id) === c && !ownerOf(c)) void host.retire(c, true).catch(() => undefined);
  }
}

export function startMeetingExecution(
  host: Host,
  request: ExecutionRequest,
  done: (update: ExecutionUpdate) => unknown,
  assertScope?: () => void | Promise<void>,
): Promise<{ sessionId: string }> {
  return host.serially(() =>
    runForProject(request.project, async () => {
      const { project, mode, sessionId } = request;
      await assertScope?.();
      if (!project || project !== ctx().workspace)
        throw new MeetingExecutionError(t("meeting.run.project"));
      if (
        !request.taskId ||
        (sessionId !== undefined &&
          (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(sessionId) ||
            host.live.has(sessionId))) ||
        !request.text.trim() ||
        !["plan", "execute", "read", "write"].includes(mode)
      )
        throw new MeetingExecutionError(t("meeting.invalid"));
      if (!host.storing()) throw new MeetingExecutionError(t("meeting.storage"));
      const role = host.policy().project?.role;
      if (role === "none" || (role === "reader" && (mode === "write" || mode === "execute")))
        throw new MeetingExecutionError(t("meeting.denied"));
      if (!host.model()) throw new MeetingExecutionError(t("meeting.denied"));
      const child = mode === "read" || mode === "write";
      if (
        (mode === "write" || mode === "execute") &&
        [...active.values()].some(
          (item) => item.project === project && (item.mode === "write" || item.mode === "execute"),
        )
      )
        throw new MeetingExecutionError(t("meeting.run.busy"));
      if (request.group && (mode === "write" || mode === "execute")) {
        if (
          host.policy().degraded ||
          [...host.live.values()].some((c) => c.project === project && c.running)
        )
          throw new MeetingExecutionError(t("meeting.run.busy"));
      }
      if (request.group && sessionId) {
        const sessions = await ctx().gateway?.listSessions();
        if (!sessions || sessions.some((entry) => entry.id === sessionId))
          throw new MeetingExecutionError(t("meeting.stale"));
      }
      if (child) {
        if (mode === "write" && !host.subagentPrefs.value.writable)
          throw new MeetingExecutionError(t("meeting.run.disabled"));
        const others = [...active.values()].filter(
          (item) => item.project === project && (item.mode === "write" || item.mode === "read"),
        );
        if (
          others.length >=
          subagentLimit(process.env.KAELVIK_SUBAGENTS_MAX, host.subagentPrefs.value.max)
        )
          throw new MeetingExecutionError(t("meeting.run.busy"));
        if (mode === "write" && others.some((item) => item.mode === "write"))
          throw new MeetingExecutionError(t("meeting.run.busy"));
      }
      const tree =
        request.branch && !child
          ? await host.worktrees.create(project, sessionId ?? randomUUID()).catch(() => {
              throw new MeetingExecutionError(t("meeting.run.branch"));
            })
          : undefined;
      let c: Conversation | undefined;
      try {
        const now = Date.now();
        const fresh =
          sessionId && !tree
            ? {
                id: sessionId,
                workspace: project,
                title: request.text.replace(/\s+/g, " ").slice(0, 40),
                createdAt: now,
                updatedAt: now,
                messages: [],
              }
            : undefined;
        c = await host.createConversation(fresh, tree, undefined, project);
        await c.boot;
        if (sessionId && c.id !== sessionId) throw new MeetingExecutionError(t("meeting.invalid"));
        if (mode === "plan") {
          c.flow.mode = "plan";
          await host.applyFlow(c);
        }
        if (child) {
          const tool = mode === "read" ? "explore" : "delegate";
          if (!(await c.core.hostTools([tool], true)).includes(tool))
            throw new MeetingExecutionError(t("meeting.run.denied"));
        }
        await assertScope?.();
      } catch (error) {
        if (c) await host.retire(c).catch(() => undefined);
        if (tree) await host.worktrees.remove(tree).catch(() => undefined);
        throw error;
      }
      active.set(c.id, { project, mode });
      void dispatch(host, c, request)
        .then(done)
        .catch((error: unknown) => console.error("Meeting result update failed", error));
      return { sessionId: c.id };
    }),
  );
}

/** Cancels only one task started through this execution channel. */
export function abortMeetingExecution(host: Host, project: string, sessionId: string): boolean {
  if (active.get(sessionId)?.project !== project) return false;
  const c = host.live.get(sessionId);
  if (!c || c.project !== project || !c.running) return false;
  c.running.abort();
  return true;
}
