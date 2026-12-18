import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Database } from "./database.js";
import { DirectoryError, DirectoryService } from "./directory.js";
import { sessions } from "./schema.js";

describe("the directory contract behind external provisioning", () => {
  let database: Database;
  let directory: DirectoryService;

  beforeAll(async () => {
    database = await Database.open({ databaseUrl: undefined, dataDir: undefined });
    directory = new DirectoryService(database);
  }, 30000);
  afterAll(() => database.close());

  it("creates, lists and reads a provisioned user without touching another provider", async () => {
    const org = database.defaultOrg;
    const created = await directory.create(org, "oidc", {
      externalId: "idp-sub-1",
      login: "Ada.Lovelace@example.test",
      name: "Ada Lovelace",
    });

    expect(created.role).toBe("member");
    expect(created.status).toBe("active");
    await expect(directory.get(org, "oidc", created.id)).resolves.toMatchObject({
      externalId: "idp-sub-1",
      login: "Ada.Lovelace@example.test",
    });
    await expect(directory.get(org, "github", created.id)).resolves.toBeUndefined();
    await expect(directory.list(org, "oidc")).resolves.toEqual([
      expect.objectContaining({ externalId: "idp-sub-1" }),
    ]);
  });

  it("refuses duplicate external ids and duplicate sign-in names in the same provider", async () => {
    const org = database.defaultOrg;
    await expect(
      directory.create(org, "oidc", {
        externalId: "idp-sub-1",
        login: "someone-else@example.test",
        name: "Someone Else",
      }),
    ).rejects.toMatchObject({ code: "duplicate_external_id" });
    await expect(
      directory.create(org, "oidc", {
        externalId: "idp-sub-2",
        login: "ada.lovelace@example.test",
        name: "Another Ada",
      }),
    ).rejects.toMatchObject({ code: "duplicate_login" });
  });

  it("updates names and sign-in names, keeping the role and external id stable", async () => {
    const org = database.defaultOrg;
    const [created] = await directory.list(org, "oidc");
    if (created === undefined) throw new Error("fixture missing");
    const updated = await directory.update(org, "oidc", created.id, {
      login: "ada@example.test",
      name: "Countess Lovelace",
    });
    expect(updated).toMatchObject({
      id: created.id,
      externalId: "idp-sub-1",
      login: "ada@example.test",
      name: "Countess Lovelace",
      role: "member",
    });
  });

  it("disabling revokes the user's live sessions", async () => {
    const org = database.defaultOrg;
    const created = await directory.create(org, "oidc", {
      externalId: "idp-sub-3",
      login: "grace@example.test",
      name: "Grace Hopper",
      active: true,
    });
    await database.within(org, async (db) => {
      await db.insert(sessions).values({
        orgId: org,
        userId: created.id,
        tokenHash: "a".repeat(64),
        expiresAt: new Date(Date.now() + 60_000),
      });
    });

    const disabled = await directory.update(org, "oidc", created.id, { active: false });
    expect(disabled?.status).toBe("disabled");
    const rows = await database.within(org, async (db) => {
      const result = await db.execute(
        sql`select revoked_at from sessions where user_id = ${created.id}`,
      );
      return (Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])) as {
        revoked_at: Date | null;
      }[];
    });
    expect(rows[0]?.revoked_at).not.toBeNull();

    const enabled = await directory.update(org, "oidc", created.id, { active: true });
    expect(enabled?.status).toBe("active");
  });

  it("validates input at the contract boundary", async () => {
    const org = database.defaultOrg;
    for (const input of [
      { externalId: "", login: "x", name: "X" },
      { externalId: "x", login: "", name: "X" },
      { externalId: "x", login: "x", name: "" },
      { externalId: "bad\u0000id", login: "x", name: "X" },
    ]) {
      await expect(directory.create(org, "oidc", input)).rejects.toBeInstanceOf(DirectoryError);
    }
  });

  it("roster reads the whole membership across providers, with last sign-in", async () => {
    const org = database.defaultOrg;
    await directory.create(org, "github", {
      externalId: "gh-1",
      login: "kat@example.test",
      name: "Kat",
    });
    const everyone = await directory.roster(org);
    expect(everyone.some((user) => user.provider === "github")).toBe(true);
    expect(everyone.some((user) => user.provider === "oidc")).toBe(true);
    // The provider-scoped listing the connectors use stays scoped.
    const oidc = await directory.list(org, "oidc");
    expect(oidc.every((user) => user.provider === "oidc")).toBe(true);
    // These members never signed in: null, not absent.
    expect(everyone.every((user) => user.lastLoginAt === null)).toBe(true);
  });

  it("assigns members across organizations and unassigns only that side (ADR 0079)", async () => {
    const org = database.defaultOrg;
    const second = await database.createOrganization("second", "Second Org");
    const member = await directory.create(org, "oidc", {
      externalId: "idp-sub-9",
      login: "multi@example.test",
      name: "Multi Org",
    });

    const orgs = await database.organizations();
    expect(orgs.map((entry) => entry.slug)).toEqual(["default", "second"]);
    await expect(database.orgsForMember("oidc", "idp-sub-9")).resolves.toHaveLength(1);

    // The copy is a second row: same identity, another organization.
    const copy = await directory.assignToOrg(org, member.id, second);
    expect(copy).toMatchObject({ externalId: "idp-sub-9", status: "active" });
    expect(copy?.id).not.toBe(member.id);
    await expect(database.orgsForMember("oidc", "idp-sub-9")).resolves.toHaveLength(2);
    await expect(directory.roster(second)).resolves.toEqual([
      expect.objectContaining({ externalId: "idp-sub-9" }),
    ]);

    // Assigning again mirrors instead of duplicating; the same org is a no-op.
    const again = await directory.assignToOrg(org, member.id, second);
    expect(again?.id).toBe(copy?.id);
    await expect(directory.roster(second)).resolves.toHaveLength(1);
    await expect(directory.assignToOrg(org, member.id, org)).resolves.toBeUndefined();

    // Unassigning disables only that side; the source row stays active.
    const gone = await directory.unassignFromOrg(second, copy?.id ?? "");
    expect(gone?.status).toBe("disabled");
    const stillThere = await directory.get(org, "oidc", member.id);
    expect(stillThere?.status).toBe("active");

    await expect(directory.assignToOrg(org, member.id, randomUUID())).rejects.toMatchObject({
      code: "unknown_org",
    });
    await expect(directory.assignToOrg(org, randomUUID(), second)).resolves.toBeUndefined();
    await expect(directory.unassignFromOrg(org, randomUUID())).resolves.toBeUndefined();
  });
});
