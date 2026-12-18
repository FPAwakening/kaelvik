import { nextAfter, parse, type SessionUser } from "@kaelvik/protocol";
import { and, asc, desc, eq, lte, sql } from "drizzle-orm";
import type { AuditService } from "./audit.service.js";
import { roleCapabilities } from "./capabilities.js";
import type { Database } from "./database.js";
import { BRANCH, RunnerError, type RunnerService, TITLE_MAX } from "./runner.service.js";
import { runnerSchedules, runnerTasks, users } from "./schema.js";

/** One recurring trigger, for the console. */
export interface RunnerSchedule {
  id: string;
  repo: string;
  prompt: string;
  cron: string;
  creatorLogin: string;
  enabled: boolean;
  nextRunAt: number | null;
  createdAt: number;
}

interface Row {
  id: string;
  repo: string;
  prompt: string;
  cron: string;
  creatorLogin: string;
  enabled: boolean;
  nextRunAt: Date | null;
  createdAt: Date;
}

const shape = (row: Row): RunnerSchedule => ({
  id: row.id,
  repo: row.repo,
  prompt: row.prompt,
  cron: row.cron,
  creatorLogin: row.creatorLogin,
  enabled: row.enabled,
  nextRunAt: row.nextRunAt?.getTime() ?? null,
  createdAt: row.createdAt.getTime(),
});

const VALID_ID = /^[0-9a-f-]{36}$/;
const REPO = /^[a-z0-9][a-z0-9._-]{0,49}\/[a-z0-9][a-z0-9._-]{0,99}$/;
const PROMPT_MAX = 8_000;

/**
 * Recurring triggers (ADR 0013): a schedule is only ever "when the time
 * comes, create an ordinary runner task". The next fire time is computed when
 * the schedule is stored and right after each firing, never derived from
 * history, so stopped time is simply skipped — never caught up.
 */
export class SchedulerService {
  readonly #db: Database;
  readonly #runner: RunnerService;
  readonly #audit: AuditService;
  /** Test seam: replaces the clock. */
  readonly #now: () => number;
  readonly #startedAt: number;

  constructor(database: Database, runner: RunnerService, audit: AuditService, now?: () => number) {
    this.#db = database;
    this.#runner = runner;
    this.#audit = audit;
    this.#now = now ?? Date.now;
    this.#startedAt = this.#now();
  }

  /** Adds a schedule, refusing expressions that can never fire. */
  async create(
    org: string,
    user: SessionUser,
    repo: string,
    prompt: string,
    cron: string,
    submit?: { base: string; title: string },
  ): Promise<RunnerSchedule> {
    if (!REPO.test(repo)) throw new RunnerError(400, "That is not a repository name.");
    if (typeof prompt !== "string" || prompt.trim() === "" || prompt.length > PROMPT_MAX) {
      throw new RunnerError(400, `A schedule needs a prompt of at most ${PROMPT_MAX} characters.`);
    }
    if (submit !== undefined) {
      // Same structured shape as one-shot tasks (ADR 0018); the runner re-checks
      // the creator's project role fresh every time the schedule fires.
      if (submit.base !== "" && !BRANCH.test(submit.base)) {
        throw new RunnerError(400, "That is not a branch name.");
      }
      if (submit.title.length > TITLE_MAX) {
        throw new RunnerError(400, `A review title is at most ${TITLE_MAX} characters.`);
      }
    }
    const schedule = parse(cron);
    if (schedule === undefined) {
      throw new RunnerError(400, "That is not a valid five-field cron expression.");
    }
    const next = nextAfter(schedule, new Date(this.#now()));
    if (next === undefined) {
      throw new RunnerError(
        400,
        "That expression never fires: it names a day that does not exist.",
      );
    }
    const created = await this.#db.within(org, async (db) => {
      const [row] = await db
        .insert(runnerSchedules)
        .values({
          orgId: org,
          repo,
          prompt,
          cron: cron.trim().replace(/\s+/g, " "),
          creatorId: user.id,
          creatorLogin: user.login,
          nextRunAt: next,
          ...(submit === undefined
            ? {}
            : { submitBaseRequested: submit.base, submitTitle: submit.title }),
        })
        .returning();
      return row as unknown as Row;
    });
    void this.#audit
      .record(org, user.login, {
        tool: "runner",
        target: `${repo} schedule ${created.id}`,
        decision: "queued",
        detail: `recurring task scheduled: ${cron}`,
      })
      .catch(() => undefined);
    return shape(created);
  }

  /** Newest first, for the console. */
  async list(org: string): Promise<RunnerSchedule[]> {
    return this.#db.within(org, async (db) => {
      const rows = (await db
        .select()
        .from(runnerSchedules)
        .orderBy(desc(runnerSchedules.createdAt))
        .limit(200)) as unknown as Row[];
      return rows.map(shape);
    });
  }

  /**
   * Pauses or resumes a schedule. Resuming computes the next fire time from
   * now — never from when it was paused, which would fire at once for a
   * stale moment.
   */
  async setEnabled(org: string, id: string, enabled: boolean, actor: string): Promise<boolean> {
    if (!VALID_ID.test(id)) return false;
    const changed = await this.#db.within(org, async (db) => {
      const [row] = (await db
        .select()
        .from(runnerSchedules)
        .where(eq(runnerSchedules.id, id))
        .limit(1)
        .for("update")) as unknown as Row[];
      if (row === undefined) return false;
      let nextRunAt = row.nextRunAt;
      if (enabled) {
        const schedule = parse(row.cron);
        const next =
          schedule === undefined ? undefined : nextAfter(schedule, new Date(this.#now()));
        nextRunAt = next ?? null;
      }
      await db.execute(
        sql`update runner_schedules set enabled = ${enabled}, next_run_at = ${nextRunAt} where id = ${id}`,
      );
      return true;
    });
    if (changed) {
      void this.#audit
        .record(org, actor, {
          tool: "runner",
          target: `schedule ${id}`,
          decision: enabled ? "approved" : "refused",
          detail: enabled ? "recurring task resumed" : "recurring task paused",
        })
        .catch(() => undefined);
    }
    return changed;
  }

  /** Removes a schedule. Tasks it already spawned are unaffected. */
  async remove(org: string, id: string, actor: string): Promise<boolean> {
    if (!VALID_ID.test(id)) return false;
    const changed = await this.#db.within(org, async (db) => {
      const result = await db.execute(
        sql`delete from runner_schedules where id = ${id} returning id`,
      );
      const rows = Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? []);
      return rows.length === 1;
    });
    if (changed) {
      void this.#audit
        .record(org, actor, {
          tool: "runner",
          target: `schedule ${id}`,
          decision: "refused",
          detail: "recurring task removed",
        })
        .catch(() => undefined);
    }
    return changed;
  }

  /**
   * One pass over the due schedules. A schedule whose previous task is still
   * in flight is skipped for this round — tasks of one schedule never pile up.
   */
  async tick(org: string): Promise<void> {
    const now = new Date(this.#now());
    const due = await this.#db.within(org, (db) =>
      db
        .select({
          id: runnerSchedules.id,
          repo: runnerSchedules.repo,
          login: runnerSchedules.creatorLogin,
        })
        .from(runnerSchedules)
        .where(and(eq(runnerSchedules.enabled, true), lte(runnerSchedules.nextRunAt, now)))
        .orderBy(asc(runnerSchedules.nextRunAt))
        .limit(20),
    );
    for (const { id, repo, login } of due) {
      let detail: string;
      try {
        const outcome = await this.#db.within(org, async (db) => {
          const [row] = await db
            .select()
            .from(runnerSchedules)
            .where(
              and(
                eq(runnerSchedules.id, id),
                eq(runnerSchedules.enabled, true),
                lte(runnerSchedules.nextRunAt, now),
              ),
            )
            .for("update", { skipLocked: true });
          if (!row?.nextRunAt) return;
          const cron = parse(row.cron);
          const next = cron === undefined ? null : (nextAfter(cron, now) ?? null);
          const [busy] = await db
            .select({ id: runnerTasks.id })
            .from(runnerTasks)
            .where(
              and(eq(runnerTasks.scheduleId, id), sql`status in ('pending','cloning','running')`),
            )
            .limit(1);
          const [creator] = await db
            .select({ role: users.role, status: users.status })
            .from(users)
            .where(eq(users.id, row.creatorId));
          let result: string | (() => unknown);
          if (
            row.createdAt.getTime() < this.#startedAt &&
            row.nextRunAt.getTime() < this.#startedAt
          ) {
            result = "the occurrence passed while the scheduler was offline; this tick skipped";
          } else if (busy) {
            result = "previous run still in flight; this tick skipped";
          } else if (creator?.status !== "active") {
            result = "creator is no longer an active member; this tick skipped";
          } else {
            const role = creator.role === "admin" ? "admin" : "member";
            try {
              result = await this.#runner.stage(
                db,
                org,
                {
                  id: row.creatorId,
                  login,
                  name: login,
                  role,
                  capabilities: [...roleCapabilities(role)],
                },
                row.repo,
                row.prompt,
                {
                  scheduleId: id,
                  scheduledFor: row.nextRunAt,
                  submit:
                    row.submitBaseRequested === null && row.submitTitle === null
                      ? undefined
                      : { base: row.submitBaseRequested ?? "", title: row.submitTitle ?? "" },
                },
              );
            } catch (error) {
              if (!(error instanceof RunnerError)) throw error;
              result = error.message;
            }
          }
          // A refused occurrence is spent. Infrastructure failures roll back both rows.
          await db.execute(sql`update runner_schedules set next_run_at = ${next} where id = ${id}`);
          return result;
        });
        if (outcome === undefined) continue;
        if (typeof outcome === "function") {
          outcome();
          continue;
        }
        detail = outcome;
      } catch {
        detail = "scheduled run could not be persisted; this occurrence remains due";
      }
      await this.#audit
        .record(org, login, {
          tool: "runner",
          target: `${repo} schedule ${id}`,
          decision: "refused",
          detail,
        })
        .catch(() => undefined);
    }
  }
}
