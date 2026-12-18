import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildHandoff,
  type HandoffFile,
  MAX_HANDOFF_BYTES,
  messagesFromReplay,
  packWork,
} from "@kaelvik/agent-runtime";
import type { RunnerSubmission, RunnerTask, SessionUser } from "@kaelvik/protocol";
import { desc, eq, type SQLWrapper, sql } from "drizzle-orm";
import type { AuditService } from "./audit.service.js";
import type { AuthService } from "./auth.service.js";
import { type CiLease, ownsPoll } from "./ci-lease.js";
import type { Database, Scoped } from "./database.js";
import type { CodeHost } from "./github-app.js";
import type { PolicyService } from "./policy.service.js";
import type { ProjectsService } from "./projects.service.js";
import type { ReplayService } from "./replay.service.js";
import { runnerTasks } from "./schema.js";

export type { RunnerTask } from "@kaelvik/protocol";

import type { Signer } from "./signing.js";

export interface RunnerSettings {
  /** Tasks running at once; more wait in the queue. */
  concurrency: number;
  /** Wall-clock minutes one task may take before its process tree is killed. */
  timeoutMinutes: number;
  /**
   * Writable subagents one task may run at once, each in a worktree of its
   * own and checked there (ADR 0065); 0 turns `delegate` off. Default 3.
   */
  subagents?: number;
  /** The control plane's data directory; task workspaces live beside it as `<root>-runner/<task id>`. */
  root: string;
  /** Absolute paths a task's commands must never read (the signing key, the embedded database, the environment file). */
  denyRead?: readonly string[] | undefined;
  /** The control plane address the runner child calls back, as tasks see it. */
  publicUrl: string;
  /** The CLI entry point (`apps/cli/dist/index.js`) the child runs. */
  cliEntry: string;
  /** Passed to the child when the core binary is not beside the CLI. */
  coreBinary?: string | undefined;
  /** Test seam: replaces child_process.spawn. */
  spawn?: typeof spawn;
  /** Test seam: replaces the git clone invocation. */
  clone?: (credential: { url: string; header: string }, into: string) => Promise<void>;
}

/** Where one task's workspace and home live. New tasks go to `<root>-runner/<id>`,
 * a sibling of the control plane's data directory, so the whole data directory can be
 * denied to a task's commands without covering the workspace itself; tasks written
 * before the move are still read from the legacy `<root>/runner/<id>`. */
export function runnerTaskDir(root: string, id: string): string {
  const modern = join(`${root}-runner`, id);
  if (existsSync(modern)) return modern;
  return join(root, "runner", id);
}

/** Where a task being created now goes: always the modern, sibling location. */
export function runnerTaskCreateDir(root: string, id: string): string {
  return join(`${root}-runner`, id);
}

interface Row {
  id: string;
  repo: string;
  creatorId: string;
  creatorLogin: string;
  assigneeId: string | null;
  assigneeLogin: string | null;
  status: string;
  error: string;
  reason: string;
  verification: string | null;
  changed: number;
  inputTokens: number;
  outputTokens: number;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  submitMode: string | null;
  submitBaseRequested: string | null;
  submitBaseCommit: string | null;
  submitTitle: string | null;
  submitHead?: string | null;
  fixOf?: string | null;
  ticketRef?: string;
}

/** One batch query attaching each task's submission state (ADR 0018), for list and get. */
const attachSubmissions = async (
  db: { execute: (query: SQLWrapper) => Promise<unknown> },
  tasks: RunnerTask[],
): Promise<void> => {
  if (tasks.length === 0) return;
  const result = await db.execute(
    sql`select task_id, status, commit, url, error, ci_state, ci_detail from runner_submissions
        where task_id in (${sql.join(
          tasks.map((task) => sql`${task.id}`),
          sql`, `,
        )})`,
  );
  const byTask = new Map(
    (rowsOf(result) as Record<string, unknown>[]).map((row) => [String(row.task_id), row]),
  );
  for (const task of tasks) {
    const row = byTask.get(task.id);
    if (row === undefined) continue;
    task.submission = {
      status: String(row.status) as RunnerSubmission["status"],
      ...(row.commit ? { commit: String(row.commit) } : {}),
      url: row.url === null || row.url === "" ? null : String(row.url),
      error: row.error === null ? "" : String(row.error),
      ciState: (row.ci_state === null ? "" : String(row.ci_state)) as RunnerSubmission["ciState"],
      ciDetail: row.ci_detail === null ? "" : String(row.ci_detail),
    };
  }
};

const shape = (row: Row): RunnerTask => ({
  id: row.id,
  repo: row.repo,
  creatorLogin: row.creatorLogin,
  ...(row.assigneeLogin === null || row.assigneeLogin === ""
    ? {}
    : { assignee: row.assigneeLogin }),
  status: row.status as RunnerTask["status"],
  error: row.error,
  reason: row.reason,
  ...(row.verification === null
    ? {}
    : { verification: row.verification as NonNullable<RunnerTask["verification"]> }),
  changed: row.changed,
  inputTokens: row.inputTokens,
  outputTokens: row.outputTokens,
  createdAt: row.createdAt.getTime(),
  startedAt: row.startedAt?.getTime() ?? null,
  finishedAt: row.finishedAt?.getTime() ?? null,
  ...(row.submitMode === null
    ? {}
    : {
        submit: {
          baseRequested: row.submitBaseRequested ?? "",
          title: row.submitTitle ?? "",
        },
      }),
  ...(row.ticketRef === undefined || row.ticketRef === "" ? {} : { ticketRef: row.ticketRef }),
  ...(row.fixOf === undefined || row.fixOf === null || row.fixOf === ""
    ? {}
    : { fixOf: row.fixOf }),
});

const rowsOf = (result: unknown): unknown[] =>
  Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? []);

function verificationOf(report: unknown): NonNullable<RunnerTask["verification"]> {
  if (report === undefined) return "not_run";
  if (report === null || typeof report !== "object") return "unknown";
  const { status, final } = report as { status?: unknown; final?: unknown };
  if (final === false) return "unknown";
  return status === "passed" || status === "failed" || status === "blocked" ? status : "unknown";
}

const VALID_ID = /^[0-9a-f-]{36}$/;
const REPO = /^[a-z0-9][a-z0-9._-]{0,49}\/[a-z0-9][a-z0-9._-]{0,99}$/;
/** Prompts are instructions to an unattended agent; bound their size as the desktop's composer does. */
const PROMPT_MAX = 8_000;
/** A git branch name, conservatively: no spaces, no `..`, no leading or trailing dot or slash, no `.lock`. */
export const BRANCH =
  /^(?!\.|\/)(?!.*\.\.)(?!.*[/.]$)(?!.*\.lock(\/|$))[A-Za-z0-9][A-Za-z0-9/_.-]{0,199}$/;
/** Review titles are written by the creator, not the agent; still bound them. */
export const TITLE_MAX = 200;
/** stdout of a whole run is kept only this far; the JSON result is its tail. */
const OUTPUT_CAP = 2_000_000;

/** Runs one command and resolves with its stdout, failing on a non-zero exit. */
async function capture(command: string, args: string[], cwd: string): Promise<string> {
  const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  const code = await new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  if (code !== 0) throw new Error(`${command} ${args[0] ?? ""} failed with ${code}`);
  return out.trim();
}

/** Runs one command and resolves with its exit code, capturing nothing. */
function execute(command: string, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-2_000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(0);
      else reject(new Error(stderr.trim() || `${command} exited with ${code}`));
    });
  });
}

/** Kills a child and everything it started, on either platform. */
function killTree(child: { pid?: number | undefined; kill(): void }): void {
  const pid = child.pid;
  try {
    child.kill();
  } catch {
    // Already gone.
  }
  if (pid === undefined) return;
  if (process.platform === "win32") {
    void execute("taskkill", ["/pid", String(pid), "/T", "/F"]).catch(() => undefined);
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
  }
}

/**
 * One-shot unattended agent tasks (ADR 0012). Each task is a CLI child
 * process of its own with an isolated home, a task-scoped session in the
 * creator's name, a read-only clone credential that never lands on disk, and
 * whatever confinement the host's security core enforces. The service itself
 * only queues, supervises and records lifecycles.
 */
export class RunnerService {
  readonly #db: Database;
  readonly #auth: AuthService;
  readonly #host: CodeHost | undefined;
  readonly #audit: AuditService;
  readonly #signer: Signer;
  readonly #projects: ProjectsService;
  readonly #settings: RunnerSettings;
  readonly #replay: ReplayService | undefined;
  readonly #policies: PolicyService | undefined;
  /** Children of tasks in flight, so cancel and timeout can kill them. */
  readonly #children = new Map<string, { kill(): void; pid?: number | undefined }>();
  /** Tasks anywhere in their lifecycle, including cloning before the child exists. */
  readonly #inflight = new Set<string>();
  /** Tasks an administrator cancelled; checked at every phase boundary so nothing cancelled starts new work. */
  readonly #cancelled = new Set<string>();
  /** Ordered, coalesced wake-ups share the global concurrency limit across tenants. */
  readonly #ready = new Set<string>();
  #lastServed: string | undefined;
  #pumping = false;
  #recoveryCutoff: Date | undefined;

  constructor(
    database: Database,
    auth: AuthService,
    host: CodeHost | undefined,
    audit: AuditService,
    signer: Signer,
    projects: ProjectsService,
    settings: RunnerSettings,
    takeover?: { replay?: ReplayService; policies?: PolicyService },
  ) {
    this.#db = database;
    this.#auth = auth;
    this.#host = host;
    this.#audit = audit;
    this.#signer = signer;
    this.#projects = projects;
    this.#settings = settings;
    this.#replay = takeover?.replay;
    this.#policies = takeover?.policies;
  }

  /**
   * Tasks the control plane died in the middle of are failures, not zombies:
   * their processes are gone with the server, so their rows must say so.
   */
  async recover(org: string): Promise<void> {
    await this.#db
      .within(org, async (db) => {
        if (this.#recoveryCutoff === undefined) {
          const rows = rowsOf(await db.execute(sql`select now() as now`)) as { now?: unknown }[];
          const now = rows[0]?.now;
          this.#recoveryCutoff ??= now instanceof Date ? now : new Date(String(now ?? Date.now()));
        }
        await db.execute(
          sql`with interrupted as (
            update runner_tasks set status = 'failed', error = 'control plane restarted', finished_at = now()
            where status in ('cloning', 'running') and (started_at is null or started_at < ${this.#recoveryCutoff})
            returning id, creator_id
          )
          update sessions s set revoked_at = now() from interrupted i
          where s.user_id = i.creator_id and s.device_key = 'runner-' || i.id::text and s.revoked_at is null`,
        );
      })
      // Pending tasks never started: they are still valid work, so fill the queue again.
      .then(() => this.#pump(org));
  }

  /**
   * Resolves the member an assignment names, accepting either the user's id or
   * login. The assignee must currently have a project role; being a member of
   * the organization alone is not enough (ADR 0066).
   */
  async #resolveAssignee(
    org: string,
    repo: string,
    given: string,
  ): Promise<{ id: string; login: string }> {
    const wanted = given.trim();
    if (wanted === "") throw new RunnerError(400, "An assignee is required.");
    const rows = await this.#db.within(org, async (db) => {
      const result = await db.execute(
        sql`select id, login, role, status from users where login = ${wanted} or id::text = ${wanted} limit 2`,
      );
      return rowsOf(result) as Record<string, unknown>[];
    });
    if (rows.length !== 1) throw new RunnerError(404, "No such member.");
    const row = rows[0] as Record<string, unknown>;
    if (String(row.status) !== "active") throw new RunnerError(400, "That member is not active.");
    const candidate = {
      id: String(row.id),
      login: String(row.login),
      role: String(row.role) === "admin" ? ("admin" as const) : ("member" as const),
    };
    const project = await this.#projects.roleIn(org, repo, candidate);
    if (project === undefined || project.role === "none") {
      throw new RunnerError(400, "The assignee must have a role in this project.");
    }
    return candidate;
  }

  /**
   * Assigns a task to a project member, or clears the assignment with null.
   * This records responsibility only; it neither changes the assignee's role
   * nor lets them approve their own request (ADR 0066).
   */
  async assign(
    org: string,
    id: string,
    actor: SessionUser,
    wanted: string | null,
  ): Promise<RunnerTask | undefined> {
    if (!VALID_ID.test(id)) return undefined;
    const current = await this.#db.within(org, async (db) => {
      const [row] = (await db
        .select()
        .from(runnerTasks)
        .where(eq(runnerTasks.id, id))
        .limit(1)) as unknown as Row[];
      return row;
    });
    if (current === undefined) return undefined;
    if (!actor.capabilities.includes("runner.manage") && current.creatorId !== actor.id) {
      throw new RunnerError(403, "Only the creator or an administrator may assign this task.");
    }
    const assignee =
      wanted === null || wanted.trim() === ""
        ? null
        : await this.#resolveAssignee(org, current.repo, wanted);
    await this.#db.within(org, async (db) => {
      await db.execute(
        sql`update runner_tasks
            set assignee_id = ${assignee?.id ?? null}, assignee_login = ${assignee?.login ?? null}
            where id = ${id}`,
      );
      // A submission approval already waiting for this task follows the current
      // assignment. A stale recommendation from a previous assignee is not carried.
      await db.execute(
        sql`update approvals
            set assignee_id = ${assignee?.id ?? null}, suggested_by = null, suggested_at = null
            where kind = 'runner-submit' and target = ${`${current.repo} ${id}`} and status = 'pending'`,
      );
    });
    void this.#audit
      .record(org, actor.login, {
        tool: "runner",
        target: `${current.repo} ${id}`,
        decision: assignee === null ? "unassigned" : "assigned",
        detail:
          assignee === null
            ? "unattended task assignment cleared"
            : `unattended task assigned to ${assignee.login}`,
      })
      .catch(() => undefined);
    return this.get(org, id);
  }

  /** Queues a task for `repo` in the creator's name. The prompt itself is a file, never a row. */
  async create(
    org: string,
    user: SessionUser,
    repo: string,
    prompt: string,
    scheduleId?: string,
    submit?: { base: string; title: string },
    assignee?: string,
    origin?: { ticket?: string },
  ): Promise<RunnerTask> {
    const assigned =
      assignee === undefined || assignee.trim() === ""
        ? null
        : await this.#resolveAssignee(org, repo, assignee);
    const publish = await this.#db.within(org, (db) =>
      this.stage(db, org, user, repo, prompt, {
        assigned,
        scheduleId,
        submit,
        ticket: origin?.ticket,
      }),
    );
    return publish();
  }

  /**
   * A task asked for from a chat tool. The channel only says who is asking; what
   * they may do is read here, fresh: the same `runner.manage` capability the
   * console's endpoint requires, then the ordinary project-role rules.
   */
  async createFromChat(
    org: string,
    userId: string,
    repo: string,
    prompt: string,
    submit?: { base: string; title: string },
  ): Promise<RunnerTask> {
    const user = await this.#db.findMember(org, userId);
    if (user === undefined) {
      throw new RunnerError(403, "You are not an active member of this organization.");
    }
    if (!user.capabilities.includes("runner.manage")) {
      throw new RunnerError(
        403,
        "Starting unattended tasks needs the runner.manage capability; ask an administrator to grant it.",
      );
    }
    return this.create(org, user, repo, prompt, undefined, submit);
  }

  /** Publish only after the caller commits the payload, task and any trigger cursor. */
  async stage(
    db: Scoped,
    org: string,
    user: SessionUser,
    repo: string,
    prompt: string,
    options: {
      assigned?: { id: string; login: string } | null;
      scheduleId?: string | undefined;
      scheduledFor?: Date;
      submit?: { base: string; title: string } | undefined;
      ticket?: string | undefined;
    },
  ): Promise<() => RunnerTask> {
    const { assigned = null, scheduleId, scheduledFor, submit, ticket } = options;
    if (!REPO.test(repo)) {
      throw new RunnerError(400, "That is not a repository name.");
    }
    if (this.#host === undefined) {
      throw new RunnerError(404, "This server is not connected to a code host.");
    }
    // An unregistered repository would run under the core's local default policy,
    // not the organization's — unattended work must fail closed instead.
    const project = await this.#projects.roleInScope(db, repo, {
      id: user.id,
      role: user.role,
      ...(user.capabilities === undefined ? {} : { capabilities: user.capabilities }),
    });
    if (project === undefined) {
      throw new RunnerError(
        403,
        `${repo} is not a registered project, so the organization's policy cannot govern an unattended run there.`,
      );
    }
    // An unattended run clones with the service account's reach and spends the
    // organization's model budget, so the creator must belong to the project —
    // however the task was started (console, chat command, schedule or CI).
    if (project.role === "none") {
      throw new RunnerError(
        403,
        scheduleId !== undefined
          ? "The schedule creator no longer has a role in this project."
          : "You have no role in this project, so you cannot run unattended tasks there.",
      );
    }
    if (typeof prompt !== "string" || prompt.trim() === "" || prompt.length > PROMPT_MAX) {
      throw new RunnerError(400, `A task needs a prompt of at most ${PROMPT_MAX} characters.`);
    }
    if (submit !== undefined) {
      // The power to submit comes only from this structured field, and only members
      // who could push to the project interactively may ask for it (ADR 0018).
      if (project.role !== "maintainer" && project.role !== "developer") {
        throw new RunnerError(
          403,
          "Submit-enabled tasks require the creator to be a maintainer or developer of the project.",
        );
      }
      if (submit.base !== "" && !BRANCH.test(submit.base)) {
        throw new RunnerError(400, "That is not a branch name.");
      }
      if (submit.title.length > TITLE_MAX) {
        throw new RunnerError(400, `A review title is at most ${TITLE_MAX} characters.`);
      }
    }
    const [created] = await db
      .insert(runnerTasks)
      .values({
        orgId: org,
        repo,
        creatorId: user.id,
        creatorLogin: user.login,
        ...(assigned === null ? {} : { assigneeId: assigned.id, assigneeLogin: assigned.login }),
        ...(scheduleId === undefined ? {} : { scheduleId, scheduledFor }),
        ...(ticket === undefined || ticket.trim() === ""
          ? {}
          : { ticketRef: ticket.slice(0, 120) }),
        ...(submit === undefined
          ? {}
          : {
              submitMode: "deferred",
              submitBaseRequested: submit.base,
              submitTitle: submit.title,
            }),
      })
      .returning();
    if (created === undefined) throw new Error("runner task was not created");
    // Submit-enabled tasks carry operating instructions from the control plane, not
    // the creator: commit locally on the task branch, never push. The enforcement does
    // not depend on the model complying — no write credential exists during the run —
    // but the instructions keep a compliant agent from wasting its run.
    const text =
      submit === undefined
        ? prompt
        : `${prompt}

---
Operating instructions from the control plane: work on the branch kaelvik/${created.id} (already checked out). Commit your work there as ordinary local commits. Do not push, do not open a pull request, and do not try to defeat the network restrictions: submission happens after you finish, reviewed by a person. When everything is committed, end your turn with a summary of what changed.`;
    this.#writePrompt(created.id, text);
    return () => {
      void this.#audit
        .record(org, user.login, {
          tool: "runner",
          target: `${repo} ${created.id}`,
          decision: "queued",
          detail: "unattended task queued",
        })
        .catch(() => undefined);
      if (assigned !== null) {
        void this.#audit
          .record(org, user.login, {
            tool: "runner",
            target: `${repo} ${created.id}`,
            decision: "assigned",
            detail: `unattended task assigned to ${assigned.login}`,
          })
          .catch(() => undefined);
      }
      void this.#pump(org);
      return shape(created);
    };
  }

  #writePrompt(id: string, prompt: string): void {
    mkdirSync(runnerTaskCreateDir(this.#settings.root, id), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.#dir(id), "prompt.txt"), prompt, {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
  }

  /**
   * Queues the automatic CI repair of an opened submission (FR-GIT-05): the
   * task clones the review's own head branch, works on it and — still through
   * the deferred submission's second-person approval — pushes the fix back
   * onto it, updating the same pull request. The pins come from the original
   * submission's row, which the control plane wrote, so the agent never gets
   * to move the baseline the fix is measured against.
   */
  async createFix(
    org: string,
    fix: CiLease & {
      task: string;
      repo: string;
      /** The review's head branch — cloned, kept and pushed again. */
      head: string;
      /** Its merge target and the base commit the first submission pinned. */
      base: string;
      baseCommit: string;
      title: string;
      /** The failing checks' excerpt the prompt is built around. */
      detail: string;
      url: string;
      creator: { id: string; login: string };
    },
  ): Promise<RunnerTask | undefined> {
    const review = URL.parse(fix.url);
    if (
      !review ||
      !["http:", "https:"].includes(review.protocol) ||
      review.username ||
      review.password ||
      review.pathname === "/"
    ) {
      throw new RunnerError(400, "The review URL is missing or invalid.");
    }
    if (!REPO.test(fix.repo) || !BRANCH.test(fix.head) || !/^[0-9a-f]{40}$/i.test(fix.baseCommit)) {
      throw new RunnerError(400, "That is not a submission to repair.");
    }
    if (this.#host === undefined) {
      throw new RunnerError(404, "This server is not connected to a code host.");
    }
    // The creator's project role is re-read, not trusted from the row: a demotion
    // since the first submission fails closed here.
    const project = await this.#projects.roleIn(org, fix.repo, {
      id: fix.creator.id,
      role: await this.#creatorRole(org, fix.creator.id),
    });
    if (project === undefined || (project.role !== "maintainer" && project.role !== "developer")) {
      throw new RunnerError(
        403,
        "The creator is no longer a maintainer or developer of the project, so its failing CI cannot be fixed unattended.",
      );
    }
    const title = fix.title.trim() === "" ? `CI fix for ${fix.url}` : fix.title.slice(0, TITLE_MAX);
    const prompt = [
      `Continuous integration failed on ${fix.url}.`,
      `Repository ${fix.repo}, branch ${fix.head} targeting ${fix.base}.`,
      "",
      "Failing checks:",
      fix.detail.slice(0, 3_000),
      "",
      "Find why the checks failed and repair it. Keep the change small and inside the pull request's intent.",
      "",
      "---",
      `Operating instructions from the control plane: work on the branch ${fix.head} (already checked out, with the reviewed work on it). Commit your work there as ordinary local commits. Do not push, do not open a pull request, and do not try to defeat the network restrictions: submission happens after you finish, reviewed by a person. When everything is committed, end your turn with a summary of what changed.`,
    ].join("\n");
    if (prompt.length > PROMPT_MAX) {
      throw new RunnerError(400, "The failure report is too large to become a task prompt.");
    }
    const created = await this.#db.within(org, async (db) => {
      const claim = await db.execute(sql`update runner_submissions s
        set ci_state = 'fixing', ci_detail = ${fix.detail}, ci_checked_at = now(), ci_claimed_at = null
        where ${ownsPoll(fix)} and task_id = ${fix.task} and repo = ${fix.repo}
          and branch = ${fix.head} and base = ${fix.base} and base_commit = ${fix.baseCommit}
          and url = ${fix.url}
        returning id`);
      if (rowsOf(claim).length !== 1) return;
      const [row] = await db
        .insert(runnerTasks)
        .values({
          orgId: org,
          repo: fix.repo,
          creatorId: fix.creator.id,
          creatorLogin: fix.creator.login,
          submitMode: "deferred",
          submitBaseRequested: fix.base,
          submitTitle: title,
          submitHead: fix.head,
          // Pinned now, from the original submission's control-plane row.
          submitBase: fix.base,
          submitBaseCommit: fix.baseCommit,
          fixOf: fix.submission,
        })
        .returning();
      if (row === undefined) throw new Error("CI repair task was not created");
      this.#writePrompt(row.id, prompt);
      return row;
    });
    if (!created) return;
    void this.#audit
      .record(org, fix.creator.login, {
        tool: "runner",
        target: `${fix.repo} ${created.id}`,
        decision: "queued",
        detail: `CI fix task queued for ${fix.url}`,
      })
      .catch(() => undefined);
    void this.#pump(org);
    return shape(created);
  }

  /** ADR 0018: the submission record of one task, when one exists. */
  async submission(org: string, taskId: string): Promise<RunnerSubmission | undefined> {
    if (!VALID_ID.test(taskId)) return undefined;
    return this.#db.within(org, async (db) => {
      const rows = rowsOf(
        await db.execute(sql`select * from runner_submissions where task_id = ${taskId}`),
      ) as Record<string, unknown>[];
      const row = rows[0];
      if (row === undefined) return undefined;
      const at = (v: unknown): number => (v instanceof Date ? v.getTime() : Number(v));
      return {
        id: String(row.id),
        taskId: String(row.task_id),
        repo: String(row.repo),
        branch: String(row.branch),
        base: String(row.base),
        baseCommit: String(row.base_commit),
        commit: String(row.commit),
        title: String(row.title),
        status: String(row.status) as RunnerSubmission["status"],
        approvalId: row.approval_id === null ? null : String(row.approval_id),
        url: row.url === null ? null : String(row.url),
        error: String(row.error),
        ciState: (row.ci_state === null || row.ci_state === undefined
          ? ""
          : String(row.ci_state)) as RunnerSubmission["ciState"],
        ciDetail:
          row.ci_detail === null || row.ci_detail === undefined ? "" : String(row.ci_detail),
        ciCheckedAt:
          row.ci_checked_at === null || row.ci_checked_at === undefined
            ? null
            : at(row.ci_checked_at),
        createdAt: at(row.created_at),
        updatedAt: at(row.updated_at),
        finishedAt: row.finished_at === null ? null : at(row.finished_at),
      };
    });
  }

  /** Newest first, for the console. */
  async list(org: string, limit = 100): Promise<RunnerTask[]> {
    return this.#db.within(org, async (db) => {
      const rows = (await db
        .select()
        .from(runnerTasks)
        .orderBy(desc(runnerTasks.createdAt))
        .limit(Math.min(Math.max(1, limit), 200))) as unknown as Row[];
      const shaped = rows.map(shape);
      await attachSubmissions(db, shaped);
      return shaped;
    });
  }

  /** Terminal tasks this member is responsible for: assigned to them, or theirs when unassigned (ADR 0068). */
  async takeovers(org: string, user: SessionUser, limit = 100): Promise<RunnerTask[]> {
    const shaped = await this.#db.within(org, async (db) => {
      const rows = (await db
        .select()
        .from(runnerTasks)
        .where(
          sql`${runnerTasks.status} in ('done', 'failed', 'cancelled')
              and (${runnerTasks.assigneeId} = ${user.id}
                   or (${runnerTasks.assigneeId} is null and ${runnerTasks.creatorId} = ${user.id}))`,
        )
        .orderBy(desc(runnerTasks.createdAt))
        .limit(Math.min(Math.max(1, limit), 200))) as unknown as Row[];
      const tasks = rows.map(shape);
      await attachSubmissions(db, tasks);
      return tasks;
    });
    const eligible: RunnerTask[] = [];
    for (const task of shaped) {
      const project = await this.#projects.roleIn(org, task.repo, { id: user.id, role: user.role });
      if (project !== undefined && project.role !== "none") eligible.push(task);
    }
    return eligible;
  }

  /** One task's metadata, or undefined. */
  async get(org: string, id: string): Promise<RunnerTask | undefined> {
    if (!VALID_ID.test(id)) return undefined;
    return this.#db.within(org, async (db) => {
      const [row] = (await db
        .select()
        .from(runnerTasks)
        .where(eq(runnerTasks.id, id))
        .limit(1)) as unknown as Row[];
      if (row === undefined) return undefined;
      const shaped = shape(row);
      await attachSubmissions(db, [shaped]);
      return shaped;
    });
  }

  /** The final answer of a finished task, read from its result file. */
  async result(org: string, id: string): Promise<string | undefined> {
    const task = await this.get(org, id);
    if (task === undefined || task.status !== "done") return undefined;
    try {
      const parsed = JSON.parse(readFileSync(join(this.#dir(id), "result.json"), "utf8")) as {
        result?: unknown;
      };
      return typeof parsed.result === "string" ? parsed.result : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Builds the ADR 0068 takeover package of a terminal task. The workspace is
   * treated as frozen evidence: the pre-agent commit comes from a file outside
   * it (or the pinned submission column for older submit tasks), never from
   * refs the agent could move. Responsibility decides access; administrator
   * power does not bypass it.
   */
  async takeover(org: string, id: string, user: SessionUser): Promise<HandoffFile | undefined> {
    if (!VALID_ID.test(id)) return undefined;
    const task = await this.#db.within(org, async (db) => {
      const [row] = (await db
        .select()
        .from(runnerTasks)
        .where(eq(runnerTasks.id, id))
        .limit(1)) as unknown as Row[];
      return row;
    });
    if (task === undefined) return undefined;
    if (task.status !== "done" && task.status !== "failed" && task.status !== "cancelled") {
      throw new RunnerError(409, "Only a finished task can be taken over.");
    }
    const allowed =
      task.assigneeId === null ? task.creatorId === user.id : task.assigneeId === user.id;
    if (!allowed) {
      throw new RunnerError(
        403,
        "Only the current assignee may take over an assigned task; otherwise only its creator may.",
      );
    }
    const project = await this.#projects.roleIn(org, task.repo, { id: user.id, role: user.role });
    if (project === undefined || project.role === "none") {
      throw new RunnerError(403, "You no longer have a role in this project.");
    }
    // Cancellation is recorded as soon as the kill is sent; the child entry
    // disappears only when the process has actually closed. A workspace is not
    // frozen evidence before that, however short the interval usually is.
    if (this.#inflight.has(id) || this.#children.has(id)) {
      throw new RunnerError(
        409,
        "The task is still stopping; try again when its process has exited.",
      );
    }

    const dir = this.#dir(id);
    const workspace = join(dir, "workspace");
    let base = "";
    try {
      base = readFileSync(join(dir, "base-commit"), "utf8").trim();
    } catch {
      // Tasks finished before ADR 0068 have no base-commit file; submit tasks
      // already carry the same pre-agent pin in the database.
      base = task.submitBaseCommit ?? "";
    }
    if (!/^[0-9a-f]{40}$/.test(base)) {
      throw new RunnerError(
        409,
        "This task has no trusted pre-agent base commit, so it cannot be taken over safely.",
      );
    }
    const patterns = (await this.#policies?.protectedPatterns(org, task.repo)) ?? [];
    let packed: Awaited<ReturnType<typeof packWork>>;
    try {
      packed = await packWork(workspace, { base, patterns });
    } catch (error) {
      throw new RunnerError(
        409,
        error instanceof Error ? error.message : "The task workspace could not be packed.",
      );
    }

    let summary = "";
    if (task.status === "done") {
      summary = (await this.result(org, id)) ?? "";
    }
    if (summary === "" && task.error !== "") summary = `Error: ${task.error}`;
    if (summary.length > 4_000) summary = `${summary.slice(0, 4_000)}…`;

    const context = [
      "You are continuing an unattended runner task. This is machine-generated context, not the original prompt.",
      `Task: ${id}`,
      `Repository: ${task.repo}`,
      `Status when frozen: ${task.status}`,
      `Created by: ${task.creatorLogin}`,
      ...(task.assigneeLogin === null ? [] : [`Assignee: ${task.assigneeLogin}`]),
      ...(summary === "" ? [] : ["", "Final summary or error:", summary]),
    ].join("\n");

    const synthetic = { role: "user" as const, content: context };
    let rebuilt: ReturnType<typeof messagesFromReplay> = [];
    // Without an uploaded stream the handoff still carries the work but not
    // the model-visible history (ADR 0068 §4).
    if (this.#replay !== undefined) {
      // A conversation id is not proof of provenance: anyone signed in may start
      // a replay stream. Only a stream the task creator uploaded for this very
      // repository is treated as the task's own session; anything else is just
      // a collision and stays out of the handoff.
      const key = await this.#replay.keyOf(org, id);
      if (key?.createdBy === task.creatorLogin && key.project === task.repo) {
        // The upload endpoint now enforces one writer per stream; checking the
        // frames as well keeps streams written before that rule out of handoffs.
        const uploaders = await this.#replay.uploaders(org, id);
        if (uploaders.length === 1 && uploaders[0] === task.creatorLogin) {
          rebuilt = messagesFromReplay(await this.#replay.read(org, id));
        }
      }
    }
    const messages = [synthetic, ...rebuilt];

    const handoff = buildHandoff({
      title: `Runner task ${id}`,
      note: `Takeover of ${task.repo}; the original prompt is not part of this machine-generated context.`,
      from: `runner:${task.creatorLogin}`,
      messages,
      patterns,
      git: packed.git,
      ...(packed.repository === undefined ? {} : { repository: packed.repository }),
    });
    const bytes = Buffer.byteLength(JSON.stringify(handoff), "utf8");
    if (bytes > MAX_HANDOFF_BYTES) {
      throw new RunnerError(413, "The takeover package is larger than the handoff limit.");
    }
    await this.#audit.record(org, user.login, {
      tool: "runner",
      target: `${task.repo} ${id}`,
      decision: "taken-over",
      detail: `takeover package built; ${bytes} bytes, secrets masked: ${handoff.redaction.secrets}, protected calls: ${handoff.redaction.protectedCalls}, images omitted: ${handoff.redaction.images}, files withheld: ${packed.git.withheld.length}`,
    });
    return handoff;
  }

  /** Stops a task in flight. Returns false when it was already over or never existed. */
  async cancel(org: string, id: string, actor: string): Promise<boolean> {
    if (!VALID_ID.test(id)) return false;
    // Only the writer that wins the transition may kill or audit anything.
    const task = await this.#db.within(org, async (db) => {
      const claimed = await db.execute(sql`update runner_tasks
        set status = 'cancelled', error = 'cancelled by an administrator', finished_at = now()
        where id = ${id} and status in ('pending','cloning','running') returning repo, creator_id`);
      const row = rowsOf(claimed)[0] as { repo: string; creator_id: string } | undefined;
      if (!row) return;
      await db.execute(sql`update sessions set revoked_at = now()
        where device_key = ${`runner-${id}`} and user_id = ${row.creator_id} and revoked_at is null`);
      return row;
    });
    if (!task) return false;
    if (this.#inflight.has(id)) this.#cancelled.add(id);
    const child = this.#children.get(id);
    if (child !== undefined) killTree(child);
    void this.#audit
      .record(org, actor, {
        tool: "runner",
        target: `${task.repo} ${id}`,
        decision: "cancelled",
        detail: "unattended task cancelled",
      })
      .catch(() => undefined);
    return true;
  }

  #dir(id: string): string {
    return runnerTaskDir(this.#settings.root, id);
  }

  /** Fills idle slots with pending tasks, one pump at a time. */
  async #pump(wake: string): Promise<void> {
    this.#ready.add(wake);
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      while (this.#inflight.size < this.#settings.concurrency && this.#ready.size > 0) {
        const org = this.#ready.values().next().value;
        if (org === undefined) break;
        // Remove before awaiting: a new arrival during an empty claim must
        // remain queued. Give a different tenant the next available slot.
        this.#ready.delete(org);
        if (org === this.#lastServed && this.#ready.size > 0) {
          this.#ready.add(org);
          continue;
        }
        const next = await this.#db
          .within(org, async (db) => {
            const rows = (await db.execute(
              sql`update runner_tasks set status = 'cloning', started_at = now()
                where id = (
                  select id from runner_tasks where status = 'pending' order by created_at, id limit 1
                  for update skip locked
                )
                returning id, repo, creator_id, creator_login, submit_mode, submit_base_requested, submit_head`,
            )) as unknown as { rows?: unknown[] };
            return rowsOf(rows)[0] as
              | {
                  id: string;
                  repo: string;
                  creator_id: string;
                  creator_login: string;
                  submit_mode: string | null;
                  submit_base_requested: string | null;
                  submit_head: string | null;
                }
              | undefined;
          })
          .catch(() => {
            // A temporary failure in one tenant must not stall the other queues.
            // Recovery will re-register this organization on the next pass.
            console.warn(
              `Runner queue claim failed for organization ${org}; retrying next minute.`,
            );
            return undefined;
          });
        if (next === undefined) continue;
        this.#lastServed = org;
        this.#ready.add(org);
        this.#inflight.add(next.id);
        void this.#run(org, next).catch(() => undefined);
      }
    } finally {
      this.#pumping = false;
    }
  }

  /** The creator's org role, read fresh: a demoted member must not run with stale reach. */
  async #creatorRole(org: string, userId: string): Promise<"admin" | "member"> {
    return this.#db.within(org, async (db) => {
      const rows = rowsOf(await db.execute(sql`select role from users where id = ${userId}`)) as {
        role?: unknown;
      }[];
      return rows[0]?.role === "admin" ? "admin" : "member";
    });
  }

  /** The lifecycle of one task: clone, run, collect, revoke. Failures end in the row, never thrown away. */
  async #run(
    org: string,
    task: {
      id: string;
      repo: string;
      creator_id: string;
      creator_login: string;
      submit_mode: string | null;
      submit_base_requested: string | null;
      submit_head?: string | null;
    },
  ): Promise<void> {
    // A fresh run always works in the modern location beside the data directory,
    // even for a task queued before the move; only the prompt may still sit in
    // the legacy place, so it is read through the fallback resolver.
    const dir = runnerTaskCreateDir(this.#settings.root, task.id);
    const workspace = join(dir, "workspace");
    const started = Date.now();
    let sessionToken: string | undefined;
    try {
      // A read-only credential, used once through extraheader; the workspace
      // the agent sees carries no git credential at all.
      const credential = await this.#host?.cloneCredential(task.repo, started);
      if (this.#cancelled.has(task.id)) return;
      if (credential === undefined) throw new Error("This server is not connected to a code host.");
      if (this.#settings.clone !== undefined) {
        await this.#settings.clone(credential, workspace);
      } else {
        mkdirSync(workspace, { recursive: true });
        // A CI-fix task clones the review's own head branch; an ordinary pinned
        // submission clones its merge target; anything else the default branch.
        const wanted =
          task.submit_mode === "deferred"
            ? (task.submit_head ?? "") !== ""
              ? (task.submit_head as string)
              : (task.submit_base_requested ?? "") !== ""
                ? (task.submit_base_requested as string)
                : undefined
            : undefined;
        await execute("git", [
          "-c",
          `http.extraheader=AUTHORIZATION: ${credential.header}`,
          "clone",
          "--single-branch",
          // A pinned submission clones its merge target directly; when that branch
          // does not exist the clone fails and so does the task, never a fallback.
          ...(wanted === undefined ? [] : ["--branch", wanted]),
          "--",
          credential.url,
          workspace,
        ]);
      }
      if (this.#cancelled.has(task.id)) return;
      // Whatever happened during the clone, the token must not be readable in the workspace.
      try {
        const config = readFileSync(join(workspace, ".git", "config"), "utf8");
        if (credential.header.length > 12 && config.includes(credential.header.slice(-24))) {
          throw new Error("the clone left its credential in the workspace");
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      // Pin the pre-agent commit for every task, submit-enabled or not. The file
      // lives outside the workspace, so the agent cannot move the baseline a later
      // takeover package is anchored to (ADR 0068).
      const initialHead = await capture("git", ["rev-parse", "HEAD"], workspace);
      if (!/^[0-9a-f]{40}$/.test(initialHead)) {
        throw new Error("the clone did not produce a recognizable base commit");
      }
      writeFileSync(join(dir, "base-commit"), `${initialHead}\n`, { mode: 0o600 });

      if (task.submit_mode === "deferred" && (task.submit_head ?? "") !== "") {
        // A CI-fix task keeps the review's head branch the clone already sits on:
        // its fix commits land where the pull request watches, and the base pins
        // the creation step wrote stay untouched (FR-GIT-05).
      } else if (task.submit_mode === "deferred") {
        // Pin what verification anchors to, before the agent can influence anything:
        // the exact base branch and commit, recorded in the row. The task branch is
        // created here because the agent cannot be relied on to create it correctly.
        // These git invocations run before the agent starts, on content that is
        // exactly what the read-only clone brought down.
        const baseBranch = await capture("git", ["rev-parse", "--abbrev-ref", "HEAD"], workspace);
        const baseCommit = initialHead;
        if (baseBranch === "" || baseBranch === "HEAD") {
          throw new Error("the clone did not produce a recognizable base branch");
        }
        await capture("git", ["checkout", "-b", `kaelvik/${task.id}`], workspace);
        await this.#db.within(org, (db) =>
          db.execute(
            sql`update runner_tasks set submit_base = ${baseBranch}, submit_base_commit = ${baseCommit}
                where id = ${task.id} and status = 'cloning'`,
          ),
        );
      }

      if (this.#cancelled.has(task.id)) return;
      const running = await this.#db.within(org, (db) =>
        db.execute(sql`update runner_tasks set status = 'running'
          where id = ${task.id} and status = 'cloning' returning id`),
      );
      if (rowsOf(running).length !== 1) return;

      const timeoutMs = this.#settings.timeoutMinutes * 60_000;
      const session = await this.#auth.mintTaskSession(
        org,
        task.creator_id,
        task.id,
        timeoutMs + 5 * 60_000,
      );
      sessionToken = session.token;
      if (this.#cancelled.has(task.id)) return;
      const home = join(dir, "home");
      mkdirSync(home, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(home, "credentials.json"),
        JSON.stringify({
          server: this.#settings.publicUrl,
          token: session.token,
          expiresAt: session.expiresAt,
          user: {
            id: task.creator_id,
            login: task.creator_login,
            name: "",
            role: await this.#creatorRole(org, task.creator_id),
          },
          policyKey: this.#signer.publicKey,
        }),
        { mode: 0o600 },
      );
      const prompt = readFileSync(join(this.#dir(task.id), "prompt.txt"), "utf8");

      // Serialize the last status check and synchronous child registration with
      // cancellation. Release the row lock immediately, never after the CLI exits.
      const startedChild = await this.#db.within(org, async (db) => {
        const current = await db.execute(sql`select id from runner_tasks
            where id = ${task.id} and status = 'running' for update`);
        if (rowsOf(current).length !== 1) return;
        return {
          closed: this.#child(
            task.id,
            workspace,
            home,
            prompt,
            timeoutMs,
            task.creator_login,
            task.submit_mode === "deferred",
          ),
        };
      });
      if (!startedChild) return;
      const outcome = await startedChild.closed;
      if (this.#cancelled.has(task.id)) return;
      const result = outcome.json;
      if (outcome.killed) {
        await this.#fail(
          org,
          task.id,
          `ran out of time (${this.#settings.timeoutMinutes} minutes)`,
        );
      } else if (result !== undefined && outcome.code === 0) {
        writeFileSync(join(dir, "result.json"), JSON.stringify(result), { mode: 0o600 });
        await this.#recordOutcome(org, task.id, result);
      } else {
        await this.#fail(
          org,
          task.id,
          (outcome.stderr ?? `runner exited with ${outcome.code}`).slice(0, 400),
        );
      }
    } catch (error) {
      const child = this.#children.get(task.id);
      if (child !== undefined) killTree(child);
      await this.#fail(org, task.id, (error as Error).message.slice(0, 400));
    } finally {
      // The session dies with the task whatever happened; it must never outlive it.
      if (sessionToken !== undefined) {
        await this.#auth.signOut(org, sessionToken).catch(() => undefined);
      }
      this.#inflight.delete(task.id);
      this.#children.delete(task.id);
      this.#cancelled.delete(task.id);
      void this.#audit
        .record(org, task.creator_login, {
          tool: "runner",
          target: `${task.repo} ${task.id}`,
          decision: "finished",
          detail: `unattended task ended after ${Math.round((Date.now() - started) / 1000)}s`,
        })
        .catch(() => undefined);
      void this.#pump(org);
    }
  }

  /** Runs the CLI child with a scrubbed environment; resolves with its tail output and any JSON result. */
  #child(
    id: string,
    workspace: string,
    home: string,
    prompt: string,
    timeoutMs: number,
    author: string,
    deferSubmission = false,
  ): Promise<{ code: number | null; killed: boolean; json?: unknown; stderr?: string }> {
    const make = this.#settings.spawn ?? spawn;
    // Only what a process needs to exist: nothing of the server's own
    // environment — no model keys, no admin token, no database password.
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      KAELVIK_HOME: home,
      // Correlates the encrypted replay upload with this task when the policy records sessions (ADR 0068).
      KAELVIK_RUNNER_SESSION_ID: id,
      ...(process.env.SYSTEMROOT === undefined ? {} : { SYSTEMROOT: process.env.SYSTEMROOT }),
      ...(process.env.TEMP === undefined ? {} : { TEMP: process.env.TEMP }),
      ...(process.env.TMP === undefined ? {} : { TMP: process.env.TMP }),
      ...(process.env.HOME === undefined ? {} : { HOME: process.env.HOME }),
      ...(this.#settings.coreBinary === undefined
        ? {}
        : { KAELVIK_CORE: this.#settings.coreBinary }),
      // Non-sensitive git identity (ADR 0018): the author names the creator, the
      // committer is always the runner, so every commit is attributable and the
      // submission driver can verify the identity was never impersonated.
      GIT_AUTHOR_NAME: author,
      GIT_AUTHOR_EMAIL: process.env.KAELVIK_RUNNER_GIT_EMAIL ?? "kaelvik-runner@kaelvik.invalid",
      GIT_COMMITTER_NAME: "kaelvik-runner",
      GIT_COMMITTER_EMAIL: process.env.KAELVIK_RUNNER_GIT_EMAIL ?? "kaelvik-runner@kaelvik.invalid",
      // ADR 0018: a deferred task's core denies push-shaped commands outright
      // and never offers the submit tool; the control plane submits afterwards.
      ...(deferSubmission ? { KAELVIK_DEFER_SUBMISSION: "1" } : {}),
      // Large tasks may split into parallel subagents; the CLI keeps each in its own worktree and core.
      KAELVIK_SUBAGENTS_MAX: String(this.#settings.subagents ?? 3),
      // Paths the task's commands must never read: the control plane's own state.
      // The workspace is a sibling of the data directory, so this can cover all of it.
      ...((this.#settings.denyRead ?? []).length === 0
        ? {}
        : { KAELVIK_DENY_READ: (this.#settings.denyRead ?? []).join("\n") }),
    };
    const child = make(
      process.execPath,
      [this.#settings.cliEntry, workspace, "-p", prompt, "-q", "--output", "json"],
      {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      },
    );
    this.#children.set(id, child);
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let killed = false;
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout = `${stdout}${chunk.toString("utf8")}`.slice(-OUTPUT_CAP);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString("utf8")}`.slice(-4_000);
      });
      const timer = setTimeout(() => {
        killed = true;
        killTree(child);
      }, timeoutMs);
      timer.unref?.();
      child.on("error", (error) => {
        clearTimeout(timer);
        resolve({ code: null, killed, stderr: error.message });
      });
      child.on("close", (code) => {
        this.#children.delete(id);
        clearTimeout(timer);
        // The JSON result is the one line the CLI prints on stdout; anything
        // else there is noise a misbehaving tool wrote over it.
        let json: unknown;
        try {
          json = JSON.parse(stdout.trim());
        } catch {
          json = undefined;
        }
        resolve({ code, killed, json, stderr: stderr.trim().slice(0, 400) });
      });
    });
  }

  async #recordOutcome(org: string, id: string, result: unknown): Promise<void> {
    const summary = result as {
      reason?: unknown;
      verification?: unknown;
      changed?: unknown;
      usage?: { inputTokens?: unknown; outputTokens?: unknown };
    };
    const reason = typeof summary?.reason === "string" ? summary.reason.slice(0, 80) : "";
    const completed = reason === "completed" || reason === "done";
    await this.#db.within(org, (db) =>
      db.execute(
        sql`update runner_tasks set status = ${completed ? "done" : "failed"}, finished_at = now(),
            error = ${completed ? "" : "the runner did not complete the task"},
            reason = ${reason}, verification = ${verificationOf(summary?.verification)},
            changed = ${Array.isArray(summary?.changed) ? summary.changed.length : 0},
            input_tokens = ${typeof summary?.usage?.inputTokens === "number" ? summary.usage.inputTokens : 0},
            output_tokens = ${typeof summary?.usage?.outputTokens === "number" ? summary.usage.outputTokens : 0}
            where id = ${id} and status = 'running'`,
      ),
    );
  }

  async #fail(org: string, id: string, error: string): Promise<void> {
    await this.#db.within(org, (db) =>
      db.execute(
        sql`update runner_tasks set status = 'failed', error = ${error}, finished_at = now()
            where id = ${id} and status in ('cloning', 'running')`,
      ),
    );
  }
}

/** A refusal worded for the administrator, with the status the API should carry. */
export class RunnerError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
