/**
 * The submission worker (ADR 0018): after a submit-enabled runner task finishes,
 * this drives the frozen workspace through verification, a second-person approval,
 * and — only once that approval is consumed — the write credential, the push and
 * the pull request. Everything is a conditional state transition on
 * `runner_submissions`, so a restart, a duplicate tick or a racing worker can
 * never push twice. The write credential exists only inside the driver's broker
 * exchange, minutes before the push; it is never written anywhere.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type VerifyCommandResult,
  type VerifyReport,
  verificationMarkdown,
} from "@kaelvik/agent-runtime";
import { sql } from "drizzle-orm";
import type { ApprovalsService } from "./approvals.service.js";
import type { AuditService } from "./audit.service.js";
import { roleCapabilities } from "./capabilities.js";
import type { Database } from "./database.js";
import type { CodeHost } from "./github-app.js";
import type { PolicyService } from "./policy.service.js";
import type { ProjectsService } from "./projects.service.js";
import type { ReviewService } from "./review.service.js";
import { runnerTaskDir } from "./runner.service.js";

export interface SubmissionSettings {
  /** The control plane's data directory; task workspaces live beside it. */
  root: string;
  /** Absolute paths the gate commands must never read, enforced by the core. */
  denyRead?: readonly string[] | undefined;
  driverEntry: string;
  coreBinary?: string;
  policyKey: string;
  gitHost: { host: string; baseUrl?: string };
  /** Test seam: replaces process spawning. */
  spawn?: typeof spawn;
  /** Test seam: replaces the clock. */
  now?: () => number;
}

const rowsOf = (result: unknown): Record<string, unknown>[] =>
  (Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])) as Record<
    string,
    unknown
  >[];

/**
 * How the agent's automatic verification came out, from the task's result
 * file, as a section for the pull request. Only the outcome travels: command
 * lines and timings, never their output, which may quote the code.
 */
export function verificationSection(dir: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
  } catch {
    return "";
  }
  const raw = (parsed as { verification?: unknown } | null)?.verification;
  if (typeof raw !== "object" || raw === null) return "";
  const given = raw as Record<string, unknown>;
  const status = given.status;
  if (status !== "passed" && status !== "failed" && status !== "blocked") return "";
  const whole = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  const statuses = new Set(["passed", "failed", "timeout", "blocked"]);
  const commands: VerifyCommandResult[] = (Array.isArray(given.commands) ? given.commands : [])
    .slice(0, 8)
    .flatMap((item) => {
      const command = item as Record<string, unknown>;
      if (typeof command.command !== "string" || !statuses.has(String(command.status))) return [];
      return [
        {
          command: command.command.replace(/[\r\n`]+/g, " ").slice(0, 200),
          kind: "test",
          status: command.status as VerifyCommandResult["status"],
          ms: whole(command.ms),
          output: "",
        },
      ];
    });
  const report: VerifyReport = {
    status,
    round: whole(given.round),
    maxRounds: whole(given.maxRounds),
    commands,
    final: true,
    ...(typeof given.note === "string"
      ? { note: given.note.replace(/[\r\n]+/g, " ").slice(0, 200) }
      : {}),
  };
  return `\n\n${verificationMarkdown(report)}`;
}

const SUBAGENT_STATE: Record<string, string> = {
  ready: "未合并",
  merged: "已合并",
  conflict: "有冲突，未合并",
  failed: "失败",
  discarded: "已丢弃",
  empty: "没有改动",
};
const SUBAGENT_VERIFY: Record<string, string> = {
  passed: "验证通过",
  failed: "验证未通过",
  blocked: "验证未执行",
};

/**
 * The writable subagents the task split its work into (ADR 0065), from the
 * result file, as a section for the pull request: each one's outcome and its
 * own verification, never its output. Titles are the agent's words, so they
 * are flattened and cut short.
 */
export function subagentSection(dir: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
  } catch {
    return "";
  }
  const raw = (parsed as { subagents?: unknown } | null)?.subagents;
  if (!Array.isArray(raw)) return "";
  const rows = raw.slice(0, 16).flatMap((item) => {
    const given = (typeof item === "object" && item !== null ? item : {}) as Record<
      string,
      unknown
    >;
    if (typeof given.id !== "string" || !/^sa-[0-9a-f]{8}$/.test(given.id)) return [];
    const state = SUBAGENT_STATE[String(given.state)];
    if (state === undefined) return [];
    const title =
      typeof given.title === "string"
        ? given.title
            .replace(/[\r\n`*_[\]<>|#]+/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 60)
        : "";
    const files = Array.isArray(given.files) ? given.files.length : 0;
    const status = (given.verification as { status?: unknown } | undefined)?.status;
    const checked = typeof status === "string" ? SUBAGENT_VERIFY[status] : undefined;
    return [
      `- \`${given.id}\` ${title}：${state} · ${files} 个文件${checked === undefined ? "" : ` · ${checked}`}`,
    ];
  });
  if (rows.length === 0) return "";
  return `\n\n**子 agent**（${rows.length} 个，各自在独立 worktree 里完成并验证）\n${rows.join("\n")}`;
}

/** A driver in flight, with what it needs answering. */
interface Driving {
  child: ChildProcessWithoutNullStreams;
  done: Promise<Record<string, unknown>[]>;
}

export class SubmissionService {
  readonly #db: Database;
  readonly #approvals: ApprovalsService;
  readonly #audit: AuditService;
  readonly #policy: PolicyService;
  readonly #projects: ProjectsService;
  readonly #reviews: ReviewService;
  readonly #host: CodeHost | undefined;
  readonly #settings: SubmissionSettings;
  readonly #inflight = new Map<string, Driving>();

  constructor(
    db: Database,
    approvals: ApprovalsService,
    audit: AuditService,
    policy: PolicyService,
    projects: ProjectsService,
    reviews: ReviewService,
    host: CodeHost | undefined,
    settings: SubmissionSettings,
  ) {
    this.#db = db;
    this.#approvals = approvals;
    this.#audit = audit;
    this.#policy = policy;
    this.#projects = projects;
    this.#reviews = reviews;
    this.#host = host;
    this.#settings = settings;
  }

  /** Where task results are announced, late-bound like the runner's channels. */
  #notifier: ((org: string, creatorId: string, text: string) => Promise<void>) | undefined;

  bindNotifier(notifier: (org: string, creatorId: string, text: string) => Promise<void>): void {
    this.#notifier = notifier;
  }

  /** Best effort: a notice that fails changes nothing about the submission it reports. */
  #announce(org: string, creatorId: string, text: string): void {
    if (creatorId !== "") void this.#notifier?.(org, creatorId, text).catch(() => undefined);
  }

  #now(): number {
    return this.#settings.now?.() ?? Date.now();
  }

  /** One tick of the state machine; safe to call at any rate, from the recovery loop. */
  async tick(org: string): Promise<void> {
    await this.#beginFinished(org).catch(() => undefined);
    await this.#advanceAwaiting(org).catch(() => undefined);
  }

  /** Done submit-enabled tasks without a submission row get verified. */
  async #beginFinished(org: string): Promise<void> {
    const tasks = await this.#db.within(org, async (db) => {
      const result = await db.execute(
        sql`select t.id, t.repo, t.creator_id, t.creator_login, t.verification, t.submit_base, t.submit_base_commit, t.submit_title, t.submit_head, t.fix_of
            from runner_tasks t
            where t.status = 'done' and t.submit_mode = 'deferred' and t.submit_base_commit is not null
              and not exists (select 1 from runner_submissions s where s.task_id = t.id
                              and (s.status <> 'checking' or s.updated_at >= now() - interval '15 minutes'))
            order by t.finished_at limit 3`,
      );
      return rowsOf(result);
    });
    for (const task of tasks) {
      const taskId = String(task.id);
      if (this.#inflight.has(taskId)) continue;
      // A CI-fix task keeps the review's head branch and reuses its pull request;
      // an ordinary deferred task submits a fresh `kaelvik/<id>` branch (FR-GIT-05).
      const fixOf = task.fix_of === null ? undefined : String(task.fix_of);
      const head =
        task.submit_head === null || String(task.submit_head) === ""
          ? `kaelvik/${taskId}`
          : String(task.submit_head);
      const existingPr = await this.#existingPullRequest(org, fixOf);
      const repo = String(task.repo);
      const title = String(task.submit_title || `Kaelvik runner task ${taskId}`);
      const spec = {
        taskId,
        repo,
        branch: head,
        base: String(task.submit_base),
        baseCommit: String(task.submit_base_commit),
        creatorId: String(task.creator_id),
        creatorLogin: String(task.creator_login),
        title,
      };
      if (
        !(await this.#insertRow(org, {
          ...spec,
          ...(existingPr === undefined ? {} : { url: existingPr }),
        }))
      )
        continue;
      if (
        (task.verification !== null &&
          task.verification !== "passed" &&
          task.verification !== "not_run") ||
        (fixOf !== undefined && existingPr === undefined)
      ) {
        const error =
          fixOf !== undefined && existingPr === undefined
            ? "the original review URL is missing"
            : `automatic verification: ${String(task.verification)}`;
        await this.#transition(org, taskId, ["checking"], {
          status: "failed",
          error,
          finished: true,
          byTask: true,
        });
        await this.#audit.record(org, `runner:${spec.creatorLogin}`, {
          tool: "runner-submit",
          target: `${repo} ${taskId}`,
          decision: "refused",
          detail: error,
        });
        continue;
      }
      void this.#verify(org, spec).catch(() =>
        this.#transition(org, taskId, ["checking"], {
          status: "failed",
          error: "submission verification failed",
          finished: true,
          byTask: true,
        }).catch(() => undefined),
      );
    }
  }

  /** Spend the exact approval and claim the matching push in one transaction. */
  async #advanceAwaiting(org: string): Promise<void> {
    const rows = await this.#db.within(org, async (db) => {
      // A driver can run for ten minutes. Only a claim that never issued a
      // credential is safe to replay after its lease expires.
      await db.execute(sql`update runner_submissions
        set status = case when broker_started_at is null then 'approved' else 'failed' end,
            error = case when broker_started_at is null then ''
                    else 'remote outcome unknown; reconcile the review branch before retrying' end,
            finished_at = case when broker_started_at is null then null else now() end,
            updated_at = now()
        where status = 'pushing' and updated_at < now() - interval '15 minutes'`);
      const pending = rowsOf(
        await db.execute(sql`
        select s.*, t.creator_id, t.creator_login, a.status as approval_status,
          (a.kind = 'runner-submit' and a.requester_id = t.creator_id
            and a.target = s.repo || ' ' || t.id::text and a.submission_commit = s.commit
            and s.commit ~ '^[0-9a-f]{40}$' and s.repo = t.repo
            and s.branch = coalesce(nullif(t.submit_head, ''), 'kaelvik/' || t.id::text)
            and s.base = t.submit_base and s.base_commit = t.submit_base_commit
            and t.status = 'done' and t.submit_mode = 'deferred'
            and (t.verification is null or t.verification in ('passed', 'not_run'))) as matches
        from runner_submissions s join runner_tasks t on t.id = s.task_id
          join approvals a on a.id = s.approval_id
        where (s.status = 'awaiting_approval' and (a.status <> 'pending' or a.expires_at <= now()))
           or s.status = 'approved'
        order by s.updated_at limit 5 for update of s, a skip locked`),
      );
      const claimed: Record<string, unknown>[] = [];
      for (const row of pending) {
        const id = String(row.id);
        const approvalId = String(row.approval_id);
        let status: string;
        if (row.approval_status === "pending" || row.approval_status === "expired") {
          await db.execute(sql`update approvals set status = 'expired'
            where id = ${approvalId} and status = 'pending' and expires_at <= now()`);
          status = "expired";
        } else if (row.approval_status === "denied") {
          status = "denied";
        } else if (
          row.matches === true &&
          row.approval_status === "approved" &&
          row.status === "awaiting_approval"
        ) {
          await db.execute(sql`update approvals set status = 'used' where id = ${approvalId}`);
          status = "pushing";
        } else if (
          row.matches === true &&
          row.approval_status === "used" &&
          row.status === "approved"
        ) {
          status = "pushing";
        } else {
          status = "failed";
        }
        await db.execute(sql`update runner_submissions set status = ${status}, updated_at = now(),
          error = ${status === "failed" ? "the approval does not match the verified submission" : ""},
          finished_at = case when ${status} = 'pushing' then null else now() end
          where id = ${id}`);
        claimed.push({ ...row, status });
      }
      return claimed;
    });
    for (const row of rows) {
      if (row.status === "pushing") {
        void this.#push(org, row).catch(() =>
          this.#transition(org, String(row.id), ["pushing"], {
            status: "failed",
            error: "submission interrupted; reconcile the review branch before retrying",
            finished: true,
          }).catch(() => undefined),
        );
      } else if (row.status === "denied" || row.status === "expired") {
        this.#announce(
          org,
          String(row.creator_id ?? ""),
          row.status === "denied"
            ? `你在 ${String(row.repo)} 的提交评审被驳回了，更改不会推送。`
            : `你在 ${String(row.repo)} 的提交评审过期了，更改不会推送。`,
        );
      }
    }
  }

  /** The pull request the submission named by `fixOf` opened, when one did. */
  async #existingPullRequest(org: string, fixOf: string | undefined): Promise<string | undefined> {
    if (fixOf === undefined) return undefined;
    return this.#db.within(org, async (db) => {
      const rows = rowsOf(
        await db.execute(
          sql`select url from runner_submissions where id = ${fixOf} and status = 'opened' limit 1`,
        ),
      );
      const url = rows[0]?.url;
      return typeof url === "string" && url !== "" ? url : undefined;
    });
  }

  /** Runs the driver in verify mode and records the outcome. */
  async #verify(
    org: string,
    spec: {
      taskId: string;
      repo: string;
      branch: string;
      base: string;
      baseCommit: string;
      creatorId: string;
      creatorLogin: string;
      title: string;
    },
  ): Promise<void> {
    const lines = await this.#drive(org, { ...spec, push: false });
    const verify = lines.find((line) => line.type === "verify");
    if (
      verify?.ok === true &&
      typeof verify.commit === "string" &&
      /^[0-9a-f]{40}$/.test(verify.commit)
    ) {
      const checks = Array.isArray(verify.checks) ? verify.checks.join(", ") : "";
      // The approval binds the exact commit through the row, and its summary shows
      // what passed — never the diff, the prompt or the answer.
      const requested = await this.#approvals.requestSubmission(
        org,
        spec.taskId,
        verify.commit,
        [
          `无人值守任务 ${spec.taskId} 请求提交评审`,
          `仓库 ${spec.repo}，分支 ${spec.branch} → ${spec.base}`,
          `commit ${verify.commit}，已通过：${checks}`,
        ].join("\n"),
      );
      if (!requested) return;
      await this.#audit.record(org, `runner:${spec.creatorLogin}`, {
        tool: "runner-submit",
        target: `${spec.repo} ${spec.taskId}`,
        decision: "asked",
        detail: `verified: ${checks}`.slice(0, 300),
      });
      return;
    }
    const error = typeof verify?.error === "string" ? verify.error : "verification did not answer";
    await this.#transition(org, spec.taskId, ["checking"], {
      status: "failed",
      error,
      finished: true,
      byTask: true,
    });
    this.#announce(org, spec.creatorId, `你在 ${spec.repo} 的提交验证失败：${error.slice(0, 120)}`);
    await this.#audit.record(org, `runner:${spec.creatorLogin}`, {
      tool: "runner-submit",
      target: `${spec.repo} ${spec.taskId}`,
      decision: "refused",
      detail: error.slice(0, 300),
    });
  }

  /** The push phase: re-verify everything, then credential, push and pull request. */
  async #push(org: string, row: Record<string, unknown>): Promise<void> {
    const id = String(row.id);
    const taskId = String(row.task_id);
    const lines = await this.#drive(org, {
      taskId,
      repo: String(row.repo),
      branch: String(row.branch),
      base: String(row.base),
      baseCommit: String(row.base_commit),
      creatorId: String(row.creator_id ?? ""),
      creatorLogin: String(row.creator_login ?? "runner-submit"),
      title: String(row.title),
      // A CI-fix submission pushes onto the review's own branch; its pull
      // request already exists and is reused, never re-opened (FR-GIT-05).
      pullRequestUrl:
        typeof row.url === "string" && row.url !== "" ? (row.url as string) : undefined,
      expectedCommit: String(row.commit),
      push: true,
    });
    const result = lines.find((line) => line.type === "result");
    if (result?.ok === true) {
      await this.#transition(org, id, ["pushing"], {
        status: "opened",
        url: typeof result.url === "string" ? result.url : "",
        finished: true,
      });
      this.#announce(
        org,
        String(row.creator_id ?? ""),
        `你在 ${String(row.repo)} 的更改已通过评审并推送，合并请求：${typeof result.url === "string" ? result.url : ""}`,
      );
      return;
    }
    const error =
      typeof result?.error === "string"
        ? result.error
        : typeof lines.find((l) => l.type === "verify")?.error === "string"
          ? String((lines.find((l) => l.type === "verify") as { error: unknown }).error)
          : "the driver ended without a result";
    await this.#transition(org, id, ["pushing"], { status: "failed", error, finished: true });
    this.#announce(
      org,
      String(row.creator_id ?? ""),
      `你在 ${String(row.repo)} 的提交推送失败：${error.slice(0, 120)}`,
    );
    await this.#audit.record(org, "runner-submit", {
      tool: "runner-submit",
      target: `${String(row.repo)} ${taskId}`,
      decision: "failed",
      detail: error.slice(0, 300),
    });
  }

  /** Spawns the driver and brokers its credential and pull-request requests. */
  async #drive(
    org: string,
    spec: {
      taskId: string;
      repo: string;
      branch: string;
      base: string;
      baseCommit: string;
      creatorId: string;
      creatorLogin: string;
      expectedCommit?: string;
      title: string;
      /** The pull request a fix push updates; absent when a new one must be opened. */
      pullRequestUrl?: string | undefined;
      push: boolean;
    },
  ): Promise<Record<string, unknown>[]> {
    if (spec.push && this.#host === undefined) {
      return [{ type: "result", ok: false, error: "no code host" }];
    }
    const dir = runnerTaskDir(this.#settings.root, spec.taskId);
    const workspace = join(dir, "workspace");
    // A fresh policy bundle for the creator and repository, signed now.
    // The bundle carries the creator's real project role — re-read now, so a demotion
    // since the task finished is honoured at verification and again at the push.
    const role = await this.#orgRole(org, spec.creatorId);
    const project =
      role === undefined
        ? undefined
        : await this.#projects.roleIn(org, spec.repo, {
            id: spec.creatorId,
            role,
          });
    if (project?.role !== "maintainer" && project?.role !== "developer") {
      return [
        {
          type: "verify",
          ok: false,
          error: "creator is no longer a maintainer or developer of the project",
        },
      ];
    }
    const issued = await this.#policy.current(org, this.#now(), {
      repository: spec.repo,
      project: {
        key: spec.repo,
        name: project.name,
        role: project.role,
      },
    });
    if (issued === undefined) return [{ type: "verify", ok: false, error: "no policy published" }];
    const bundle = issued.signed();
    const specFile = join(dir, `submission-${spec.push ? "push" : "verify"}.json`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      specFile,
      JSON.stringify({
        mode: spec.push ? "push" : "verify",
        expectedCommit: spec.expectedCommit,
        workspace,
        binary: this.#coreBinary(),
        auditLog: join(dir, "submission-audit.log"),
        policyKey: this.#settings.policyKey,
        bundle,
        gitHost: this.#settings.gitHost,
        actor: spec.creatorLogin,
        session: spec.taskId,
        repo: spec.repo,
        branch: spec.branch,
        base: spec.base,
        baseCommit: spec.baseCommit,
        title: spec.title,
        body: `无人值守任务 ${spec.taskId}\n创建者 ${spec.creatorLogin}\n分支 ${spec.branch}${verificationSection(dir)}${subagentSection(dir)}`,
      }),
      { mode: 0o600 },
    );
    const make = this.#settings.spawn ?? spawn;
    // The driver is control-plane code, not agent environment: it inherits the server
    // environment. Windows children cannot even start git without SYSTEMROOT and friends.
    // The driver executes the organization's gate commands inside a workspace the
    // task wrote, so it must not carry the control plane's environment: the admin
    // token, the database location and the code host's key would otherwise be one
    // gate command away. It needs nothing but a path and the platform basics.
    const driverEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      ...(process.env.SYSTEMROOT === undefined ? {} : { SYSTEMROOT: process.env.SYSTEMROOT }),
      ...(process.env.TEMP === undefined ? {} : { TEMP: process.env.TEMP }),
      ...(process.env.TMP === undefined ? {} : { TMP: process.env.TMP }),
      ...(process.env.HOME === undefined ? {} : { HOME: process.env.HOME }),
      ...(process.env.USERPROFILE === undefined ? {} : { USERPROFILE: process.env.USERPROFILE }),
      // The gates run in a workspace the task wrote; the control plane's state must
      // stay unreadable there exactly as it was during the task itself.
      ...((this.#settings.denyRead ?? []).length === 0
        ? {}
        : { KAELVIK_DENY_READ: (this.#settings.denyRead ?? []).join("\n") }),
    };
    const child = make(process.execPath, [this.#settings.driverEntry, specFile], {
      stdio: ["pipe", "pipe", "pipe"],
      env: driverEnv,
    }) as ChildProcessWithoutNullStreams;
    const host = this.#host as CodeHost;
    const reviews = this.#reviews;
    const audit = this.#audit;
    const repo = spec.repo;
    const branch = spec.branch;
    const base = spec.base;
    const title = spec.title;
    const verified = `${verificationSection(dir)}${subagentSection(dir)}`;
    const lines: Record<string, unknown>[] = [];
    let credentialRequested = false;
    let credentialGranted = false;
    let reviewRequested = false;
    let reviewUrl: string | undefined;
    const done = new Promise<Record<string, unknown>[]>((resolve) => {
      let text = "";
      child.stdout.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
        const parts = text.split("\n");
        text = parts.pop() ?? "";
        for (const part of parts) {
          if (part.trim() === "") continue;
          let line: Record<string, unknown>;
          try {
            line = JSON.parse(part) as Record<string, unknown>;
          } catch {
            continue;
          }
          lines.push(line);
          if (line.type === "credential_request" || line.type === "pr_request") {
            if (
              !spec.push ||
              !spec.expectedCommit ||
              line.commit !== spec.expectedCommit ||
              (line.type === "credential_request"
                ? credentialRequested
                : !credentialGranted || reviewRequested)
            ) {
              child.stdin.write(
                `${JSON.stringify({ error: "request does not match the approved submission" })}\n`,
              );
              continue;
            }
          }
          if (line.type === "credential_request") {
            credentialRequested = true;
            // The write credential exists only inside this answer, minutes before
            // the push; it is never written to disk, the environment or the log.
            void (async () => {
              try {
                const lease = await this.#db.within(org, (db) =>
                  db.execute(sql`
                  update runner_submissions set broker_started_at = now(), updated_at = now()
                  where task_id = ${spec.taskId} and status = 'pushing' and commit = ${spec.expectedCommit}
                    and broker_started_at is null returning id`),
                );
                if (rowsOf(lease).length !== 1)
                  throw new Error("the submission lease is no longer active");
                const issuedToken = await host.token(repo, Date.now());
                credentialGranted = true;
                child.stdin.write(`${JSON.stringify({ token: issuedToken.token })}\n`);
              } catch (error) {
                child.stdin.write(
                  `${JSON.stringify({ error: error instanceof Error ? error.message : "no credential" })}\n`,
                );
              }
            })();
          } else if (line.type === "pr_request") {
            reviewRequested = true;
            void (async () => {
              try {
                if (spec.pullRequestUrl !== undefined) {
                  // The fix push updates the pull request the first submission
                  // opened; nothing new is created, so nothing is re-reviewed.
                  await audit.record(org, "runner-submit", {
                    tool: "git",
                    target: `${repo} ${branch}`,
                    decision: "pull_request_reused",
                    detail: spec.pullRequestUrl,
                  });
                  reviewUrl = spec.pullRequestUrl;
                  child.stdin.write(`${JSON.stringify({ url: reviewUrl })}\n`);
                  return;
                }
                const opened = await host.openPullRequest(
                  repo,
                  {
                    branch,
                    base,
                    title,
                    body: `${verified === "" ? "" : `${verified.trimStart()}\n\n`}---\nSubmitted by @${spec.creatorLogin} through Kaelvik runner.`,
                  },
                  Date.now(),
                );
                if (
                  opened.commit !== spec.expectedCommit ||
                  opened.branch !== branch ||
                  opened.base !== base ||
                  !opened.url
                ) {
                  throw new Error(
                    "the code host returned a different review target; reconcile before retrying",
                  );
                }
                reviewUrl = opened.url;
                await audit.record(org, "runner-submit", {
                  tool: "git",
                  target: `${repo} ${branch}`,
                  decision: "pull_request",
                  detail: opened.url,
                });
                if (opened.ours) {
                  await reviews
                    .enqueue(
                      org,
                      {
                        id: spec.creatorId,
                        login: spec.creatorLogin,
                        name: spec.creatorLogin,
                        role: "member",
                        capabilities: [...roleCapabilities("member")],
                      },
                      {
                        repo,
                        branch,
                        base: opened.base,
                        title,
                        url: opened.url,
                        target: opened.target,
                        baseCommit: opened.baseCommit,
                        commit: opened.commit,
                      },
                    )
                    .catch(() => undefined);
                }
                child.stdin.write(`${JSON.stringify({ url: opened.url })}\n`);
              } catch (error) {
                child.stdin.write(
                  `${JSON.stringify({ error: error instanceof Error ? error.message : "not opened" })}\n`,
                );
              }
            })();
          }
        }
      });
      const timer = setTimeout(() => {
        child.kill();
        resolve(lines);
      }, 10 * 60_000);
      timer.unref?.();
      child.on("close", () => {
        clearTimeout(timer);
        resolve(lines);
      });
      child.on("error", () => {
        clearTimeout(timer);
        resolve(lines);
      });
    });
    this.#inflight.set(spec.taskId, { child, done });
    try {
      const replies = await done;
      if (
        spec.push &&
        replies.some(
          (line) =>
            line.type === "result" &&
            line.ok === true &&
            (!credentialGranted || !reviewUrl || line.url !== reviewUrl),
        )
      ) {
        return [{ type: "result", ok: false, error: "no approved review was opened" }];
      }
      return replies;
    } finally {
      this.#inflight.delete(spec.taskId);
    }
  }

  /** Same discovery as the CLI: configured first, then beside the build, then the cargo target. */
  #coreBinary(): string {
    const named = process.platform === "win32" ? "kaelvik-core.exe" : "kaelvik-core";
    const own = fileURLToPath(new URL(".", import.meta.url));
    for (const candidate of [
      this.#settings.coreBinary ?? "",
      join(own, named),
      resolve(own, "../../../target/debug", named),
      resolve(own, "../../../target/release", named),
    ]) {
      if (candidate !== "" && existsSync(candidate)) return candidate;
    }
    return "";
  }

  async #orgRole(org: string, userId: string): Promise<"admin" | "member" | undefined> {
    return this.#db.within(org, async (db) => {
      const rows = rowsOf(
        await db.execute(sql`select role from users where id = ${userId} and status = 'active'`),
      );
      if (!rows[0]) return;
      return rows[0]?.role === "admin" ? "admin" : "member";
    });
  }

  async #insertRow(
    org: string,
    spec: {
      taskId: string;
      repo: string;
      branch: string;
      base: string;
      baseCommit: string;
      title: string;
      url?: string;
    },
  ): Promise<boolean> {
    const inserted = await this.#db.within(org, (db) =>
      db.execute(
        sql`insert into runner_submissions (org_id, task_id, repo, branch, base, base_commit, commit, title, status, url)
            values (${org}, ${spec.taskId}, ${spec.repo}, ${spec.branch}, ${spec.base}, ${spec.baseCommit}, '', ${spec.title}, 'checking', ${spec.url ?? null})
            on conflict (org_id, task_id) do update set updated_at = now()
              where runner_submissions.status = 'checking'
                and runner_submissions.updated_at < now() - interval '15 minutes'
            returning id`,
      ),
    );
    return rowsOf(inserted).length === 1;
  }

  /** A conditional transition; resolves true only when this caller moved the row. */
  async #transition(
    org: string,
    idOrTask: string,
    from: string[],
    to: { status: string; error?: string; url?: string; finished?: boolean; byTask?: boolean },
  ): Promise<boolean> {
    return this.#db.within(org, async (db) => {
      const result =
        to.byTask === true
          ? await db.execute(
              sql`update runner_submissions
                  set status = ${to.status},
                      error = coalesce(${to.error ?? null}, error),
                      url = coalesce(${to.url ?? null}, url),
                      finished_at = coalesce(${to.finished === true ? new Date() : null}, finished_at),
                      updated_at = now()
                  where task_id = ${idOrTask} and status = ${from[0]}
                  returning id`,
            )
          : await db.execute(
              sql`update runner_submissions
                  set status = ${to.status},
                      error = coalesce(${to.error ?? null}, error),
                      url = coalesce(${to.url ?? null}, url),
                      finished_at = coalesce(${to.finished === true ? new Date() : null}, finished_at),
                      updated_at = now()
                  where id = ${idOrTask} and status = ${from[0]}
                  returning id`,
            );
      return rowsOf(result).length > 0;
    });
  }
}
