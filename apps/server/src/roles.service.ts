import { and, desc, eq, isNull, or, type SQL, sql } from "drizzle-orm";
import { ALL_CAPABILITIES, type Capability, roleCapabilities } from "./capabilities.js";
import type { Database } from "./database.js";
import { orgRoles, userGrants, users } from "./schema.js";

/** A named bundle of capabilities the organization defined (ADR 0081). */
export interface OrgRole {
  id: string;
  name: string;
  /** What it derived from at definition time: a directory role or another role's name. */
  basedOn: string;
  capabilities: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** A role attached to a member — the grant record, including revoked ones. */
export interface RoleGrant {
  id: string;
  userId: string;
  login: string;
  roleId: string;
  roleName: string;
  /** Null for a standing grant. */
  expiresAt: string | null;
  note: string;
  grantedBy: string;
  createdAt: string;
  revokedAt: string | null;
  /** Whether it contributes capabilities right now. */
  active: boolean;
}

export class RoleError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Duty separation (FR-AC-09): the three administrative duties must not meet
 * on one member through grants. `console.read` and `agent.use` belong to
 * none — they carry no exclusive duty. A role definition may still cross
 * the lines; the grant is where the rule bites.
 */
const DUTIES: { name: string; capabilities: readonly Capability[] }[] = [
  {
    name: "administration",
    capabilities: ["members.manage", "projects.manage", "runner.manage", "models.manage"],
  },
  { name: "security", capabilities: ["policy.manage", "approvals.decide"] },
  { name: "audit", capabilities: ["audit.read", "replay.read"] },
];

/** The exclusive duties a capability set touches. */
function dutiesOf(capabilities: Iterable<string>): Set<string> {
  const held = new Set(capabilities);
  return new Set(
    DUTIES.filter((duty) => duty.capabilities.some((name) => held.has(name))).map(
      (duty) => duty.name,
    ),
  );
}

type RoleRow = typeof orgRoles.$inferSelect;
type GrantRow = typeof userGrants.$inferSelect;

const NAME = /^[^\s].{0,63}$/;
const UUID = /^[0-9a-f-]{36}$/;

function shapeRole(row: RoleRow): OrgRole {
  return {
    id: row.id,
    name: row.name,
    basedOn: row.basedOn,
    capabilities: [...row.capabilities],
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function shapeGrant(
  row: {
    id: string;
    userId: string;
    login: string;
    roleId: string;
    roleName: string;
    expiresAt: Date | null;
    note: string;
    grantedBy: string;
    createdAt: Date;
    revokedAt: Date | null;
  },
  now: Date,
): RoleGrant {
  const active =
    row.revokedAt === null && (row.expiresAt === null || row.expiresAt.getTime() > now.getTime());
  return {
    id: row.id,
    userId: row.userId,
    login: row.login,
    roleId: row.roleId,
    roleName: row.roleName,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    note: row.note,
    grantedBy: row.grantedBy,
    createdAt: row.createdAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    active,
  };
}

function validCapabilities(given: unknown): Capability[] {
  if (!Array.isArray(given)) {
    throw new RoleError("invalid_capabilities", "capabilities must be a list of names.");
  }
  const set = new Set<Capability>();
  for (const name of given) {
    if (typeof name !== "string" || !(ALL_CAPABILITIES as readonly string[]).includes(name)) {
      throw new RoleError("invalid_capabilities", `Unknown capability: ${String(name)}.`);
    }
    set.add(name as Capability);
  }
  return [...set];
}

function returned<T>(result: unknown): T[] {
  return ((result as { rows?: T[] }).rows ?? []) as T[];
}

/** The real driver error sits in `cause` under the query wrapper. */
function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    return `${error.message} ${cause instanceof Error ? cause.message : ""}`;
  }
  return String(error);
}

/**
 * The custom-role model's storage side (ADR 0081): role definitions are
 * named bundles of capabilities, flattened at definition time; grants attach
 * a role to a member and are evaluated on every session lookup, so an
 * expiring grant lapses without the session dying. Server plugins reach
 * this through the `roles` contract token.
 */
export class RolesService {
  constructor(private readonly db: Database) {}

  /** Every role the organization defined, name order. */
  async roles(org: string): Promise<OrgRole[]> {
    return this.db.within(org, async (db) => {
      const rows = await db.select().from(orgRoles).orderBy(orgRoles.name);
      return rows.map(shapeRole);
    });
  }

  /**
   * Defines a role. `basedOn` may name a directory role ("admin"/"member") or
   * an existing role's name or id: its package unfolds into the new role's
   * list at creation, which is the only inheritance there is.
   */
  async createRole(
    org: string,
    input: { name: string; basedOn?: string; capabilities?: string[] },
    actor: string,
  ): Promise<OrgRole> {
    const name = (input.name ?? "").trim();
    if (!NAME.test(name)) {
      throw new RoleError("invalid_name", "A role needs a name up to 64 characters.");
    }
    return this.db.within(org, async (db) => {
      const base = new Set<Capability>();
      const basedOn = (input.basedOn ?? "").trim();
      if (basedOn !== "") {
        if (basedOn === "admin" || basedOn === "member") {
          for (const cap of roleCapabilities(basedOn)) base.add(cap);
        } else {
          const [parent] = await db
            .select()
            .from(orgRoles)
            .where(
              UUID.test(basedOn)
                ? or(eq(orgRoles.name, basedOn), eq(orgRoles.id, basedOn))
                : eq(orgRoles.name, basedOn),
            );
          if (parent === undefined) {
            throw new RoleError("unknown_base", `No such role to derive from: ${basedOn}.`);
          }
          for (const cap of parent.capabilities) base.add(cap as Capability);
        }
      }
      for (const cap of validCapabilities(input.capabilities ?? [])) base.add(cap);
      try {
        const rows = await db
          .insert(orgRoles)
          .values({ orgId: org, name, basedOn, capabilities: [...base], createdBy: actor })
          .returning();
        return shapeRole(rows[0] as RoleRow);
      } catch (error) {
        if (/org_roles_name|duplicate key/.test(errorText(error))) {
          throw new RoleError("role_exists", `A role named ${name} already exists.`);
        }
        throw error;
      }
    });
  }

  /** Renames a role or replaces its capability set outright. */
  async updateRole(
    org: string,
    id: string,
    patch: { name?: string; capabilities?: string[] },
  ): Promise<OrgRole | undefined> {
    const sets: SQL[] = [sql`updated_at = now()`];
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!NAME.test(name)) {
        throw new RoleError("invalid_name", "A role needs a name up to 64 characters.");
      }
      sets.push(sql`name = ${name}`);
    }
    if (patch.capabilities !== undefined) {
      const caps = validCapabilities(patch.capabilities);
      sets.push(
        sql`capabilities = ARRAY[${sql.join(
          caps.map((cap) => sql`${cap}`),
          sql`, `,
        )}]::text[]`,
      );
    }
    return this.db.within(org, async (db) => {
      try {
        await db.execute(sql`update org_roles set ${sql.join(sets, sql`, `)} where id = ${id}`);
      } catch (error) {
        if (/org_roles_name|duplicate key/.test(errorText(error))) {
          throw new RoleError("role_exists", `A role named ${patch.name} already exists.`);
        }
        throw error;
      }
      const [row] = await db.select().from(orgRoles).where(eq(orgRoles.id, id));
      return row === undefined ? undefined : shapeRole(row);
    });
  }

  /**
   * Deletes a role; its grants go with it — the capability source must not
   * outlive the definition. Returns false when the role is not there.
   */
  async deleteRole(org: string, id: string): Promise<boolean> {
    return this.db.within(org, async (db) => {
      const removed = await db.delete(orgRoles).where(eq(orgRoles.id, id)).returning();
      return removed.length > 0;
    });
  }

  /** The organization's grant records, live and revoked, newest first. */
  async grants(org: string): Promise<RoleGrant[]> {
    return this.db.within(org, async (db) => {
      const rows = await db
        .select({
          id: userGrants.id,
          userId: userGrants.userId,
          login: users.login,
          roleId: userGrants.roleId,
          roleName: orgRoles.name,
          expiresAt: userGrants.expiresAt,
          note: userGrants.note,
          grantedBy: userGrants.grantedBy,
          createdAt: userGrants.createdAt,
          revokedAt: userGrants.revokedAt,
        })
        .from(userGrants)
        .innerJoin(users, eq(users.id, userGrants.userId))
        .innerJoin(orgRoles, eq(orgRoles.id, userGrants.roleId))
        .orderBy(desc(userGrants.createdAt));
      const now = new Date();
      return rows.map((row) => shapeGrant(row, now));
    });
  }

  /**
   * Attaches a role to a member — a standing grant while `expiresAt` is
   * absent, temporary elevation while it is set. `user` may be a member id
   * or login; the member must be active.
   */
  async grant(
    org: string,
    input: { user: string; roleId: string; expiresAt?: string | number; note?: string },
    actor: string,
  ): Promise<RoleGrant> {
    const expires = input.expiresAt === undefined ? null : new Date(input.expiresAt);
    if (expires !== null && (Number.isNaN(expires.getTime()) || expires.getTime() <= Date.now())) {
      throw new RoleError("invalid_expiry", "A grant's expiry must be in the future.");
    }
    return this.db.within(org, async (db) => {
      const wanted = input.user.trim();
      const [member] = await db
        .select()
        .from(users)
        .where(
          and(
            eq(users.status, "active"),
            UUID.test(wanted)
              ? or(eq(users.id, wanted), eq(users.login, wanted))
              : eq(users.login, wanted),
          ),
        );
      if (member === undefined) {
        throw new RoleError("no_such_member", `No active member: ${wanted}.`);
      }
      const [role] = await db.select().from(orgRoles).where(eq(orgRoles.id, input.roleId));
      if (role === undefined) {
        throw new RoleError("no_such_role", "No such role in this organization.");
      }
      const [held] = await db
        .select()
        .from(userGrants)
        .where(
          and(
            eq(userGrants.userId, member.id),
            eq(userGrants.roleId, role.id),
            isNull(userGrants.revokedAt),
            or(isNull(userGrants.expiresAt), sql`${userGrants.expiresAt} > now()`),
          ),
        );
      if (held !== undefined) {
        throw new RoleError("already_granted", `${member.login} already holds ${role.name}.`);
      }
      // Duty separation: the member's live grants together with this role
      // must stay inside one exclusive duty.
      const live = await db
        .select({ capabilities: orgRoles.capabilities })
        .from(userGrants)
        .innerJoin(orgRoles, eq(orgRoles.id, userGrants.roleId))
        .where(
          and(
            eq(userGrants.userId, member.id),
            isNull(userGrants.revokedAt),
            or(isNull(userGrants.expiresAt), sql`${userGrants.expiresAt} > now()`),
          ),
        );
      const duties = dutiesOf([...live.flatMap((row) => row.capabilities), ...role.capabilities]);
      if (duties.size > 1) {
        throw new RoleError(
          "duty_conflict",
          `${member.login} would hold ${[...duties].join(" and ")}; those duties are exclusive.`,
        );
      }
      const rows = await db
        .insert(userGrants)
        .values({
          orgId: org,
          userId: member.id,
          roleId: role.id,
          expiresAt: expires,
          note: (input.note ?? "").slice(0, 200),
          grantedBy: actor,
        })
        .returning();
      const row = rows[0] as GrantRow;
      return shapeGrant({ ...row, login: member.login, roleName: role.name }, new Date());
    });
  }

  /** Stamps a grant revoked. Returns false when it was not live. */
  async revoke(org: string, grantId: string): Promise<boolean> {
    return this.db.within(org, async (db) => {
      const rows = returned<{ id: string }>(
        await db.execute(
          sql`update user_grants set revoked_at = now()
              where id = ${grantId} and revoked_at is null returning id`,
        ),
      );
      return rows.length > 0;
    });
  }
}
