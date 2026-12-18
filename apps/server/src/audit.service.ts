import { createHash } from "node:crypto";
import type { AuditEvent, AuditRecord, AuditSummary, SessionUser } from "@kaelvik/protocol";
import { and, asc, desc, eq, gt, gte, ilike, inArray, lt, lte, or, sql } from "drizzle-orm";
import type { Database } from "./database.js";
import { auditChain, auditEvents } from "./schema.js";

/** The fields a record's hash covers, in order. Anything stored but not listed here could be altered unnoticed. */
type Hashed = Pick<
  AuditRecord,
  | "n"
  | "device"
  | "log"
  | "seq"
  | "ts"
  | "tool"
  | "target"
  | "decision"
  | "detail"
  | "project"
  | "actor"
  | "uploadedBy"
>;

/** The hash of a record, given the hash of the one before it. */
export function chainHash(previous: string, record: Hashed): string {
  const body = JSON.stringify([
    record.n,
    record.device,
    record.log,
    record.seq,
    record.ts,
    record.tool,
    record.target,
    record.decision,
    record.detail,
    record.project,
    record.actor,
    record.uploadedBy,
  ]);
  return createHash("sha256").update(previous).update("\n").update(body).digest("hex");
}

type Linked = Hashed & { prevHash: string; hash: string };

/** What the console can narrow the record down to. Text matches the target or the detail, ignoring case. */
export interface AuditQuery {
  actor?: string;
  decision?: string;
  tool?: string;
  project?: string;
  /** One conversation's record: the device and the log it wrote. */
  device?: string;
  log?: string;
  text?: string;
  /** Milliseconds since the epoch, inclusive. */
  since?: number;
  until?: number;
}

function filters(query: AuditQuery) {
  const like = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return [
    query.actor === undefined ? undefined : eq(auditEvents.actor, query.actor),
    query.decision === undefined ? undefined : eq(auditEvents.decision, query.decision),
    query.tool === undefined ? undefined : eq(auditEvents.tool, query.tool),
    query.project === undefined ? undefined : eq(auditEvents.project, query.project),
    query.device === undefined ? undefined : eq(auditEvents.device, query.device),
    query.log === undefined ? undefined : eq(auditEvents.log, query.log),
    query.since === undefined ? undefined : gte(auditEvents.ts, query.since),
    query.until === undefined ? undefined : lte(auditEvents.ts, query.until),
    query.text === undefined
      ? undefined
      : or(
          ilike(auditEvents.target, like(query.text)),
          ilike(auditEvents.detail, like(query.text)),
        ),
  ];
}

/** Reads the console's filters from a query string, ignoring anything malformed. */
export function auditQuery(raw: Record<string, string | undefined>): AuditQuery {
  const text = (name: string, max = 200) => {
    const value = raw[name]?.trim();
    return value === undefined || value === "" ? undefined : value.slice(0, max);
  };
  const time = (name: string) => {
    const value = Number(raw[name]);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  };
  const query: AuditQuery = {};
  for (const name of ["actor", "decision", "tool", "project", "device", "log", "text"] as const) {
    const value = text(name);
    if (value !== undefined) query[name] = value;
  }
  const since = time("since");
  const until = time("until");
  if (since !== undefined) query.since = since;
  if (until !== undefined) query.until = until;
  return query;
}

/** Whether `record` is the one that should come at position `n` after a record hashing to `previous`. */
function follows(previous: string, n: number, record: Linked): boolean {
  return (
    record.n === n && record.prevHash === previous && record.hash === chainHash(previous, record)
  );
}

/**
 * Checks that each record follows from the one before. Returns the position
 * of the first record that does not, or `undefined` when the chain is whole.
 * `records` must be in position order starting from the first.
 */
export function firstBreak(records: Linked[]): number | undefined {
  let previous = "";
  for (const [index, record] of records.entries()) {
    if (!follows(previous, index + 1, record)) return index + 1;
    previous = record.hash;
  }
  return undefined;
}

const clip = (value: unknown, max: number): string =>
  (typeof value === "string" ? value : "").slice(0, max);

/**
 * Keeps what desktops report. Records are only ever added, each carries the
 * hash of the one before it, and the same record sent twice is stored once,
 * so a desktop can safely resend after a failure.
 */
/** What a listener is given for every record once it is safely committed. */
export type AuditListener = (org: string, record: AuditRecord) => void;

export class AuditService {
  readonly #db: Database;
  readonly #listeners = new Set<AuditListener>();

  constructor(db: Database) {
    this.#db = db;
  }

  /**
   * Registers a listener fired with every record after its write has
   * committed — never inside the transaction, so a listener can neither
   * corrupt the chain nor be rolled back with it. Listener failures are
   * swallowed: the chain's integrity never depends on its observers.
   * Returns the unregister. This is the extension point SIEM forwarding
   * hangs on; nothing in this repository uses it.
   */
  addListener(listener: AuditListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Fires every listener for the committed rows, each in its own try. */
  #fire(org: string, rows: (Hashed & { hash: string })[]): void {
    for (const row of rows) {
      const record = { ...row, receivedAt: Date.now() } as AuditRecord;
      for (const listener of this.#listeners) {
        try {
          listener(org, record);
        } catch {
          // Observers never take the chain down with them.
        }
      }
    }
  }

  /** Stores the events not already held and returns how many were new. */
  append(
    org: string,
    uploader: SessionUser,
    source: { device: string; log: string },
    events: AuditEvent[],
    deviceKey?: string,
  ): Promise<{ accepted: number; duplicates: number }> {
    // The chain names who the session proved, never what the upload claims:
    // a self-chosen device would let one upload impersonate the control plane
    // or squat another device's sequence numbers so its real records are
    // dropped as duplicates, and a self-chosen actor would put anyone's name
    // on the rows. Sessions older than device binding carry no key; their
    // uploads keep the self-chosen device they always had.
    const device = clip(
      deviceKey !== undefined && deviceKey !== "" ? deviceKey : source.device,
      64,
    );
    const log = clip(source.log, 64);
    return this.#db
      .within(org, async (db) => {
        // Locking the organization's chain head makes concurrent uploads take turns.
        await db.insert(auditChain).values({ orgId: org }).onConflictDoNothing();
        const [head] = await db
          .select()
          .from(auditChain)
          .where(eq(auditChain.orgId, org))
          .for("update");
        if (head === undefined) throw new Error("audit chain head is missing");

        const seqs = events.map((event) => event.seq);
        const held =
          seqs.length === 0
            ? []
            : await db
                .select({ seq: auditEvents.seq })
                .from(auditEvents)
                .where(
                  and(
                    eq(auditEvents.device, device),
                    eq(auditEvents.log, log),
                    inArray(auditEvents.seq, seqs),
                  ),
                );
        const known = new Set(held.map((row) => row.seq));

        let n = head.n;
        let previous = head.head;
        const rows = [];
        for (const event of events) {
          if (known.has(event.seq)) continue;
          known.add(event.seq);
          n += 1;
          const record: Hashed = {
            n,
            device,
            log,
            seq: event.seq,
            ts: event.ts,
            tool: clip(event.tool, 100),
            target: clip(event.target, 2000),
            decision: clip(event.decision, 40),
            detail: clip(event.detail, 2000),
            project: clip(event.project, 200),
            actor: clip(uploader.login, 100),
            uploadedBy: uploader.login,
          };
          const hash = chainHash(previous, record);
          rows.push({ ...record, orgId: org, prevHash: previous, hash });
          previous = hash;
        }
        if (rows.length > 0) {
          await db.insert(auditEvents).values(rows);
          await db.execute(
            sql`update audit_chain set n = ${n}, head = ${previous} where org_id = ${org}`,
          );
        }
        return { accepted: rows.length, duplicates: events.length - rows.length, rows };
      })
      .then((result) => {
        if (result.rows.length > 0) this.#fire(org, result.rows);
        return { accepted: result.accepted, duplicates: result.duplicates };
      });
  }

  /**
   * Records something done on the control plane itself, such as an
   * administrator changing who may sign in, in the same chain as what
   * desktops report.
   */
  record(
    org: string,
    actor: string,
    action: { tool: string; target: string; decision: string; detail?: string },
  ): Promise<void> {
    return this.#db
      .within(org, async (db) => {
        await db.insert(auditChain).values({ orgId: org }).onConflictDoNothing();
        const [head] = await db
          .select()
          .from(auditChain)
          .where(eq(auditChain.orgId, org))
          .for("update");
        if (head === undefined) throw new Error("audit chain head is missing");
        const n = head.n + 1;
        const record: Hashed = {
          n,
          device: "control-plane",
          log: "admin",
          // Its own position is unique among the control plane's records.
          seq: n,
          ts: Date.now(),
          tool: clip(action.tool, 100),
          target: clip(action.target, 2000),
          decision: clip(action.decision, 40),
          detail: clip(action.detail ?? "", 2000),
          project: "",
          actor,
          uploadedBy: actor,
        };
        const hash = chainHash(head.head, record);
        const row = { ...record, orgId: org, prevHash: head.head, hash };
        await db.insert(auditEvents).values(row);
        await db.execute(
          sql`update audit_chain set n = ${n}, head = ${hash} where org_id = ${org}`,
        );
        return row;
      })
      .then((row) => {
        this.#fire(org, [row]);
      });
  }

  /**
   * Newest first, or oldest first for a timeline. `before` (or `after`, oldest
   * first) continues from where the previous page ended.
   */
  list(
    org: string,
    options: AuditQuery & { limit: number; before?: number; after?: number; oldestFirst?: boolean },
  ): Promise<{ events: AuditRecord[]; next: number | undefined }> {
    const limit = Math.min(Math.max(1, options.limit), options.oldestFirst ? 1000 : 200);
    return this.#db.within(org, async (db) => {
      const rows = await db
        .select()
        .from(auditEvents)
        .where(
          and(
            options.before === undefined ? undefined : lt(auditEvents.n, options.before),
            options.after === undefined ? undefined : gt(auditEvents.n, options.after),
            ...filters(options),
          ),
        )
        .orderBy(options.oldestFirst ? asc(auditEvents.n) : desc(auditEvents.n))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const events = page.map(({ id: _id, orgId: _org, prevHash: _prev, receivedAt, ...rest }) => ({
        ...rest,
        receivedAt: receivedAt.getTime(),
      }));
      return { events, next: rows.length > limit ? page.at(-1)?.n : undefined };
    });
  }

  /** Counts over the slice `query` picks: overall, and by decision, account, tool and day. */
  summary(org: string, query: AuditQuery): Promise<AuditSummary> {
    return this.#db.within(org, async (db) => {
      const where = and(...filters(query));
      const count = sql<number>`count(*)::int`;
      const grouped = (column: "decision" | "actor" | "tool") =>
        db
          .select({ key: auditEvents[column], count })
          .from(auditEvents)
          .where(where)
          .groupBy(auditEvents[column])
          .orderBy(desc(count))
          .limit(10);
      const day = sql<string>`to_char(to_timestamp(${auditEvents.ts} / 1000.0) at time zone 'UTC', 'YYYY-MM-DD')`;
      const [total, byDecision, byActor, byTool, byDay] = await Promise.all([
        db.select({ count }).from(auditEvents).where(where),
        grouped("decision"),
        grouped("actor"),
        grouped("tool"),
        db.select({ day, count }).from(auditEvents).where(where).groupBy(day).orderBy(asc(day)),
      ]);
      return { total: total[0]?.count ?? 0, byDecision, byActor, byTool, byDay };
    });
  }

  /** Every record matching the query, oldest first, up to `max`; for export. */
  async all(
    org: string,
    query: AuditQuery,
    max = 50_000,
  ): Promise<{ events: AuditRecord[]; truncated: boolean }> {
    const events: AuditRecord[] = [];
    let after: number | undefined;
    for (;;) {
      const page = await this.list(org, {
        ...query,
        limit: 1000,
        oldestFirst: true,
        ...(after === undefined ? {} : { after }),
      });
      events.push(...page.events);
      if (events.length >= max) return { events: events.slice(0, max), truncated: true };
      if (page.next === undefined) return { events, truncated: false };
      after = page.next;
    }
  }

  /** Recomputes the whole chain. Reads in pages so a long history does not have to fit in memory at once. */
  /**
   * Recomputes the chain. After retention has pruned the prefix (ADR 0025) the
   * earliest record still present is the trust anchor - nothing before it can
   * be verified any more - so the result says where the verifiable span starts:
   * everything after it must link correctly and the chain head must point at
   * the last record present, which is what deletions from the tail break.
   */
  verify(org: string): Promise<{ ok: boolean; count: number; brokenAt?: number; since?: number }> {
    return this.#db.within(org, async (db) => {
      let previous = "";
      let lastN = 0;
      let count = 0;
      let since: number | undefined;
      let position = 0;
      for (;;) {
        const page = await db
          .select()
          .from(auditEvents)
          .where(sql`${auditEvents.n} > ${position}`)
          .orderBy(auditEvents.n)
          .limit(1000);
        if (page.length === 0) break;
        for (const record of page) {
          position = record.n;
          if (since === undefined) {
            // The anchor: its linkage to what came before cannot be recomputed,
            // because what came before is gone. Everything after it can.
            since = record.n;
          } else if (!follows(previous, lastN + 1, record)) {
            return { ok: false, count, brokenAt: lastN + 1, since };
          }
          previous = record.hash;
          lastN = record.n;
          count += 1;
        }
      }
      const [head] = await db.select().from(auditChain).where(eq(auditChain.orgId, org));
      // Records removed from the end leave the head pointing past what remains.
      if (head !== undefined && (head.n !== lastN || head.head !== previous)) {
        return { ok: false, count, brokenAt: lastN + 1, ...(since === undefined ? {} : { since }) };
      }
      return { ok: true, count, ...(since === undefined || since === 1 ? {} : { since }) };
    });
  }

  /**
   * Removes records older than `cutoff` under the organization's retention
   * policy, leaving a record of the pruning in the chain first (ADR 0025).
   * The record the chain head points to is never removed: it is the anchor
   * verification checks the tail against, and the next pruning writes a newer
   * one anyway, so nothing outlives the policy by more than one cycle.
   */
  async prune(org: string, cutoff: number, retentionDays: number): Promise<number> {
    // Only the contiguous expired prefix may go: positions are what the chain
    // links, and timestamps are not monotonic in them (a desktop back online
    // after weeks uploads genuinely old records at the tail), so deleting by
    // time alone would punch holes verification cannot distinguish from
    // tampering. Expired stragglers behind unexpired records stay until time
    // makes them part of the prefix - at most one retention cycle late.
    const found = await this.#db.within(org, async (db) => {
      const [head] = await db.select().from(auditChain).where(eq(auditChain.orgId, org));
      if (head === undefined) return undefined;
      const [firstKept] = await db
        .select({ n: auditEvents.n })
        .from(auditEvents)
        .where(sql`${auditEvents.orgId} = ${org} and ${auditEvents.ts} >= ${cutoff}`)
        .orderBy(auditEvents.n)
        .limit(1);
      const boundary = firstKept?.n ?? head.n;
      const [counted] = await db
        .select({ count: sql<number>`count(*)` })
        .from(auditEvents)
        .where(
          sql`${auditEvents.orgId} = ${org} and ${auditEvents.ts} < ${cutoff} and ${auditEvents.n} < ${boundary}`,
        );
      return { boundary, count: Number(counted?.count ?? 0) };
    });
    if (found === undefined || found.count === 0) return 0;
    // Mark first, then delete: a crash between the two is repaired by the next
    // run, while the reverse order would leave a silent gap the chain cannot explain.
    await this.record(org, "control-plane", {
      tool: "audit",
      target: "events",
      decision: "pruned",
      detail: `${found.count} records older than ${new Date(cutoff).toISOString().slice(0, 10)} removed under ${retentionDays}-day retention`,
    });
    return this.#db.pruneAuditEvents(org, cutoff, found.boundary);
  }
}
