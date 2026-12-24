import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  discardSubagent,
  mergeSubagent,
  parseHandoff,
  type SubagentView,
} from "@kaelvik/agent-runtime";
import { dialog, Notification } from "electron";
import {
  projectName,
  type RunnerTaskView,
  type ScheduleProject,
  type SchedulesView,
  type ScheduleView,
} from "../shared.js";
import { type Conversation, contexts, ctx, emit, handle, hold, runIn, sendTo } from "./context.js";
import { verifyGroupReview } from "./group-execution.js";
import { projectVersion } from "./group-project-version.js";
import { readHandoff, takeOver, writeHandoff } from "./handoff-file.js";
import type { Host } from "./host.js";
import { t } from "./i18n.js";
import { describeRecent, readMemory, updateMemory, withRecent } from "./recent.js";
import type { LocalSchedule } from "./schedules.js";
import { completeHistory } from "./session-history.js";
import type { Worktree } from "./worktrees.js";

/**
 * Work done with and handed to others: worktrees, colleague handoffs, runner
 * takeovers, timed tasks, writable subagents and background jobs.
 */
export function registerCollabIpc(host: Host): void {
  const { account } = host;

  /** Fetches a member API of the configured control plane, with the signed-in session. */
  async function memberApi(
    path: string,
    init: RequestInit = {},
    timeoutMs = 30_000,
  ): Promise<Response> {
    const base = account.url;
    const token = account.token;
    if (base === undefined || token === undefined) throw new Error(t("main.login.first"));
    return fetch(`${base}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  function apiMessage(body: string, fallback: string): string {
    try {
      const parsed = JSON.parse(body) as { message?: unknown };
      if (typeof parsed.message === "string" && parsed.message !== "") return parsed.message;
    } catch {
      // Not JSON; the status is the useful part.
    }
    return fallback;
  }

  /** Imports a checked handoff into this project and opens it as a new conversation. */
  async function adoptHandoff(
    file: Awaited<ReturnType<typeof readHandoff>>,
  ): Promise<{ ok: boolean; message: string; id?: string }> {
    const workspace = ctx().workspace;
    if (workspace === undefined) return { ok: false, message: t("main.handoff.openProject") };
    let tree: Worktree | undefined;
    try {
      if (file.git !== undefined)
        tree = await takeOver(host.worktrees, workspace, randomUUID(), file);
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    const fresh = await host.createConversation(undefined, tree);
    fresh.history = [...file.messages];
    // Everything in that history is outside content — a colleague's machine
    // wrote it, and a crafted file can carry instructions dressed as the
    // person's own messages. The core holds high-risk calls to asks for the
    // first turns the person continues it, the same window a fetched page gets.
    void fresh.boot.then(() => fresh.core.untrusted("handoff")).catch(() => undefined);
    fresh.title = t("main.handoff.title", {
      title: file.title || t("main.session.untitled"),
    }).slice(0, 120);
    fresh.session = {
      id: fresh.id,
      title: fresh.title,
      workspace,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    };
    if (!(await host.saveConversation(fresh, fresh.session, fresh.history))) {
      emit({ type: "sessions" });
      return { ok: false, message: t("main.session.writeFail") };
    }
    emit({ type: "sessions" });
    void ctx()
      .gateway?.recordFetch(
        "handoff",
        `took over ${file.from === "" ? "a colleague" : file.from}'s conversation as ${fresh.id}${tree === undefined ? "" : ` on ${tree.branch}`}`.slice(
          0,
          500,
        ),
      )
      .catch(() => undefined);
    return {
      ok: true,
      id: fresh.id,
      message:
        tree === undefined
          ? t("main.handoff.imported")
          : t("main.handoff.importedBranch", { branch: tree.branch }),
    };
  }

  /**
   * The repository the organization's runner schedules belong to, when this
   * desktop may manage them: a signed-in administrator whose workspace is a
   * registered project. Runner schedules are an administrator's tool (ADR 0012);
   * everyone else works with the desktop's own list, which fires while the app
   * is open and skips the moments it was not.
   */
  function scheduleOrgRepo(): string | undefined {
    if (account.token === undefined || account.state.user?.role !== "admin") return undefined;
    return host.policy().project?.key;
  }

  /** A subagent of the shown conversation that has a worktree and is not at work. */
  async function idleSubagent(id: unknown) {
    const c = ctx().active;
    if (c === undefined || typeof id !== "string")
      return { error: t("main.subagent.notFound") } as const;
    const tree = await host.subagentTrees.get(id);
    if (tree === undefined || tree.session !== c.id)
      return { error: t("main.subagent.worktreeGone") } as const;
    const state = c.subagents?.get(id)?.state;
    if (state === "starting" || state === "running")
      return { error: t("main.subagent.busy") } as const;
    return { c, tree } as const;
  }

  /** The worktree the shown conversation works in, if any. */
  handle("worktree:info", () => {
    const tree = ctx().active?.worktree;
    return tree === undefined ? null : { branch: tree.branch, path: tree.path, base: tree.base };
  });
  handle("worktree:diff", async () => {
    const tree = ctx().active?.worktree;
    if (tree === undefined) return { files: [], patch: "" };
    return host.worktrees.diff(tree).catch((error: unknown) => ({
      files: [],
      patch: "",
      error: error instanceof Error ? error.message : String(error),
    }));
  });
  /** Brings the worktree's changes into the project's checkout, recorded in the audit log. */
  handle("worktree:apply", async () => {
    const c = ctx().active;
    const tree = c?.worktree;
    if (c === undefined || tree === undefined)
      return { ok: false, message: t("main.worktree.none") };
    if (c.running !== undefined) return { ok: false, message: t("main.worktree.busy") };
    try {
      const group = await verifyGroupReview(host, c.project, c.id);
      if (group && host.policy().managed) throw new Error(t("meeting.run.denied"));
      const { files } = await host.worktrees.apply(tree);
      if (group) await host.marks.reviewed(c.id, "merged", await projectVersion(c.project));
      void ctx()
        .gateway?.recordFetch(
          "worktree",
          `applied ${tree.branch}: ${files.join(", ")}`.slice(0, 500),
        )
        .catch(() => undefined);
      return {
        ok: true,
        message:
          files.length === 0
            ? t("main.worktree.empty")
            : t("main.worktree.applied", { n: files.length }),
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  });
  /**
   * Hands a conversation to a colleague as one file (ADR 0062): the
   * conversation, redacted, and the work in its worktree or checkout as a git
   * bundle. KAELVIK_E2E_HANDOFF_FILE stands in for the save dialog in tests.
   */
  handle("handoff:export", async (id: unknown) => {
    const core = ctx().gateway;
    const shown = ctx().window;
    const sessionId = typeof id === "string" ? id : ctx().active?.id;
    if (core === undefined || shown === undefined || sessionId === undefined) return null;
    const c = host.live.get(sessionId);
    if (c?.running !== undefined) {
      return { ok: false, message: t("main.handoff.busy") };
    }
    if (c !== undefined && !(await completeHistory(c)))
      return { ok: false, message: t("main.handoff.unreadable") };
    const found =
      c !== undefined
        ? { title: c.title, messages: c.history }
        : host.storing()
          ? await host.readConversation(core, sessionId)
          : undefined;
    if (found === undefined) return { ok: false, message: t("main.handoff.unreadable") };
    const title = (await host.marks.all())[sessionId]?.title ?? found.title;
    const tree = c?.worktree ?? (await host.worktrees.of(sessionId));
    let path = process.env.KAELVIK_E2E_HANDOFF_FILE;
    if (path === undefined || path === "") {
      const picked = await dialog.showSaveDialog(shown, {
        defaultPath: `${(title || t("main.session.untitled")).replace(/[\\/:*?"<>|]/g, "_").slice(0, 60)}.kaelvik-handoff.json`,
        filters: [{ name: t("main.handoff.filter"), extensions: ["json"] }],
      });
      if (picked.canceled || picked.filePath === undefined) return null;
      path = picked.filePath;
    }
    const inForce = await core.rules().catch(() => undefined);
    try {
      const done = await writeHandoff({
        path,
        title,
        from: account.user?.login ?? "",
        messages: found.messages,
        dir: tree?.path ?? ctx().workspace ?? "",
        ...(tree === undefined ? {} : { fallbackBase: tree.base }),
        patterns: (inForce?.protected ?? []).map((entry) => entry.pattern),
      });
      void core
        .recordFetch(
          "handoff",
          `handed over ${sessionId}${tree === undefined ? "" : ` from ${tree.branch}`}: ${done.messages} messages, ${done.secrets} secrets and ${done.protectedCalls} protected calls redacted, ${done.withheld.length} protected files left out`.slice(
            0,
            500,
          ),
        )
        .catch(() => undefined);
      const left = [
        done.secrets > 0 ? t("main.handoff.secrets", { n: done.secrets }) : "",
        done.protectedCalls > 0 ? t("main.handoff.protected", { n: done.protectedCalls }) : "",
        done.images > 0 ? t("main.handoff.images", { n: done.images }) : "",
        done.withheld.length > 0
          ? t("main.handoff.withheld", { names: done.withheld.join("、") })
          : "",
      ].filter((part) => part !== "");
      return {
        ok: true,
        path,
        message:
          left.length > 0
            ? t("main.handoff.doneLeft", { path, left: left.join("，") })
            : t("main.handoff.done", { path }),
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  });
  /**
   * Takes over a colleague's handoff file: its work goes into a new worktree of
   * this project on a branch of its own, its conversation continues as a new
   * one here. Answers the new conversation's id for the window to open.
   */
  handle("handoff:import", () =>
    host.serially(async () => {
      const workspace = ctx().workspace;
      const shown = ctx().window;
      if (workspace === undefined || shown === undefined) {
        return { ok: false, message: t("main.handoff.openProject") };
      }
      let path = process.env.KAELVIK_E2E_HANDOFF_FILE;
      if (path === undefined || path === "") {
        const picked = await dialog.showOpenDialog(shown, {
          properties: ["openFile"],
          filters: [{ name: t("main.handoff.filter"), extensions: ["json"] }],
        });
        if (picked.canceled || picked.filePaths[0] === undefined) return null;
        path = picked.filePaths[0];
      }
      let file: Awaited<ReturnType<typeof readHandoff>>;
      try {
        file = await readHandoff(path);
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      return adoptHandoff(file);
    }),
  );

  /** Terminal runner tasks the signed-in member is responsible for (ADR 0068). */
  handle("runner:takeovers", async (): Promise<{ tasks: RunnerTaskView[]; error?: string }> => {
    try {
      const response = await memberApi("/v1/runner/tasks");
      if (!response.ok) {
        const text = await response.text();
        if (response.status === 401) await account.forget();
        return {
          tasks: [],
          error: apiMessage(text, t("main.control.status", { status: response.status })),
        };
      }
      const tasks = (await response.json()) as RunnerTaskView[];
      return { tasks: Array.isArray(tasks) ? tasks : [] };
    } catch (error) {
      return { tasks: [], error: error instanceof Error ? error.message : String(error) };
    }
  });

  /** Fetches one terminal task's handoff package and imports it exactly like a handoff file. */
  handle("runner:takeover", async (id: unknown) => {
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) {
      return { ok: false, message: t("main.task.idIncomplete") };
    }
    try {
      const response = await memberApi(
        `/v1/runner/tasks/${id}/takeover`,
        { method: "POST" },
        120_000,
      );
      const text = await response.text();
      if (!response.ok) {
        if (response.status === 401) await account.forget();
        return {
          ok: false,
          message: apiMessage(text, t("main.control.status", { status: response.status })),
        };
      }
      const parsed = parseHandoff(text);
      if (typeof parsed === "string") return { ok: false, message: parsed };
      return await host.serially(() => adoptHandoff(parsed));
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  });

  /** The projects a personal schedule can be set on: every window's, then the recent ones still on disk. */
  function scheduleProjects(): ScheduleProject[] {
    const listed = new Map<string, ScheduleProject>();
    for (const each of contexts) {
      const path = each.workspace;
      if (path !== undefined) listed.set(path, { path, name: projectName(path), open: true });
    }
    for (const recent of describeRecent(readMemory(host.memoryFile()))) {
      if (recent.exists && !listed.has(recent.path)) {
        listed.set(recent.path, { path: recent.path, name: recent.name, open: false });
      }
    }
    return [...listed.values()];
  }

  /** This machine's own timed tasks, every project's, each with whether its directory is still there. */
  async function localSchedules(): Promise<ScheduleView[]> {
    return (await host.scheduleStore.all()).map((item) => ({
      id: item.id,
      prompt: item.prompt,
      cron: item.cron,
      enabled: item.enabled,
      nextAt: item.nextAt,
      lastAt: item.lastAt,
      local: true,
      project: item.workspace,
      projectName: projectName(item.workspace),
      exists: existsSync(item.workspace),
    }));
  }

  /** The timed tasks: this machine's own for every project, and the organization's for an administrator of a registered project. */
  handle("schedules:list", async (): Promise<SchedulesView> => {
    const repo = scheduleOrgRepo();
    const projects = scheduleProjects();
    const current = ctx().workspace;
    const base = { projects, ...(current === undefined ? {} : { current }) };
    const local = await localSchedules();
    if (repo === undefined) return { mode: "local", schedules: local, ...base };
    try {
      const response = await memberApi("/v1/admin/runner/tasks/schedules");
      const text = await response.text();
      if (!response.ok) {
        if (response.status === 401) await account.forget();
        return {
          mode: "org",
          schedules: local,
          ...base,
          error: apiMessage(text, t("main.control.status", { status: response.status })),
        };
      }
      const items = JSON.parse(text) as {
        id: string;
        repo: string;
        prompt: string;
        cron: string;
        creatorLogin: string;
        enabled: boolean;
        nextRunAt: number | null;
      }[];
      return {
        mode: "org",
        schedules: [
          ...(Array.isArray(items) ? items : [])
            .filter((item) => item.repo === repo)
            .map((item) => ({
              id: item.id,
              prompt: item.prompt,
              cron: item.cron,
              enabled: item.enabled,
              nextAt: item.nextRunAt,
              lastAt: null,
              creatorLogin: item.creatorLogin,
              local: false,
              projectName: repo,
            })),
          ...local,
        ],
        ...base,
      };
    } catch (error) {
      return {
        mode: "org",
        schedules: local,
        ...base,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  /** Adds a timed task: to the organization's runner for an administrator, to this machine's list otherwise. */
  handle("schedules:create", async (input: unknown) => {
    const given = (input ?? {}) as { prompt?: unknown; cron?: unknown; project?: unknown };
    const prompt = typeof given.prompt === "string" ? given.prompt : "";
    const cron = typeof given.cron === "string" ? given.cron : "";
    const repo = scheduleOrgRepo();
    if (repo !== undefined) {
      try {
        const response = await memberApi("/v1/admin/runner/tasks/schedules", {
          method: "POST",
          body: JSON.stringify({ repo, prompt, cron }),
        });
        const text = await response.text();
        if (!response.ok) {
          if (response.status === 401) await account.forget();
          return {
            ok: false,
            message: apiMessage(text, t("main.control.status", { status: response.status })),
          };
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    }
    // Only a project this desktop already knows: the path names where an
    // unattended conversation will run, so it is never taken on the page's word.
    const workspace =
      typeof given.project === "string" && given.project !== ""
        ? scheduleProjects().find((each) => each.path === given.project)?.path
        : ctx().workspace;
    if (workspace === undefined) return { ok: false, message: t("main.sched.openProject") };
    const created = await host.scheduleStore.create(workspace, prompt, cron);
    if (created === undefined) {
      return {
        ok: false,
        message: t("main.sched.invalid"),
      };
    }
    return { ok: true };
  });

  /** Pauses or resumes a timed task. */
  handle("schedules:setEnabled", async (id: unknown, enabled: unknown) => {
    if (typeof id !== "string" || typeof enabled !== "boolean") {
      return { ok: false, message: t("main.sched.badRequest") };
    }
    // The machine's own are listed beside the organization's: the id says which list it is in.
    if (await host.scheduleStore.setEnabled(id, enabled)) return { ok: true };
    const repo = scheduleOrgRepo();
    if (repo !== undefined) {
      try {
        const response = await memberApi(
          `/v1/admin/runner/tasks/schedules/${id}/${enabled ? "resume" : "pause"}`,
          { method: "POST" },
        );
        const text = await response.text();
        if (!response.ok) {
          if (response.status === 401) await account.forget();
          return {
            ok: false,
            message: apiMessage(text, t("main.control.status", { status: response.status })),
          };
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    }
    return { ok: false, message: t("main.sched.notFound") };
  });

  /** Removes a timed task. Work it already started is unaffected. */
  handle("schedules:remove", async (id: unknown) => {
    if (typeof id !== "string") return { ok: false, message: t("main.sched.badRequest") };
    if (await host.scheduleStore.remove(id)) return { ok: true };
    const repo = scheduleOrgRepo();
    if (repo !== undefined) {
      try {
        const response = await memberApi(`/v1/admin/runner/tasks/schedules/${id}/remove`, {
          method: "POST",
        });
        const text = await response.text();
        if (!response.ok) {
          if (response.status === 401) await account.forget();
          return {
            ok: false,
            message: apiMessage(text, t("main.control.status", { status: response.status })),
          };
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    }
    return { ok: false, message: t("main.sched.notFound") };
  });

  /** The shown conversation's writable subagents: those it started this time and those still waiting with a worktree. */
  handle("subagents:list", async (): Promise<SubagentView[]> => {
    const c = ctx().active;
    if (c === undefined) return [];
    const trees = await host.subagentTrees.list(c.id);
    const live = new Set(trees.map((tree) => tree.id));
    // A card whose worktree is gone already ended one way or another — merged,
    // discarded, or cleaned out-of-band. "Ready" would be a lie with a merge
    // button that only errors; the audit log keeps what happened.
    const shown = new Map(
      [...(c.subagents ?? [])].filter(
        ([id, view]) => live.has(id) || view.state === "starting" || view.state === "running",
      ),
    );
    for (const tree of trees) {
      if (shown.has(tree.id)) continue;
      shown.set(tree.id, {
        id: tree.id,
        title: tree.title,
        state: "ready",
        branch: tree.branch,
        files: await host.subagentTrees.changes(tree).catch(() => []),
        ...(tree.report === undefined ? {} : { message: tree.report }),
        ...(tree.verification === undefined ? {} : { verification: tree.verification }),
      });
    }
    return [...shown.values()];
  });
  handle("subagents:diff", async (id: unknown) => {
    const found = await idleSubagent(id);
    if ("error" in found) return { files: [], patch: "", error: found.error };
    try {
      return {
        files: await host.subagentTrees.changes(found.tree),
        patch: await host.subagentTrees.patch(found.tree),
      };
    } catch (error) {
      return {
        files: [],
        patch: "",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
  /** The person merges a subagent's changes: the click is the confirmation; the writes still go through the core. */
  handle("subagents:merge", async (id: unknown) => {
    const found = await idleSubagent(id);
    if ("error" in found) return { ok: false, message: found.error };
    await found.c.boot.catch(() => undefined);
    try {
      await verifyGroupReview(host, found.c.project, found.c.id);
    } catch {
      return { ok: false, message: t("meeting.stale") };
    }
    const result = await mergeSubagent(
      host.delegateHost(found.c),
      found.tree,
      { ask: false, by: account.user?.login || "person" },
      new AbortController().signal,
    );
    if (result.ok && found.tree.manualReview) {
      const binding = (await host.marks.all())[found.c.id]?.groupExecution;
      await host.marks.reviewed(
        found.c.id,
        "merged",
        binding ? await projectVersion(found.c.project) : undefined,
      );
    }
    return {
      ok: result.ok,
      message: result.ok
        ? t("main.subagent.merged", { n: result.merged.length })
        : result.conflicts.length > 0
          ? t("main.subagent.conflicts", {
              n: result.conflicts.length,
              list: result.conflicts.map((item) => item.path).join("、"),
            })
          : t("main.subagent.failed", { detail: result.message }),
    };
  });
  handle("subagents:discard", async (id: unknown) => {
    const found = await idleSubagent(id);
    if ("error" in found) return { ok: false, message: found.error };
    await discardSubagent(host.delegateHost(found.c), found.tree, account.user?.login || "person");
    if (found.tree.manualReview) await host.marks.reviewed(found.c.id, "discarded");
    return { ok: true };
  });
  handle("subagents:prefs", () => host.subagentPrefs.value);
  handle("subagents:setPrefs", (input: unknown) =>
    host.subagentPrefs.save((input ?? {}) as { writable?: boolean; max?: number }),
  );
  /** Throws the worktree away; the conversation carries on in the project's checkout. */
  handle("worktree:remove", async () => {
    const c = ctx().active;
    const tree = c?.worktree;
    if (c === undefined || tree === undefined || ctx().workspace === undefined)
      return { ok: false };
    if (c.running !== undefined) return { ok: false, message: t("main.subagent.busyStop") };
    if (!(await completeHistory(c))) return { ok: false, message: t("main.session.readFail") };
    await c.writes;
    if (c.retryWrite !== undefined) return { ok: false, message: t("main.session.writeFail") };
    if (ctx().active !== c || c.running !== undefined || c.queue.length > 0)
      return { ok: false, message: t("main.subagent.busyStop") };
    await host.retire(c);
    await host.worktrees.remove(tree);
    if (
      (await host.marks.all())[c.id]?.groupExecution &&
      !(await host.marks.all())[c.id]?.meetingReview
    )
      await host.marks.reviewed(c.id, "discarded");
    void ctx()
      .gateway?.recordFetch("worktree", `removed ${tree.branch}`)
      .catch(() => undefined);
    const fresh = await host.createConversation(
      c.session === undefined ? undefined : { ...c.session, messages: c.history },
    );
    ctx().active = fresh;
    host.rememberSession(fresh.id);
    hold();
    emit({ type: "sessions" });
    return { ok: true, message: t("main.subagent.discarded") };
  });
  handle("jobs:list", async () => {
    await ctx().active?.boot.catch(() => undefined);
    return (
      ctx()
        .active?.core.listJobs()
        .catch(() => []) ?? []
    );
  });
  handle("jobs:output", async (id: unknown) => {
    await ctx().active?.boot.catch(() => undefined);
    return typeof id === "number"
      ? ((await ctx()
          .active?.core.jobOutput(id)
          .catch(() => undefined)) ?? null)
      : null;
  });
  handle("jobs:stop", async (id: unknown) => {
    await ctx().active?.boot.catch(() => undefined);
    if (typeof id === "number")
      await ctx()
        .active?.core.stopJob(id)
        .catch(() => undefined);
  });
}

/**
 * A personal timed task firing: its own conversation, so whatever is on screen
 * is left alone. Resolves once the conversation exists and its run has started:
 * the run itself is `done` — a window's lifecycle chain must not wait for it,
 * or switching projects would queue behind the whole run.
 */
async function fireSchedule(
  host: Host,
  item: LocalSchedule,
): Promise<{ c: Conversation; done: Promise<void> }> {
  const c = await host.createConversation(undefined, undefined, undefined, item.workspace);
  emit({ type: "sessions" });
  const shown = c.home.window ?? ctx().window;
  if (shown !== undefined && !shown.isDestroyed() && !shown.isFocused()) {
    const notice = new Notification({
      title: t("main.notify.sched"),
      body: item.prompt.replace(/\s+/g, " ").slice(0, 100),
    });
    notice.on("click", () => {
      shown.show();
      sendTo(c.home, { type: "reveal", project: c.project, session: c.id });
    });
    notice.show();
  }
  // send answers its own errors; nothing here waits on the run.
  const done = host.send(c, item.prompt);
  void done.catch(() => undefined);
  return { c, done };
}

/**
 * A timed task whose project no window has open. It fires all the same: the
 * project's own core, its external servers and the policy cached for its
 * repository are what opening it in a window would bring, and the conversation
 * works in the background until the project is opened and it is picked up.
 */
async function fireHeadless(host: Host, item: LocalSchedule): Promise<void> {
  if (!existsSync(item.workspace)) return;
  // Events and notifications answer to a window where one exists; early in
  // start-up none does yet, and the first context — which stands in for work
  // no window started — carries the scope meanwhile.
  const display =
    contexts.find((each) => each.window !== undefined && !each.window.isDestroyed()) ?? contexts[0];
  if (display === undefined) return;
  await runIn(display, async () => {
    try {
      // The project's core first: it unlocks the conversation store and says
      // which repository this is, so the policy cache read is the right one.
      const core = await host.projectCore(item.workspace);
      // A workspace that is not a repository has no bundle to fetch: bundles
      // are issued for one repository and the core refuses one issued for none.
      const repository =
        (process.env.KAELVIK_POLICY_KEY
          ? (await core.policy().catch(() => undefined))?.repository
          : undefined) ?? "";
      if (repository !== "") {
        host.policySync.use(repository);
        // Reading what is kept warms the tag, so an unchanged bundle is not downloaded again.
        await host.policySync.cached(repository).catch(() => undefined);
        const fresh = await host.policySync.fetch().catch(() => undefined);
        if (fresh !== undefined) {
          // Only what the core accepts is kept — a bundle it refuses (wrong
          // repository, expired, bad signature) must not become the cached copy.
          try {
            await core.loadPolicy(fresh);
            await host.policySync.remember(fresh).catch(() => undefined);
          } catch {
            // Refused: the conversation's own boot falls back to the copy already kept.
          }
        }
      }
      void host.syncMcpProject(item.workspace).catch(() => undefined);
      // The project joins the remembered ones, so the conversation starting
      // here is found in the sidebar afterwards rather than firing invisibly.
      await updateMemory(host.memoryFile(), (now) => ({
        ...now,
        recent: withRecent(now.recent, item.workspace),
      })).catch(() => undefined);
      const fired = await fireSchedule(host, item);
      // The tree shows a project's conversations from the listing cached while
      // it is open; one never opened has no cache, so the finished conversation
      // is written there now or it would vanish when it retires.
      await fired.done;
      await fired.c.writes.catch(() => undefined);
      const marked = await host.marks
        .all()
        .catch(() => ({}) as Record<string, { archived?: boolean }>);
      const saved = await core.listSessions().catch(() => []);
      const latest = saved
        .filter((each) => marked[each.id]?.archived !== true)
        .sort((x, y) => y.updatedAt - x.updatedAt)
        .slice(0, 8)
        .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }));
      await updateMemory(host.memoryFile(), (now) => ({
        ...now,
        sessions: { ...now.sessions, [item.workspace]: latest },
      })).catch(() => undefined);
    } catch (error) {
      console.error(
        `A timed task of ${item.workspace} could not fire:`,
        error instanceof Error ? error.message : error,
      );
    }
  });
}

/**
 * Personal timed tasks whose moment has come, whichever project they belong
 * to: one open on a window fires in that window's scope, any other fires
 * headless. A moment that passed while the desktop was closed is skipped.
 */
async function scheduleTick(host: Host): Promise<void> {
  for (const item of await host.scheduleStore.dueAll()) {
    const open = contexts.find(
      (each) => each.workspace === item.workspace && each.window !== undefined,
    );
    if (open !== undefined) {
      // The fire joins that window's lifecycle and scope, so the conversation
      // it starts belongs to the project the task was set on.
      const run = open.lifecycle.then(() => runIn(open, () => fireSchedule(host, item)));
      open.lifecycle = run.catch(() => undefined);
    } else {
      void fireHeadless(host, item);
    }
  }
}

// KAELVIK_SCHEDULE_TICK_MS shortens the interval for the end-to-end tests.
export function startScheduleTicker(host: Host): void {
  setInterval(
    () => void scheduleTick(host),
    Number(process.env.KAELVIK_SCHEDULE_TICK_MS) || 30_000,
  ).unref();
}
