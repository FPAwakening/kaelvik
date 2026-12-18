import { and, eq, ne, sql } from "drizzle-orm";
import type { Admission } from "./admission.js";
import type { Database, Scoped } from "./database.js";
import { users } from "./schema.js";

/** A member as an external directory provisioning connector may see them. */
export interface DirectoryUser {
  id: string;
  provider: string;
  externalId: string;
  login: string;
  name: string;
  role: "admin" | "member";
  /** The department naming the standards layer and budget the member sits under; "" for none. */
  department: string;
  status: "active" | "disabled";
  /** Milliseconds epoch of their last sign-in; null when they never have. */
  lastLoginAt: number | null;
}

export interface DirectoryCreate {
  externalId: string;
  login: string;
  name: string;
  active?: boolean;
  department?: string;
}

export interface DirectoryChange {
  login?: string;
  name?: string;
  active?: boolean;
  department?: string;
}

/** Why a provisioning write was refused, with a stable code for the module to translate. */
export class DirectoryError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

type Row = typeof users.$inferSelect;

const PROVIDER = /^[a-z][a-z0-9-]{0,30}$/;
const UUID = /^[0-9a-f-]{36}$/;

function clean(kind: string, value: string, max = 200): string {
  const text = value.trim();
  const hasControl = [...text].some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  });
  if (text === "" || text.length > max || hasControl) {
    throw new DirectoryError("invalid_input", `invalid ${kind}`);
  }
  return text;
}

function providerName(provider: string): string {
  if (!PROVIDER.test(provider)) {
    throw new DirectoryError("invalid_provider", "invalid identity provider name");
  }
  return provider;
}

function shape(row: Row): DirectoryUser {
  return {
    id: row.id,
    provider: row.provider,
    externalId: row.externalId,
    login: row.login,
    name: row.name,
    role: row.role === "admin" ? "admin" : "member",
    department: row.department,
    status: row.status === "active" ? "active" : "disabled",
    lastLoginAt: row.lastLoginAt?.getTime() ?? null,
  };
}

function uniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    ((error as { code?: unknown }).code === "23505" ||
      String((error as { message?: unknown }).message ?? "").includes("duplicate key"))
  );
}

/**
 * The narrow directory surface server plugins may use. Writes stay
 * provider-scoped for provisioning connectors: they decide who exists and
 * whether they are active; administrators still decide who is trusted with
 * administration — this surface deliberately never mints sessions or changes
 * roles. `roster` is the governance read side: the whole
 * membership for review modules, read-only.
 */
export class DirectoryService {
  readonly #db: Database;

  constructor(
    db: Database,
    private readonly admission?: Admission,
  ) {
    this.#db = db;
  }

  /**
   * Every member regardless of provider — the governance read an
   * access-review module builds its report from. Reads are unrestricted;
   * writes still require naming the provider the caller provisions.
   */
  roster(org: string): Promise<DirectoryUser[]> {
    return this.#db.within(org, async (db) => {
      const rows = await db.select().from(users).orderBy(users.login);
      return rows.map(shape);
    });
  }

  /**
   * Governance write (ADR 0079): puts a member into another organization by
   * copying their identity into a user row there. `org_id` is the isolation
   * key, so belonging to a second organization is a second row — never a
   * moved one. The copy mirrors login, name, role and status: the same
   * person holds the same standing, and the target organization's
   * administrators may still change their side afterwards. An active copy
   * must be admitted in the target organization.
   */
  async assignToOrg(
    org: string,
    id: string,
    targetOrg: string,
  ): Promise<DirectoryUser | undefined> {
    if (!UUID.test(id) || org === targetOrg) return undefined;
    const target = (await this.#db.organizations()).find((entry) => entry.id === targetOrg);
    if (target === undefined) {
      throw new DirectoryError("unknown_org", "the target organization does not exist");
    }
    const member = await this.#db.within(org, async (db) => {
      const [row] = await db.select().from(users).where(eq(users.id, id));
      return row;
    });
    if (member === undefined) return undefined;
    return this.#db.within(targetOrg, async (db) => {
      const [existing] = await db
        .select()
        .from(users)
        .where(and(eq(users.provider, member.provider), eq(users.externalId, member.externalId)));
      if (existing !== undefined) {
        await this.#mirror(db, targetOrg, existing, member);
        const [updated] = await db.select().from(users).where(eq(users.id, existing.id));
        return updated === undefined ? undefined : shape(updated);
      }
      await this.#checkDuplicateLogin(db, member.provider, member.login);
      if (member.status === "active") await this.admission?.assertAdmissible(db, targetOrg);
      const [created] = await db
        .insert(users)
        .values({
          orgId: targetOrg,
          provider: member.provider,
          externalId: member.externalId,
          login: member.login,
          name: member.name,
          role: member.role,
          status: member.status,
        })
        .returning();
      if (created === undefined) throw new Error("user was not created");
      return shape(created);
    });
  }

  /**
   * Governance write (ADR 0079): takes a member out of one organization —
   * their row there is disabled and its sessions revoked, because audit
   * chains and project history still point at it. Their rows in other
   * organizations are untouched.
   */
  async unassignFromOrg(org: string, id: string): Promise<DirectoryUser | undefined> {
    if (!UUID.test(id)) return undefined;
    return this.#db.within(org, async (db) => {
      const [existing] = await db.select().from(users).where(eq(users.id, id));
      if (existing === undefined) return undefined;
      if (existing.status === "active") {
        await db.execute(sql`update users set status = 'disabled' where id = ${id}`);
        await db.execute(
          sql`update sessions set revoked_at = now() where user_id = ${id} and revoked_at is null`,
        );
      }
      const [updated] = await db.select().from(users).where(eq(users.id, id));
      return updated === undefined ? undefined : shape(updated);
    });
  }

  /** Brings an already-present copy in line with the source row, admission and sessions included. */
  async #mirror(db: Scoped, org: string, existing: Row, member: Row): Promise<void> {
    if (member.login.toLowerCase() !== existing.login.toLowerCase()) {
      await this.#checkDuplicateLogin(db, member.provider, member.login, existing.id);
    }
    if (member.status === "active" && existing.status !== "active") {
      await this.admission?.assertAdmissible(db, org);
    }
    await db.execute(
      sql`update users set login = ${member.login}, name = ${member.name}, role = ${member.role}, status = ${member.status} where id = ${existing.id}`,
    );
    if (member.status !== "active" && existing.status === "active") {
      await db.execute(
        sql`update sessions set revoked_at = now() where user_id = ${existing.id} and revoked_at is null`,
      );
    }
  }

  /** Every user of one identity provider, ordered for stable pagination by the caller. */
  list(org: string, provider: string): Promise<DirectoryUser[]> {
    const source = providerName(provider);
    return this.#db.within(org, async (db) => {
      const rows = await db
        .select()
        .from(users)
        .where(eq(users.provider, source))
        .orderBy(users.login);
      return rows.map(shape);
    });
  }

  /** One user, only when it belongs to the provider the connector is authoritative for. */
  async get(org: string, provider: string, id: string): Promise<DirectoryUser | undefined> {
    const source = providerName(provider);
    if (!UUID.test(id)) return undefined;
    return this.#db.within(org, async (db) => {
      const [row] = await db
        .select()
        .from(users)
        .where(and(eq(users.id, id), eq(users.provider, source)));
      return row === undefined ? undefined : shape(row);
    });
  }

  /**
   * Creates a member for the provider. The external id is immutable and is
   * the correlation key; the sign-in name is unique within the provider as a
   * matter of operational sanity, even though sign-in always correlates by id.
   */
  async create(org: string, provider: string, input: DirectoryCreate): Promise<DirectoryUser> {
    const source = providerName(provider);
    const externalId = clean("external id", input.externalId);
    const login = clean("sign-in name", input.login);
    const name = clean("display name", input.name);
    // "" is the empty department, not an invalid one.
    const department =
      input.department === undefined || input.department.trim() === ""
        ? ""
        : clean("department", input.department, 100);
    return this.#db.within(org, async (db) => {
      await this.#checkDuplicateLogin(db, source, login);
      const [known] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.provider, source), eq(users.externalId, externalId)));
      if (known !== undefined) {
        throw new DirectoryError(
          "duplicate_external_id",
          "that external id is already provisioned",
        );
      }
      if (input.active !== false) await this.admission?.assertAdmissible(db, org);
      try {
        const [created] = await db
          .insert(users)
          .values({
            orgId: org,
            provider: source,
            externalId,
            login,
            name,
            department,
            role: "member",
            status: input.active === false ? "disabled" : "active",
          })
          .returning();
        if (created === undefined) throw new Error("user was not created");
        return shape(created);
      } catch (error) {
        if (uniqueViolation(error)) {
          throw new DirectoryError(
            "duplicate_external_id",
            "that external id is already provisioned",
          );
        }
        throw error;
      }
    });
  }

  /**
   * Updates what a directory may own: names and whether the person is active.
   * Roles are never changed here. Disabling revokes live sessions in the same
   * transaction, so deprovisioning takes effect immediately.
   */
  async update(
    org: string,
    provider: string,
    id: string,
    change: DirectoryChange,
  ): Promise<DirectoryUser | undefined> {
    const source = providerName(provider);
    if (!UUID.test(id)) return undefined;
    const login = change.login === undefined ? undefined : clean("sign-in name", change.login);
    const name = change.name === undefined ? undefined : clean("display name", change.name);
    const department =
      change.department === undefined
        ? undefined
        : change.department.trim() === ""
          ? ""
          : clean("department", change.department, 100);
    return this.#db.within(org, async (db) => {
      const [existing] = await db
        .select()
        .from(users)
        .where(and(eq(users.id, id), eq(users.provider, source)));
      if (existing === undefined) return undefined;
      if (login !== undefined && login.toLowerCase() !== existing.login.toLowerCase()) {
        await this.#checkDuplicateLogin(db, source, login, id);
      }
      if (login !== undefined) {
        await db.execute(sql`update users set login = ${login} where id = ${id}`);
      }
      if (name !== undefined) {
        await db.execute(sql`update users set name = ${name} where id = ${id}`);
      }
      if (department !== undefined) {
        await db.execute(sql`update users set department = ${department} where id = ${id}`);
      }
      if (change.active === true && existing.status !== "active") {
        await this.admission?.assertAdmissible(db, org);
      }
      if (change.active !== undefined) {
        const status = change.active ? "active" : "disabled";
        await db.execute(sql`update users set status = ${status} where id = ${id}`);
        if (!change.active) {
          await db.execute(
            sql`update sessions set revoked_at = now() where user_id = ${id} and revoked_at is null`,
          );
        }
      }
      const [updated] = await db.select().from(users).where(eq(users.id, id));
      return updated === undefined ? undefined : shape(updated);
    });
  }

  async #checkDuplicateLogin(
    db: Scoped,
    provider: string,
    login: string,
    except?: string,
  ): Promise<void> {
    const conditions = [
      eq(users.provider, provider),
      sql`lower(${users.login}) = ${login.toLowerCase()}`,
      ...(except === undefined ? [] : [ne(users.id, except)]),
    ];
    const [duplicate] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(...conditions));
    if (duplicate !== undefined) {
      throw new DirectoryError("duplicate_login", "that sign-in name is already provisioned");
    }
  }
}
