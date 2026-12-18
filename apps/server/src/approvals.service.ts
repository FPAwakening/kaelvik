import type { OrgApproval } from "@kaelvik/protocol";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { roleCapabilities } from "./capabilities.js";
import type { Database, Scoped } from "./database.js";
import type { Notifier } from "./notifications.js";
import {
  approvals,
  projectMembers,
  projects,
  runnerSubmissions,
  runnerTasks,
  users,
} from "./schema.js";

/** Why an approval could not be asked or decided, with a code the caller words itself. */
export class ApprovalError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** How long a request may sit unanswered before it is dead. */
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

type Row = typeof approvals.$inferSelect;

/**
 * Acts that need a second member's go-ahead. Asking is idempotent: the same
 * person asking the same act twice reuses the open request. A decided
 * approval is spent the moment it lets the act proceed, so every push waits
 * on its own decision.
 */
export class ApprovalsService {
  readonly #db: Database;
  readonly #notifier: Notifier | undefined;
  /** Extra sinks told about a fresh request, like the Feishu card sender (ADR 0014). */
  readonly #sinks: { requested(approval: OrgApproval): void }[] = [];

  constructor(db: Database, notifier?: Notifier) {
    this.#db = db;
    this.#notifier = notifier;
  }

  /** Registers another best-effort sink for fresh requests. */
  listen(sink: { requested(approval: OrgApproval): void }): void {
    this.#sinks.push(sink);
  }

  /**
   * The request `user` has open for this act, made if there is none.
   * `approved` means the act may proceed — the request is spent as it does.
   */
  async ask(
    org: string,
    user: { id: string; login: string },
    kind: string,
    target: string,
    summary: string,
    assigneeId?: string,
  ): Promise<OrgApproval> {
    let requested: OrgApproval | undefined;
    const result = await this.#db.within<OrgApproval>(org, async (db) => {
      const [open] = await db
        .select()
        .from(approvals)
        .where(
          and(
            eq(approvals.requesterId, user.id),
            eq(approvals.kind, kind),
            eq(approvals.target, target),
            sql`status in ('pending', 'approved')`,
          ),
        )
        .orderBy(desc(approvals.createdAt))
        .limit(1)
        .for("update");
      if (open !== undefined) {
        if (open.status === "pending" && open.expiresAt.getTime() > Date.now()) {
          // Re-asking the same act with a different assignee retargets the one
          // open request rather than opening a parallel decision for it.
          if (assigneeId !== undefined && open.assigneeId !== assigneeId) {
            await db.execute(
              sql`update approvals
                  set assignee_id = ${assigneeId}, suggested_by = null, suggested_at = null
                  where id = ${open.id}`,
            );
            const [updated] = await db.select().from(approvals).where(eq(approvals.id, open.id));
            if (updated === undefined) throw new Error("approval vanished");
            return await this.#shape(db, updated);
          }
          return await this.#shape(db, open);
        }
        if (open.status === "approved") {
          await db.execute(sql`update approvals set status = 'used' where id = ${open.id}`);
          return { ...(await this.#shape(db, open)), status: "used" };
        }
        await db.execute(sql`update approvals set status = 'expired' where id = ${open.id}`);
      }
      const [created] = await db
        .insert(approvals)
        .values({
          orgId: org,
          requesterId: user.id,
          kind,
          target,
          summary,
          ...(assigneeId === undefined ? {} : { assigneeId }),
          expiresAt: new Date(Date.now() + APPROVAL_TTL_MS),
        })
        .returning();
      if (created === undefined) throw new Error("approval was not created");
      const shaped = await this.#shape(db, created);
      requested = shaped;
      return shaped;
    });
    if (requested !== undefined) this.#notify(requested);
    return result;
  }

  #notify(requested: OrgApproval): void {
    this.#notifier?.requested(requested);
    for (const sink of this.#sinks) sink.requested(requested);
  }

  /** Bind the checked commit and the new approval before any notification can escape. */
  async requestSubmission(
    org: string,
    taskId: string,
    commit: string,
    summary: string,
  ): Promise<boolean> {
    if (!/^[0-9a-f]{40}$/.test(commit)) return false;
    const requested = await this.#db.within(org, async (db) => {
      const [task] = await db
        .select()
        .from(runnerTasks)
        .where(eq(runnerTasks.id, taskId))
        .for("update");
      if (task?.status !== "done" || task.submitMode !== "deferred") return;
      const [submission] = await db
        .select()
        .from(runnerSubmissions)
        .where(and(eq(runnerSubmissions.taskId, taskId), eq(runnerSubmissions.status, "checking")))
        .for("update");
      if (!submission || submission.repo !== task.repo) return;
      const [created] = await db
        .insert(approvals)
        .values({
          orgId: org,
          requesterId: task.creatorId,
          kind: "runner-submit",
          target: `${task.repo} ${taskId}`,
          summary,
          submissionCommit: commit,
          assigneeId: task.assigneeId,
          expiresAt: new Date(Date.now() + APPROVAL_TTL_MS),
        })
        .returning();
      if (!created) throw new Error("submission approval was not created");
      await db.execute(sql`update runner_submissions
         set status = 'awaiting_approval', commit = ${commit}, approval_id = ${created.id}, updated_at = now()
         where id = ${submission.id}`);
      return this.#shape(db, created);
    });
    if (!requested) return false;
    this.#notify(requested);
    return true;
  }

  /** One request, as the person who asked may see it. */
  async get(org: string, id: string, userId: string): Promise<OrgApproval> {
    if (!/^[0-9a-f-]{36}$/.test(id)) {
      throw new ApprovalError("no_such_approval", "No such request.");
    }
    return this.#db.within(org, async (db) => {
      const [row] = await db.select().from(approvals).where(eq(approvals.id, id));
      if (
        row === undefined ||
        (row.requesterId !== userId &&
          row.assigneeId !== userId &&
          !(await this.#admin(db, userId, org)))
      ) {
        throw new ApprovalError("no_such_approval", "No such request.");
      }
      return await this.#shape(db, row);
    });
  }

  /** Requests a member either asked for or was assigned to shepherd. */
  async listForUser(org: string, userId: string): Promise<OrgApproval[]> {
    return this.#db.within(org, async (db) => {
      const rows = await db
        .select()
        .from(approvals)
        .where(or(eq(approvals.requesterId, userId), eq(approvals.assigneeId, userId)))
        .orderBy(sql`case when status = 'pending' then 0 else 1 end`, desc(approvals.createdAt))
        .limit(100);
      return Promise.all(rows.map((row) => this.#shape(db, row)));
    });
  }

  /** What needs deciding first, then the most recent decisions, for the console. */
  async list(org: string): Promise<OrgApproval[]> {
    return this.#db.within(org, async (db) => {
      const rows = await db
        .select()
        .from(approvals)
        .orderBy(sql`case when status = 'pending' then 0 else 1 end`, desc(approvals.createdAt))
        .limit(100);
      return Promise.all(rows.map((row) => this.#shape(db, row)));
    });
  }

  /**
   * Decides an open request. Whoever asked may never decide their own — that
   * is the whole point of asking.
   */
  async decide(
    org: string,
    id: string,
    decider: { id: string; emergency?: boolean },
    decision: "approved" | "denied",
  ): Promise<OrgApproval> {
    if (!/^[0-9a-f-]{36}$/.test(id)) {
      throw new ApprovalError("no_such_approval", "No such request.");
    }
    const result = await this.#db.within(org, async (db) => {
      const [row] = await db.select().from(approvals).where(eq(approvals.id, id)).for("update");
      if (row === undefined) {
        throw new ApprovalError("no_such_approval", "No such request.");
      }
      if (row.status !== "pending" || row.expiresAt.getTime() <= Date.now()) {
        throw new ApprovalError("already_decided", "That request is no longer open.");
      }
      if (row.requesterId === decider.id) {
        throw new ApprovalError("own_request", "You cannot decide your own request.");
      }
      // The emergency administrator is not a member row. They may decide as
      // part of recovery, but no member id is written into decided_by.
      const emergency = decider.emergency === true;
      const [person] = emergency
        ? [undefined]
        : await db.select().from(users).where(eq(users.id, decider.id));
      if (!emergency && (person === undefined || person.status !== "active")) {
        throw new ApprovalError("not_a_member", "Only an active member may decide.");
      }
      // ADR 0081: the capability, not the directory role, decides — a member
      // carrying an approvals.decide grant decides like an administrator.
      // Grants resolve inside this transaction: the embedded database is a
      // single connection, so a second connection here would wait forever.
      const admin =
        emergency ||
        (person !== undefined && (await this.#decides(db, org, person.id, person.role)));
      if (row.assigneeId === null) {
        if (!admin) {
          throw new ApprovalError(
            "approval_needs_admin",
            "Only an administrator may decide this request.",
          );
        }
      } else if (!admin && row.assigneeId !== decider.id) {
        throw new ApprovalError("not_assignee", "This request is assigned to another member.");
      } else if (!admin && row.assigneeId === decider.id) {
        const role = await this.#projectRole(db, row.kind, row.target, decider.id);
        if (role !== "maintainer") {
          throw new ApprovalError(
            "assignee_not_maintainer",
            "The assignee may recommend approval, but only a maintainer or administrator may decide.",
          );
        }
      }
      // The update is conditional as well as the read: chat platforms retry
      // callbacks, and DingTalk card clicks carry no unique event id at all.
      const changed = await db.execute(
        sql`update approvals set status = ${decision}, decided_by = ${emergency ? null : decider.id}, decided_at = now()
            where id = ${id} and status = 'pending' and expires_at > now() returning id`,
      );
      const changedRows = Array.isArray(changed)
        ? changed
        : ((changed as { rows?: unknown[] }).rows ?? []);
      if (changedRows.length === 0) {
        throw new ApprovalError("already_decided", "That request is no longer open.");
      }
      const [updated] = await db.select().from(approvals).where(eq(approvals.id, id));
      if (updated === undefined) throw new Error("approval vanished");
      return await this.#shape(db, updated);
    });
    this.#notifier?.decided(result);
    return result;
  }

  /** The project role a person explicitly holds, for the repository an approval concerns. */
  async #projectRole(
    db: Scoped,
    kind: string,
    target: string,
    userId: string,
  ): Promise<string | "none"> {
    const key = kind === "runner-submit" ? (target.split(/\s+/, 1)[0] ?? "") : target;
    const [project] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.key, key));
    if (project === undefined) return "none";
    const [member] = await db
      .select({ role: projectMembers.role })
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, userId)));
    return member?.role ?? "none";
  }

  /**
   * Records an assigned non-maintainer's recommendation. It is not a decision:
   * the request stays pending until an administrator approves or denies it.
   */
  async suggest(org: string, id: string, user: { id: string }): Promise<OrgApproval> {
    if (!/^[0-9a-f-]{36}$/.test(id)) {
      throw new ApprovalError("no_such_approval", "No such request.");
    }
    return this.#db.within(org, async (db) => {
      const [row] = await db.select().from(approvals).where(eq(approvals.id, id)).for("update");
      if (row === undefined) throw new ApprovalError("no_such_approval", "No such request.");
      if (row.status !== "pending" || row.expiresAt.getTime() <= Date.now()) {
        throw new ApprovalError("already_decided", "That request is no longer open.");
      }
      if (row.requesterId === user.id) {
        throw new ApprovalError("own_request", "You cannot recommend your own request.");
      }
      if (row.assigneeId === null || row.assigneeId !== user.id) {
        throw new ApprovalError("not_assignee", "This request is assigned to another member.");
      }
      const [person] = await db.select().from(users).where(eq(users.id, user.id));
      if (person === undefined || person.status !== "active") {
        throw new ApprovalError("not_a_member", "Only an active member may recommend approval.");
      }
      if (
        (await this.#decides(db, org, person.id, person.role)) ||
        (await this.#projectRole(db, row.kind, row.target, user.id)) === "maintainer"
      ) {
        throw new ApprovalError("direct_decision", "You can decide this request directly.");
      }
      await db.execute(
        sql`update approvals set suggested_by = ${user.id}, suggested_at = now()
            where id = ${id} and status = 'pending' and expires_at > now()`,
      );
      const [updated] = await db.select().from(approvals).where(eq(approvals.id, id));
      if (updated === undefined) throw new Error("approval vanished");
      return await this.#shape(db, updated);
    });
  }

  /** Whether the member may look at and decide requests beyond their own (ADR 0081). */
  async #admin(db: Scoped, userId: string, org: string): Promise<boolean> {
    const [user] = await db.select({ role: users.role }).from(users).where(eq(users.id, userId));
    return user !== undefined && (await this.#decides(db, org, userId, user.role));
  }

  /**
   * Whether the member's effective capabilities — the directory role's base
   * plus every live grant (ADR 0081) — include approvals.decide. Resolved on
   * the transaction's own connection, never a second one.
   */
  async #decides(db: Scoped, org: string, userId: string, role: string): Promise<boolean> {
    if (roleCapabilities(role).includes("approvals.decide")) return true;
    const granted = await db.execute(
      sql`select r.capabilities as capabilities
          from user_grants g join org_roles r on r.org_id = g.org_id and r.id = g.role_id
          where g.org_id = ${org} and g.user_id = ${userId}
            and g.revoked_at is null and (g.expires_at is null or g.expires_at > now())`,
    );
    const rows = (Array.isArray(granted) ? granted : (granted as { rows?: unknown[] }).rows) ?? [];
    return rows.some((row) =>
      ((row as { capabilities?: string[] }).capabilities ?? []).includes("approvals.decide"),
    );
  }

  /** The row plus the logins involved, for whoever is looking. */
  async #shape(db: Scoped, row: Row): Promise<OrgApproval> {
    const ids = [row.requesterId, row.assigneeId, row.suggestedBy, row.decidedBy].filter(
      (id): id is string => id !== null,
    );
    const logins = new Map<string, string>(
      (
        await db
          .select({ id: users.id, login: users.login })
          .from(users)
          .where(inArray(users.id, ids))
      ).map((user) => [user.id, user.login]),
    );
    return {
      id: row.id,
      kind: row.kind,
      target: row.target,
      summary: row.summary,
      status: row.status as OrgApproval["status"],
      requester: logins.get(row.requesterId) ?? "?",
      ...(row.assigneeId === null ? {} : { assignee: logins.get(row.assigneeId) ?? "?" }),
      ...(row.suggestedBy === null
        ? {}
        : {
            suggestedBy: logins.get(row.suggestedBy) ?? "?",
            suggestedAt: row.suggestedAt?.getTime() ?? 0,
          }),
      ...(row.decidedBy === null
        ? {}
        : {
            decidedBy: logins.get(row.decidedBy) ?? "?",
            decidedAt: row.decidedAt?.getTime() ?? 0,
          }),
      createdAt: row.createdAt.getTime(),
      expiresAt: row.expiresAt.getTime(),
    };
  }
}
