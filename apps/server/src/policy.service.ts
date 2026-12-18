import type {
  ExtensionPolicy,
  Gate,
  NetworkPolicy,
  PermissionPolicy,
  PolicyBundle,
  PolicyDlp,
  PolicyVersion,
  Procedure,
  SignedBundle,
} from "@kaelvik/protocol";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { Config } from "./config.js";
import type { Database } from "./database.js";
import { organizations, orgRoles, policyVersions, userGrants, users } from "./schema.js";
import type { Signer } from "./signing.js";

const DAY = 86_400_000;

/** What an administrator publishes: the procedures and, optionally, where commands may connect. */
export interface PolicyContent {
  procedures: Procedure[];
  network?: NetworkPolicy;
  gates?: Gate[];
  /**
   * The executable half of the standards (FR-CS-02): checks that ride every
   * layer's written rules and are compiled into the issued bundle's `gates`
   * on top of the explicit ones — a lower layer may add a check, never drop
   * a higher layer's.
   */
  checks?: Gate[];
  standards?: string;
  /** The external (MCP) servers the organization allows its desktops to run. */
  mcpServers?: { name: string; command: string; identity?: "user" }[];
  hooks?: {
    event:
      | "before_tool"
      | "after_tool"
      | "stop"
      | "prompt"
      | "session_start"
      | "pre_compact"
      | "subagent_stop";
    match?: string;
    command: string;
  }[];
  /** The extension market: switched off, pointed at the organization's own mirror, or narrowed to some kinds. */
  extensions?: ExtensionPolicy;
  /** Permission rules and protected paths every desktop applies; lower layers can only tighten them. */
  permissions?: PermissionPolicy;
  /**
   * The middle layer of the standards tree (FR-CS-01): rules each department
   * adds on top of the organization's, and the department's own budget
   * (FR-MG-05). Members get their department's layer by their member record.
   */
  departments?: Record<string, { standards?: string; dailyTokens?: number; checks?: Gate[] }>;
  /** When true, only devices that proved their key at sign-in may open a session (ADR 0024). */
  requireBoundDevices?: boolean;
  /** When true, desktops upload the verified replay stream of this project's conversations (ADR 0027). Default off: local-first. */
  recordSessions?: boolean;
  /** The outbound-masking rule desktops apply; while set it overrides or joins each person's own setting. */
  dlp?: PolicyDlp;
  /**
   * Whether browser pages face the network rules, per dimension — pinned
   * either way or left to the person's own setting. Absent means enforced,
   * which is what pages always were.
   */
  browserNetwork?: {
    agent?: "enforced" | "open" | "member";
    human?: "enforced" | "open" | "member";
  };
  /**
   * Per-project rules, keyed by `owner/name`. Where a field is present for
   * the repository a bundle is issued to, it replaces the organization's
   * field of the same name; where it is absent the organization's applies.
   */
  projects?: Record<string, ProjectRules>;
}

/** The fields of a policy a single project may override. */
export type ProjectRules = Partial<
  Pick<
    PolicyContent,
    | "procedures"
    | "network"
    | "gates"
    | "checks"
    | "standards"
    | "mcpServers"
    | "hooks"
    | "permissions"
    | "recordSessions"
    | "dlp"
    | "browserNetwork"
  >
>;

/** Reads stored content. Versions published before the network rules existed hold the procedures alone. */
function read(content: string): PolicyContent {
  const parsed = JSON.parse(content) as Procedure[] | PolicyContent;
  return Array.isArray(parsed) ? { procedures: parsed } : parsed;
}

/** Someone else published while this change was being prepared. */
export class StalePolicy extends Error {
  readonly current: number;

  constructor(current: number) {
    super(`Version ${current} has been published since this change was started.`);
    this.current = current;
  }
}

/** Publishes an organization's policy and delivers it, signed, to its desktops. */
export class PolicyService {
  readonly #db: Database;
  readonly #signer: Signer;
  readonly #validity: number;

  constructor(db: Database, signer: Signer, config: Pick<Config, "bundleValidityDays">) {
    this.#db = db;
    this.#signer = signer;
    this.#validity = config.bundleValidityDays * DAY;
  }

  /**
   * Stores `policy` as the organization's next policy version and returns
   * its number. With `basedOn`, refuses if someone else has published since
   * that version, so one administrator's work does not silently replace another's.
   */
  publish(
    org: string,
    policy: PolicyContent,
    publishedBy: string,
    basedOn?: number,
  ): Promise<number> {
    return this.#db.within(org, async (db) => {
      const [latest] = await db
        .select({ version: policyVersions.version })
        .from(policyVersions)
        .orderBy(desc(policyVersions.version))
        .limit(1);
      const current = latest?.version ?? 0;
      if (basedOn !== undefined && basedOn !== current) {
        throw new StalePolicy(current);
      }
      // Two publications racing for the same number: the unique constraint lets only one through.
      await db.insert(policyVersions).values({
        orgId: org,
        version: current + 1,
        content: JSON.stringify(policy),
        publishedBy,
      });
      return current + 1;
    });
  }

  /** Protected-path patterns in force for one repository, including a project override (used when the control plane itself packs runner work). */
  protectedPatterns(org: string, repository: string): Promise<string[]> {
    return this.#db.within(org, async (db) => {
      const [latest] = await db
        .select({ content: policyVersions.content })
        .from(policyVersions)
        .orderBy(desc(policyVersions.version))
        .limit(1);
      if (latest === undefined) return [];
      const content = read(latest.content);
      const permissions = content.projects?.[repository]?.permissions ?? content.permissions;
      return (permissions?.protectedPaths ?? []).map((path) => path.pattern);
    });
  }

  /**
   * Every destination the organization calls its own: the network allowlist
   * and each project override's. Outbound checks mask these names before a
   * relayed request reaches a model (FR-SE-02).
   */
  networkNames(org: string): Promise<string[]> {
    return this.#db.within(org, async (db) => {
      const [latest] = await db
        .select({ content: policyVersions.content })
        .from(policyVersions)
        .orderBy(desc(policyVersions.version))
        .limit(1);
      if (latest === undefined) return [];
      const content = read(latest.content);
      return [
        ...(content.network?.allow ?? []),
        ...Object.values(content.projects ?? {}).flatMap((rules) => rules.network?.allow ?? []),
      ];
    });
  }

  /** Each named department's daily token budget, from the current policy (FR-MG-05). */
  departmentBudgets(org: string): Promise<Record<string, number>> {
    return this.#db.within(org, async (db) => {
      const [latest] = await db
        .select({ content: policyVersions.content })
        .from(policyVersions)
        .orderBy(desc(policyVersions.version))
        .limit(1);
      if (latest === undefined) return {};
      const content = read(latest.content);
      return Object.fromEntries(
        Object.entries(content.departments ?? {}).flatMap(([name, rules]) =>
          typeof rules.dailyTokens === "number" && rules.dailyTokens > 0
            ? [[name, rules.dailyTokens]]
            : [],
        ),
      );
    });
  }

  /**
   * The connectors the current policy vouches for: every `mcpServers` entry —
   * organization-level or a project override — that carries `identity: "user"`.
   * Connector tokens are only minted for these (ADR 0082).
   */
  connectorServers(org: string): Promise<{ name: string; command: string }[]> {
    return this.#db.within(org, async (db) => {
      const [latest] = await db
        .select({ content: policyVersions.content })
        .from(policyVersions)
        .orderBy(desc(policyVersions.version))
        .limit(1);
      if (latest === undefined) return [];
      const content = read(latest.content);
      const declared = [
        ...(content.mcpServers ?? []),
        ...Object.values(content.projects ?? {}).flatMap((rules) => rules.mcpServers ?? []),
      ];
      return declared
        .filter((server) => server.identity === "user")
        .map(({ name, command }) => ({ name, command }));
    });
  }

  /** Published versions, newest first. */
  versions(org: string, limit = 50): Promise<PolicyVersion[]> {
    return this.#db.within(org, async (db) => {
      const rows = await db
        .select()
        .from(policyVersions)
        .orderBy(desc(policyVersions.version))
        .limit(Math.min(Math.max(1, limit), 200));
      return rows.map((row) => ({
        version: row.version,
        publishedBy: row.publishedBy,
        publishedAt: row.createdAt.getTime(),
        ...read(row.content),
      }));
    });
  }

  /**
   * The organization's current policy, signed for delivery, with a tag that
   * changes when the content or its validity window does. Signing happens at
   * delivery so that expiry measures how long a desktop has been out of
   * contact, not how old the policy is.
   */
  current(
    org: string,
    now: number,
    scope: Pick<PolicyBundle, "repository" | "project"> & { department?: string } = {},
  ): Promise<{ tag: string; signed: () => SignedBundle } | undefined> {
    return this.#db.within(org, async (db) => {
      const [latest] = await db
        .select({ version: policyVersions.version, content: policyVersions.content })
        .from(policyVersions)
        .orderBy(desc(policyVersions.version))
        .limit(1);
      const [organization] = await db
        .select({ slug: organizations.slug })
        .from(organizations)
        .where(eq(organizations.id, org));
      if (latest === undefined || organization === undefined) return undefined;
      // Who can approve what the bundle's refusals block (FR-AC-11): directory
      // administrators plus members whose live grants carry approvals.decide.
      const named = new Set<string>();
      const deciders = await db
        .select({ login: users.login })
        .from(users)
        .where(and(eq(users.status, "active"), eq(users.role, "admin")));
      for (const row of deciders) named.add(row.login);
      const granted = await db
        .select({ login: users.login, capabilities: orgRoles.capabilities })
        .from(userGrants)
        .innerJoin(orgRoles, eq(orgRoles.id, userGrants.roleId))
        .innerJoin(users, eq(users.id, userGrants.userId))
        .where(
          and(
            eq(users.status, "active"),
            isNull(userGrants.revokedAt),
            or(isNull(userGrants.expiresAt), sql`${userGrants.expiresAt} > now()`),
          ),
        );
      for (const row of granted) {
        if (row.capabilities.includes("approvals.decide")) named.add(row.login);
      }
      const approvers = [...named].sort().slice(0, 10);
      // Issued on the day boundary so every request within a day yields the same bytes and tag.
      const issuedAt = now - (now % DAY);
      return {
        // The repository and the person's role are part of what is signed, so they are part of the tag.
        // The department names a standards layer, so it is part of the tag.
        tag: `"v${latest.version}-${issuedAt / DAY}-${scope.repository ?? ""}-${scope.project?.role ?? ""}-${scope.department ?? ""}"`,
        signed: () => {
          const content = read(latest.content);
          const rules =
            scope.repository === undefined ? undefined : content.projects?.[scope.repository];
          // Device admission is enforced here at sign-in; desktops never act on it, so it stays out of the bundle.
          // So do departments: the bundle carries the member's own composed standards, never the other departments'.
          const {
            projects: _projects,
            departments: _departments,
            requireBoundDevices: _requireBound,
            gates: orgGates,
            checks: orgChecks,
            ...base
          } = content;
          // Standards compose, they do not override (FR-CS-01): the
          // organization's first, then the member's department's, then the
          // project's — a lower layer can only add rules, never drop one.
          const {
            standards: projectStandards,
            gates: projectGates,
            checks: projectChecks,
            ...projectRest
          } = rules ?? {};
          // The member's department picks a layer, never enters the bundle itself.
          const { department, ...scopeRest } = scope;
          const standards = [
            base.standards,
            department === undefined || department === ""
              ? undefined
              : content.departments?.[department]?.standards,
            projectStandards,
          ]
            .filter((layer) => typeof layer === "string" && layer.trim() !== "")
            .join("\n\n");
          // The checks are the standards' executable half (FR-CS-02): they
          // compose like the text — explicit gates first (the project's list
          // replaces the organization's, as before), then every applicable
          // layer's checks. Publishing keeps the total within the core's
          // twenty-gate cap; the slice is the defensive half of that promise.
          const gates = [
            ...(projectGates ?? orgGates ?? []),
            ...(orgChecks ?? []),
            ...(department === undefined || department === ""
              ? []
              : (content.departments?.[department]?.checks ?? [])),
            ...(projectChecks ?? []),
          ].slice(0, 20);
          const bundle: PolicyBundle = {
            version: latest.version,
            org: organization.slug,
            issuedAt,
            expiresAt: issuedAt + DAY + this.#validity,
            ...base,
            ...(gates.length === 0 ? {} : { gates }),
            ...(standards === "" ? {} : { standards }),
            ...projectRest,
            ...scopeRest,
            ...(approvers.length === 0 ? {} : { approvers }),
          };
          const text = JSON.stringify(bundle);
          return { bundle: text, signature: this.#signer.sign(text) };
        },
      };
    });
  }
}
