import { mkdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import type { Overview, SessionUser } from "@kaelvik/protocol";
import { type SQL, sql } from "drizzle-orm";
import { drizzle as overPostgres } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as overEmbedded } from "drizzle-orm/pglite";
import pg from "pg";
import { roleCapabilities } from "./capabilities.js";
import type { Config } from "./config.js";
import { MIGRATIONS } from "./migrations.js";

type Connection = PgDatabase<PgQueryResultHKT>;
/** What code working inside one organization may do with the database. */
export type Scoped = Pick<Connection, "select" | "insert" | "delete" | "execute">;

/**
 * The database. Business data is reached only through `within`, which runs
 * as a role bound by row-level security to one organization, so a query that
 * forgets its organization filter still cannot see another organization's rows.
 */
export class Database {
  readonly #owner: Connection;
  readonly #close: () => Promise<void>;
  /** The single organization that exists until multi-organization management does. */
  defaultOrg = "";

  private constructor(owner: Connection, close: () => Promise<void>) {
    this.#owner = owner;
    this.#close = close;
  }

  static async open(config: Pick<Config, "databaseUrl" | "dataDir">): Promise<Database> {
    let database: Database;
    if (config.databaseUrl !== undefined) {
      const pool = new pg.Pool({ connectionString: config.databaseUrl });
      database = new Database(overPostgres(pool), () => pool.end());
    } else {
      if (config.dataDir !== undefined) {
        await mkdir(config.dataDir, { recursive: true });
      }
      const embedded = new PGlite(
        config.dataDir === undefined ? undefined : `${config.dataDir}/db`,
      );
      database = new Database(overEmbedded(embedded), () => embedded.close());
    }
    await database.#migrate();
    return database;
  }

  /** Applies, in order and once each, the migrations not yet recorded. */
  async #migrate(): Promise<void> {
    await this.#owner.execute(
      sql`create table if not exists schema_migrations (id integer primary key, applied_at timestamptz not null default now())`,
    );
    const applied = await this.#rows<{ id: number }>(sql`select id from schema_migrations`);
    const done = new Set(applied.map((row) => row.id));
    for (const [index, statements] of MIGRATIONS.entries()) {
      if (done.has(index)) continue;
      await this.#owner.transaction(async (tx) => {
        for (const statement of statements) {
          await tx.execute(sql.raw(statement));
        }
        await tx.execute(sql`insert into schema_migrations (id) values (${index})`);
      });
    }
    const [org] = await this.#rows<{ id: string }>(
      sql`select id from organizations where slug = 'default'`,
    );
    this.defaultOrg = org?.id ?? "";
  }

  async #rows<T>(query: SQL): Promise<T[]> {
    const result = (await this.#owner.execute(query)) as unknown as { rows: T[] };
    return result.rows;
  }

  /**
   * Deletes expired audit rows as the owner role (ADR 0025). Retention is a
   * data-governance operation on the level of a migration, not application
   * behaviour: the application role stays append-only on audit_events, so
   * nothing the server does in the course of serving requests - including a
   * query compromised through it - can erase evidence. `beforeN` is the chain
   * head at the time the pruning was marked, and is never crossed.
   */
  async pruneAuditEvents(org: string, cutoff: number, beforeN: number): Promise<number> {
    const removed = await this.#owner.execute(
      sql`delete from audit_events where org_id = ${org} and ts < ${cutoff} and n < ${beforeN}`,
    );
    return Number((removed as unknown as { rowCount?: number }).rowCount ?? 0);
  }

  /**
   * Deletes expired replay rows as the owner role (ADR 0027), for the same
   * reason audit pruning does (ADR 0025): the application role stays
   * insert-only on replay_frames, so nothing serving requests can erase what
   * happened. Keys whose conversations no longer hold any frame go with them.
   */
  async pruneReplayFrames(org: string, cutoff: Date): Promise<number> {
    const removed = await this.#owner.execute(
      sql`delete from replay_frames where org_id = ${org} and received_at < ${cutoff}`,
    );
    await this.#owner.execute(
      sql`delete from replay_keys k where k.org_id = ${org} and not exists (
            select 1 from replay_frames f where f.org_id = k.org_id and f.conversation = k.conversation
          )`,
    );
    return Number((removed as unknown as { rowCount?: number }).rowCount ?? 0);
  }

  /** Runs `work` in a transaction that can see and write only `org`'s rows. */
  within<T>(org: string, work: (db: Scoped) => Promise<T>): Promise<T> {
    return this.#owner.transaction(async (tx) => {
      await tx.execute(sql`set local role kaelvik_app`);
      await tx.execute(sql`select set_config('kaelvik.org', ${org}, true)`);
      return work(tx);
    });
  }

  /**
   * Runs one parameterized statement as the application role inside `org`'s
   * row-level scope and answers its rows. For server plugins, which cannot
   * build this repository's query objects: `$1`, `$2`, ... in `text` are bound
   * from `params`, never spliced into the text.
   */
  async query<T>(org: string, text: string, params: readonly unknown[] = []): Promise<T[]> {
    const pieces = text.split(/\$(\d+)/);
    const parts: SQL[] = pieces.map((piece, index) => {
      if (index % 2 === 0) return sql.raw(piece);
      const at = Number(piece) - 1;
      if (at < 0 || at >= params.length) throw new Error(`no parameter for $${piece}`);
      return sql`${params[at]}`;
    });
    return this.within(org, async (db) => {
      const result = (await db.execute(sql.join(parts, sql.raw("")))) as unknown as
        | { rows: T[] }
        | T[];
      return Array.isArray(result) ? result : result.rows;
    });
  }

  /**
   * Who a session token's hash belongs to. This is the one lookup made before
   * the organization is known, because it is what establishes the organization.
   */
  async findSession(
    tokenHash: string,
  ): Promise<(SessionUser & { org: string; deviceKey: string }) | undefined> {
    const [row] = await this.#rows<
      Omit<SessionUser, "capabilities"> & { org: string; deviceKey: string }
    >(
      sql`select u.id, u.login, u.name, u.role, u.department, u.provider, s.org_id as org, s.device_key as "deviceKey"
          from sessions s join users u on u.id = s.user_id
          where s.token_hash = ${tokenHash} and s.revoked_at is null and s.expires_at > now() and u.status = 'active'
            and not exists (select 1 from devices d
                            where d.key = s.device_key and s.device_key <> '' and d.revoked_at is not null)`,
    );
    if (row === undefined) return undefined;
    return { ...row, capabilities: await this.effectiveCapabilities(row.org, row.id, row.role) };
  }

  /**
   * Effective capabilities resolve per request (ADR 0081): the role's base
   * package plus every grant still live. A grant that lapses or is revoked
   * takes effect at once, without waiting for the session to die.
   */
  async effectiveCapabilities(org: string, userId: string, role: string): Promise<string[]> {
    const held = await this.#rows<{ capabilities: string[] }>(
      sql`select r.capabilities
          from user_grants g join org_roles r on r.org_id = g.org_id and r.id = g.role_id
          where g.org_id = ${org} and g.user_id = ${userId}
            and g.revoked_at is null and (g.expires_at is null or g.expires_at > now())`,
    );
    const capabilities = new Set<string>(roleCapabilities(role));
    for (const grant of held) {
      for (const capability of grant.capabilities) capabilities.add(capability);
    }
    return [...capabilities];
  }

  /**
   * An active member as a signed-in request would see them, without a session:
   * for entry points that identify the person some other way (a chat command)
   * and must hold them to the same capabilities.
   */
  async findMember(org: string, userId: string): Promise<SessionUser | undefined> {
    const [row] = await this.#rows<Omit<SessionUser, "capabilities">>(
      sql`select id, login, name, role, department, provider from users
          where org_id = ${org} and id = ${userId} and status = 'active'`,
    );
    if (row === undefined) return undefined;
    return { ...row, capabilities: await this.effectiveCapabilities(org, row.id, row.role) };
  }

  /** Counts for the console's overview, all within one organization. */
  overview(org: string, now: number): Promise<Omit<Overview, "policy">> {
    return this.within(org, async (db) => {
      const rows = async <T>(query: SQL): Promise<T[]> =>
        ((await db.execute(query)) as unknown as { rows: T[] }).rows;
      const since = now - 86_400_000;
      const people = await rows<{ status: string; count: number }>(
        sql`select status, count(*)::int as count from users group by status`,
      );
      const [invited] = await rows<{ count: number }>(
        sql`select count(*)::int as count from invitations`,
      );
      const [signedIn] = await rows<{ count: number }>(
        sql`select count(distinct user_id)::int as count from sessions where revoked_at is null and expires_at > now()`,
      );
      const [total] = await rows<{ count: number }>(
        sql`select count(*)::int as count from audit_events`,
      );
      const decisions = await rows<{ decision: string; count: number }>(
        sql`select decision, count(*)::int as count from audit_events where ts >= ${since} group by decision`,
      );
      const [devices] = await rows<{ count: number }>(
        sql`select count(distinct device)::int as count from audit_events where ts >= ${since} and device <> 'control-plane'`,
      );
      const of = (status: string) => people.find((row) => row.status === status)?.count ?? 0;
      return {
        members: { active: of("active"), disabled: of("disabled"), invited: invited?.count ?? 0 },
        signedIn: signedIn?.count ?? 0,
        audit: {
          total: total?.count ?? 0,
          lastDay: Object.fromEntries(decisions.map((row) => [row.decision, row.count])),
          devicesLastDay: devices?.count ?? 0,
        },
      };
    });
  }

  /** Creates another organization. Used by tests until organization management exists. */
  async createOrganization(slug: string, name: string): Promise<string> {
    const [row] = await this.#rows<{ id: string }>(
      sql`insert into organizations (slug, name) values (${slug}, ${name}) returning id`,
    );
    if (row === undefined) throw new Error("organization was not created");
    return row.id;
  }

  /** Every organization. Owner-level work: the question spans organizations by definition (ADR 0079). */
  async organizations(): Promise<{ id: string; slug: string; name: string }[]> {
    return this.#rows(sql`select id, slug, name from organizations order by slug`);
  }

  async renameOrganization(id: string, name: string): Promise<boolean> {
    const rows = await this.#rows<{ id: string }>(
      sql`update organizations set name = ${name} where id = ${id} returning id`,
    );
    return rows.length > 0;
  }

  /**
   * The organizations where this identity already has a user row (ADR 0079).
   * Owner-level: sign-in asks it before an organization is chosen, so the
   * answer cannot come from inside one organization's scope.
   */
  async orgsForMember(
    provider: string,
    externalId: string,
  ): Promise<{ id: string; slug: string; name: string }[]> {
    return this.#rows(
      sql`select o.id, o.slug, o.name from organizations o join users u on u.org_id = o.id
          where u.provider = ${provider} and u.external_id = ${externalId} order by o.slug`,
    );
  }

  async ping(): Promise<void> {
    await this.#owner.execute(sql`select 1`);
  }

  close(): Promise<void> {
    return this.#close();
  }
}
