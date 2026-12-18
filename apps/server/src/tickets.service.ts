/**
 * Ticket integration (FR-GIT-06): lists the configured source's open work
 * items, queues an unattended runner task from one — in the caller's name,
 * under the same project-role rules any task follows — and writes the
 * task's progress and eventual CI verdict with a stable key per delivery.
 */

import type { RunnerTask, SessionUser } from "@kaelvik/protocol";
import { sql } from "drizzle-orm";
import type { AuditService } from "./audit.service.js";
import type { Database } from "./database.js";
import { ApiError } from "./errors.js";
import type { RunnerService } from "./runner.service.js";
import type { Ticket, TicketSource } from "./tickets.js";

const rowsOf = (result: unknown): Record<string, unknown>[] =>
  (Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])) as Record<
    string,
    unknown
  >[];

const STATUS_ZH: Record<string, string> = {
  done: "完成",
  failed: "失败",
  cancelled: "已取消",
};

export class TicketsService {
  readonly #db: Database;
  readonly #source: TicketSource | undefined;
  readonly #runner: RunnerService;
  readonly #audit: AuditService;

  constructor(
    db: Database,
    source: TicketSource | undefined,
    runner: RunnerService,
    audit: AuditService,
  ) {
    this.#db = db;
    this.#source = source;
    this.#runner = runner;
    this.#audit = audit;
  }

  get configured(): boolean {
    return this.#source !== undefined;
  }

  async list(): Promise<Ticket[]> {
    return (await this.#source?.list(Date.now())) ?? [];
  }

  /** Queues an unattended task seeded from one ticket, in the caller's name. */
  async run(
    org: string,
    user: SessionUser,
    key: string,
    repo: string,
    submit?: { base: string; title: string },
  ): Promise<RunnerTask> {
    if (this.#source === undefined) {
      throw new ApiError(404, "not_configured", "This server is not connected to a ticket system.");
    }
    const tickets = await this.#source.list(Date.now());
    const ticket = tickets.find((item) => item.key.toLowerCase() === key.trim().toLowerCase());
    if (ticket === undefined) {
      throw new ApiError(404, "not_found", `No open ticket named ${key}.`);
    }
    const prompt = [
      `Work item ${ticket.key} “${ticket.title}”, from the company's ticket system:`,
      "",
      ticket.detail === "" ? ticket.title : ticket.detail,
      "",
      `Source: ${ticket.url}`,
      "",
      "When finished, summarize what changed; the control plane writes the outcome back to the ticket.",
    ].join("\n");
    const task = await this.#runner.create(org, user, repo, prompt, undefined, submit, undefined, {
      ticket: ticket.key,
    });
    void this.#audit
      .record(org, user.login, {
        tool: "ticket",
        target: `${repo} ${ticket.key}`,
        decision: "queued",
        detail: `unattended task ${task.id} started from ticket`,
      })
      .catch(() => undefined);
    return task;
  }

  /** The original ticket follows the review branch through any CI repairs. */
  async tick(org: string): Promise<void> {
    if (this.#source === undefined) return;
    const rows = await this.#db.within(org, async (db) => {
      const result = await db.execute(
        sql`with due as (
              select t.id, t.repo, t.ticket_ref, t.status, t.verification, s.status as submission, s.url,
                     head.commit, head.ci_state, delivery.stage,
                     coalesce(nullif(t.error,''), s.error, '') as error
              from runner_tasks t
              left join runner_submissions s on s.task_id = t.id
              left join lateral (
                select h.commit, h.ci_state from runner_submissions h
                where s.status = 'opened' and h.status = 'opened' and h.repo = s.repo and h.branch = s.branch
                order by h.created_at desc, h.id desc limit 1
              ) head on true
              cross join lateral (
                select case when head.commit is null then 'outcome'
                  when head.ci_state in ('passing','given_up') then head.ci_state || '-' || head.commit
                  else 'opened-' || head.commit end as stage
              ) delivery
              where t.ticket_ref <> ''
                and (t.ticket_claimed_at is null or t.ticket_claimed_at < now() - interval '5 minutes')
                and t.status in ('done', 'failed', 'cancelled')
                and (t.status <> 'done' or t.submit_mode is distinct from 'deferred'
                     or s.status in ('opened','denied','expired','failed'))
                and (delivery.stage <> t.ticket_stage or (not t.ticket_notified and t.ticket_attempts < 3))
                -- A transient polling error after a pass must not replay the opening report.
                and not (delivery.stage like 'opened-%' and
                  t.ticket_stage in ('passing-' || head.commit, 'given_up-' || head.commit))
              order by t.finished_at limit 5 for update of t skip locked
            )
            update runner_tasks t set ticket_claimed_at = now(), ticket_stage = due.stage, ticket_notified = false,
              ticket_attempts = case when t.ticket_stage = due.stage then t.ticket_attempts + 1 else 1 end
            from due where t.id = due.id returning due.*, t.ticket_attempts`,
      );
      return rowsOf(result);
    });
    for (const row of rows) {
      const failed =
        (row.submission && row.submission !== "opened") ||
        ["failed", "blocked", "unknown"].includes(String(row.verification));
      const status = STATUS_ZH[failed ? "failed" : String(row.status)] ?? String(row.status);
      const stage = String(row.stage);
      const url = row.submission === "opened" && typeof row.url === "string" ? row.url : "";
      const summary =
        stage === "outcome"
          ? status
          : row.ci_state === "passing"
            ? "已开合并请求，CI 通过"
            : row.ci_state === "given_up"
              ? "已开合并请求，CI 未通过，请人工处理"
              : "已开合并请求，CI 结果待确认";
      const text = [
        `Kaelvik 无人值守任务 ${summary}。`,
        `仓库 ${String(row.repo)}；任务 ${String(row.id)}。`,
        ...(row.commit ? [`提交：${String(row.commit).slice(0, 12)}`] : []),
        ...(url === "" ? [] : [`合并请求：${url}`]),
        ...(String(row.error ?? "") === "" ? [] : [`原因：${String(row.error).slice(0, 200)}`]),
      ].join("\n");
      try {
        await this.#source.report(
          String(row.ticket_ref),
          text,
          Date.now(),
          `runner-${String(row.id)}-${stage}`,
        );
      } catch (error) {
        // Leave the attempt unacknowledged. A fresh lease allows a bounded retry.
        await this.#audit
          .record(org, "tickets", {
            tool: "ticket",
            target: `${String(row.repo)} ${String(row.ticket_ref)}`,
            decision: "writeback_failed",
            detail: (error as Error).message.slice(0, 300),
          })
          .catch(() => undefined);
        continue;
      }
      await this.#db.within(org, (db) =>
        db.execute(
          sql`update runner_tasks set ticket_notified = true, ticket_claimed_at = null
              where id = ${String(row.id)} and ticket_stage = ${stage}
                and ticket_attempts = ${Number(row.ticket_attempts)}`,
        ),
      );
    }
  }
}
