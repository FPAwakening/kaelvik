import type { Project, ProjectRole } from "@kaelvik/protocol";
import { and, eq, sql } from "drizzle-orm";
import { roleCapabilities } from "./capabilities.js";
import type { Database, Scoped } from "./database.js";
import { projectMembers, projects, users } from "./schema.js";

/** Why a change to a project was not made, with a code the console words in its own language. */
export class ProjectError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const KEY = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9._-]+$/;
const ROLES: readonly ProjectRole[] = ["maintainer", "developer", "reader"];

/** The repository a project is, in the one form used to compare: `owner/name`, lowercase, no `.git`. */
export function projectKey(text: string): string | undefined {
  const key = text
    .trim()
    .toLowerCase()
    .replace(/\.git$/, "");
  return KEY.test(key) && key.length <= 200 ? key : undefined;
}

/**
 * Projects and who may do what in them. A project is a repository on the
 * code host; a person's role in it decides what the agent may do for them
 * there. A repository nobody has registered is not restricted by this.
 */
export class ProjectsService {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  list(org: string): Promise<Project[]> {
    return this.#db.within(org, async (db) => {
      const rows = await db.select().from(projects).orderBy(projects.key);
      const members = await db
        .select({
          projectId: projectMembers.projectId,
          userId: projectMembers.userId,
          role: projectMembers.role,
          login: users.login,
          name: users.name,
        })
        .from(projectMembers)
        .innerJoin(users, eq(users.id, projectMembers.userId))
        .orderBy(users.login);
      return rows.map((row) => ({
        id: row.id,
        key: row.key,
        name: row.name,
        restricted: row.restricted,
        submitApproval: row.submitApproval,
        dailyTokens: row.dailyTokens ?? 0,
        members: members
          .filter((member) => member.projectId === row.id)
          .map((member) => ({
            userId: member.userId,
            login: member.login,
            name: member.name,
            role: member.role as ProjectRole,
          })),
      }));
    });
  }

  async create(
    org: string,
    key: string,
    name: string,
    restricted = false,
    submitApproval = false,
  ): Promise<string> {
    const normal = projectKey(key);
    if (normal === undefined) {
      throw new ProjectError("invalid_key", "A project is named by its repository: owner/name.");
    }
    return this.#db.within(org, async (db) => {
      const [existing] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.key, normal));
      if (existing !== undefined) {
        throw new ProjectError("exists", "That repository is already a project.");
      }
      const [created] = await db
        .insert(projects)
        .values({
          orgId: org,
          key: normal,
          name: name.trim().slice(0, 100) || normal,
          restricted,
          submitApproval,
        })
        .returning({ id: projects.id });
      if (created === undefined) throw new Error("project was not created");
      return created.id;
    });
  }

  /** Marks the project restricted or open again; returns its key for the record. */
  async setRestricted(org: string, id: string, restricted: boolean): Promise<string> {
    return this.#db.within(org, async (db) => {
      const project = await this.#find(db, id);
      await db.execute(sql`update projects set restricted = ${restricted} where id = ${id}`);
      return project.key;
    });
  }

  /** Marks the project as needing another member's go-ahead to submit, or not. */
  async setSubmitApproval(org: string, id: string, submitApproval: boolean): Promise<string> {
    return this.#db.within(org, async (db) => {
      const project = await this.#find(db, id);
      await db.execute(
        sql`update projects set submit_approval = ${submitApproval} where id = ${id}`,
      );
      return project.key;
    });
  }

  /** Sets the whole project's daily token budget; 0 lifts the cap (FR-MG-05). */
  async setDailyTokens(org: string, id: string, dailyTokens: number): Promise<string> {
    return this.#db.within(org, async (db) => {
      const project = await this.#find(db, id);
      await db.execute(
        sql`update projects set daily_tokens = ${dailyTokens === 0 ? null : dailyTokens} where id = ${id}`,
      );
      return project.key;
    });
  }

  /** Whether the repository `key` is a restricted project; unregistered ones are not. */
  async isRestricted(org: string, key: string): Promise<boolean> {
    const normal = projectKey(key);
    if (normal === undefined) return false;
    return this.#db.within(org, async (db) => {
      const [row] = await db
        .select({ restricted: projects.restricted })
        .from(projects)
        .where(eq(projects.key, normal));
      return row?.restricted === true;
    });
  }

  /** Whether submitting for review in the repository `key` waits for another member's go-ahead. */
  async needsApproval(org: string, key: string): Promise<boolean> {
    const normal = projectKey(key);
    if (normal === undefined) return false;
    return this.#db.within(org, async (db) => {
      const [row] = await db
        .select({ submitApproval: projects.submitApproval })
        .from(projects)
        .where(eq(projects.key, normal));
      return row?.submitApproval === true;
    });
  }

  /** Removes the project and its memberships. The repository goes back to being unrestricted. */
  async remove(org: string, id: string): Promise<string> {
    return this.#db.within(org, async (db) => {
      const project = await this.#find(db, id);
      await db.delete(projectMembers).where(eq(projectMembers.projectId, id));
      await db.delete(projects).where(eq(projects.id, id));
      return project.key;
    });
  }

  /** Gives a person a role in a project, or with `undefined` takes them out of it. */
  async setMember(
    org: string,
    id: string,
    userId: string,
    role: ProjectRole | undefined,
  ): Promise<{ key: string; login: string }> {
    if (role !== undefined && !ROLES.includes(role)) {
      throw new ProjectError("invalid_role", "That is not a project role.");
    }
    return this.#db.within(org, async (db) => {
      const project = await this.#find(db, id);
      const [user] = /^[0-9a-f-]{36}$/.test(userId)
        ? await db.select({ login: users.login }).from(users).where(eq(users.id, userId))
        : [];
      if (user === undefined) {
        throw new ProjectError("no_such_member", "No such member.");
      }
      await db
        .delete(projectMembers)
        .where(and(eq(projectMembers.projectId, id), eq(projectMembers.userId, userId)));
      if (role !== undefined) {
        await db.insert(projectMembers).values({ orgId: org, projectId: id, userId, role });
      }
      return { key: project.key, login: user.login };
    });
  }

  async #find(
    db: Parameters<Parameters<Database["within"]>[1]>[0],
    id: string,
  ): Promise<{ key: string }> {
    const [project] = /^[0-9a-f-]{36}$/.test(id)
      ? await db.select({ key: projects.key }).from(projects).where(eq(projects.id, id))
      : [];
    if (project === undefined) {
      throw new ProjectError("no_such_project", "No such project.");
    }
    return project;
  }

  /**
   * What a person may do in the repository `key`: their role there, "none"
   * when it is a project they are not in, or `undefined` when nobody has
   * registered it as a project. Organization administrators maintain every project.
   */
  async roleIn(
    org: string,
    key: string,
    user: { id: string; role: "admin" | "member"; capabilities?: readonly string[] },
  ): Promise<{ key: string; name: string; role: ProjectRole | "none" } | undefined> {
    return this.#db.within(org, (db) => this.roleInScope(db, key, user));
  }

  async roleInScope(
    db: Scoped,
    key: string,
    user: { id: string; role: "admin" | "member"; capabilities?: readonly string[] },
  ): Promise<{ key: string; name: string; role: ProjectRole | "none" } | undefined> {
    const normal = projectKey(key);
    if (normal === undefined) return undefined;
    const [project] = await db.select().from(projects).where(eq(projects.key, normal));
    if (project === undefined) return undefined;
    const capabilities = user.capabilities ?? roleCapabilities(user.role);
    if (capabilities.includes("projects.manage")) {
      return { key: normal, name: project.name, role: "maintainer" };
    }
    const [member] = await db
      .select({ role: projectMembers.role })
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, user.id)));
    return {
      key: normal,
      name: project.name,
      role: (member?.role as ProjectRole | undefined) ?? "none",
    };
  }

  /** How many projects there are, for the overview. */
  count(org: string): Promise<number> {
    return this.#db.within(org, async (db) => {
      const result = (await db.execute(
        sql`select count(*)::int as count from projects`,
      )) as unknown as {
        rows: { count: number }[];
      };
      return result.rows[0]?.count ?? 0;
    });
  }
}
