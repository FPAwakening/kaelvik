/**
 * The CI watcher (FR-GIT-05): opened submissions have their pull request's
 * checks polled through the code host. A failing verdict queues one bounded
 * repair task per branch — the fix goes through the same second-person
 * approval and pushes onto the review's own branch, updating the same pull
 * request. States on the row make a restart and concurrent ticks idempotent:
 * `failing` may become `fixing` or `given_up`, never a second fix task.
 */
import { sql } from "drizzle-orm";
import type { AuditService } from "./audit.service.js";
import { CI_LEASE, type CiLease, ownsPoll } from "./ci-lease.js";
import type { Database } from "./database.js";
import type { CodeHost } from "./github-app.js";
import type { RunnerService } from "./runner.service.js";

export interface CiSettings {
  /** Repairs a branch gets before the verdict is reported as given-up; 0 watches only. */
  fixAttempts: number;
  /** Minimum interval between polls of one submission, milliseconds. */
  pollMs?: number;
  /** Test seam: replaces the clock. */
  now?: () => number;
}

const rowsOf = (result: unknown): Record<string, unknown>[] =>
  (Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])) as Record<
    string,
    unknown
  >[];

export class CiService {
  readonly #db: Database;
  readonly #host: CodeHost | undefined;
  readonly #runner: RunnerService;
  readonly #audit: AuditService;
  readonly #settings: CiSettings;

  constructor(
    db: Database,
    host: CodeHost | undefined,
    runner: RunnerService,
    audit: AuditService,
    settings: CiSettings,
  ) {
    this.#db = db;
    this.#host = host;
    this.#runner = runner;
    this.#audit = audit;
    this.#settings = settings;
  }

  #notifier: ((org: string, creatorId: string, text: string) => Promise<void>) | undefined;

  bindNotifier(notifier: (org: string, creatorId: string, text: string) => Promise<void>): void {
    this.#notifier = notifier;
  }

  #announce(org: string, creatorId: string, text: string): void {
    if (creatorId !== "") void this.#notifier?.(org, creatorId, text).catch(() => undefined);
  }

  #now(): number {
    return this.#settings.now?.() ?? Date.now();
  }

  /** One poll round; safe to call at any rate from the recovery loop. */
  async tick(org: string): Promise<void> {
    if (this.#host === undefined) return;
    const cooldown = this.#settings.pollMs ?? 4 * 60_000;
    const rows = await this.#db.within(org, async (db) => {
      await db.execute(sql`update runner_submissions s
        set ci_state = 'superseded', ci_claimed_at = null, ci_detail = 'a newer submission on the same branch carries the verdict'
        where s.status = 'opened' and s.ci_state <> 'superseded' and exists (
          select 1 from runner_submissions newer where newer.repo = s.repo and newer.branch = s.branch
          and newer.status = 'opened' and (newer.created_at, newer.id) > (s.created_at, s.id)
        )`);
      await db.execute(sql`update runner_submissions s
        set ci_state = 'given_up', ci_detail = 'the CI repair did not reach the review branch'
        where s.ci_state = 'fixing' and exists (
          select 1 from runner_tasks t left join runner_submissions repair on repair.task_id = t.id
          where t.fix_of = s.id and (t.status in ('failed', 'cancelled')
                     or repair.status in ('failed', 'expired', 'denied'))
        )`);
      // Claim before contacting the code host. Oldest poll first so a busy
      // branch cannot indefinitely displace earlier, unchecked submissions.
      const result = await db.execute(
        sql`with due as (
            select s.id, s.task_id, s.repo, s.branch, s.base, s.base_commit, s.commit, s.title, s.url,
                   s.ci_state, s.created_at,
                   t.creator_id, t.creator_login,
                   (select count(*) from runner_submissions s2 join runner_tasks t2 on t2.id = s2.task_id
                      where s2.repo = s.repo and s2.branch = s.branch and t2.fix_of is not null) as fixes
            from runner_submissions s join runner_tasks t on t.id = s.task_id
            where s.status = 'opened' and s.url is not null and btrim(s.url) <> ''
              and s.ci_state in ('', 'pending', 'passing', 'failing', 'unknown')
              and (s.ci_claimed_at is null or s.ci_claimed_at <= now() - ${CI_LEASE})
              and (s.ci_checked_at is null or s.ci_checked_at < now() - (${cooldown} || ' milliseconds')::interval)
            order by s.ci_checked_at nulls first, s.created_at, s.id
            limit 10 for update of s skip locked
          )
          update runner_submissions s set ci_claimed_at = now(), ci_poll_version = s.ci_poll_version + 1
          from due where s.id = due.id returning due.*, s.ci_poll_version`,
      );
      return rowsOf(result);
    });
    for (const row of rows) await this.#poll(org, row);
  }

  async #poll(org: string, row: Record<string, unknown>): Promise<void> {
    const host = this.#host as CodeHost;
    const lease: CiLease = {
      submission: String(row.id),
      commit: String(row.commit),
      version: Number(row.ci_poll_version),
    };
    const repo = String(row.repo);
    const creator = { id: String(row.creator_id), login: String(row.creator_login) };
    let state: string;
    let detail: string;
    try {
      const verdict = await host.ciStatus(repo, lease.commit, this.#now());
      state = verdict.state;
      detail = verdict.summary.slice(0, 400);
    } catch (error) {
      state = "unknown";
      detail = (error as Error).message.slice(0, 200);
    }
    if (state !== "failing") {
      const moved = await this.#mark(org, lease, { state, detail });
      if (moved && state === "passing" && String(row.ci_state) !== "passing") {
        this.#announce(org, creator.id, `你在 ${repo} 的提交通过了持续集成检查。`);
      }
      return;
    }
    const fixes = Number(row.fixes ?? 0);
    if (fixes >= this.#settings.fixAttempts) {
      if (!(await this.#mark(org, lease, { state: "given_up", detail }))) return;
      this.#announce(
        org,
        creator.id,
        `你在 ${repo} 的提交持续集成未通过，已达到自动修复上限，请人工处理：${detail.slice(0, 120)}`,
      );
      await this.#audit
        .record(org, `runner:${creator.login}`, {
          tool: "ci",
          target: `${repo} ${String(row.branch)}`,
          decision: "given_up",
          detail: `automatic repairs exhausted (${fixes}); last failure: ${detail}`.slice(0, 300),
        })
        .catch(() => undefined);
      return;
    }
    try {
      const queued = await this.#runner.createFix(org, {
        ...lease,
        task: String(row.task_id),
        repo,
        head: String(row.branch),
        base: String(row.base),
        baseCommit: String(row.base_commit),
        title: `fix: ${String(row.title)}`,
        detail,
        url: String(row.url),
        creator,
      });
      if (!queued) return;
      this.#announce(org, creator.id, `你在 ${repo} 的提交持续集成未通过，已自动创建修复任务。`);
    } catch (error) {
      // Queuing failed (demotion, removed host…): report instead of retrying forever.
      await this.#mark(org, lease, {
        state: "given_up",
        detail: `could not queue the repair: ${(error as Error).message.slice(0, 160)}`,
      });
    }
  }

  /** Only the worker that committed a current verdict may publish its side effects. */
  async #mark(
    org: string,
    lease: CiLease,
    to: { state: string; detail: string },
  ): Promise<boolean> {
    return this.#db.within(org, async (db) => {
      const result = await db.execute(
        sql`update runner_submissions s
            set ci_state = ${to.state}, ci_detail = ${to.detail}, ci_checked_at = now(), ci_claimed_at = null
            where ${ownsPoll(lease)}
            returning id`,
      );
      return rowsOf(result).length > 0;
    });
  }
}
