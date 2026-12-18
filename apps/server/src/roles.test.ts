import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Database } from "./database.js";
import { DirectoryService } from "./directory.js";
import { RolesService } from "./roles.service.js";
import { sessions, userGrants } from "./schema.js";

describe("custom roles and capability grants", () => {
  let database: Database;
  let directory: DirectoryService;
  let roles: RolesService;

  beforeAll(async () => {
    database = await Database.open({ databaseUrl: undefined, dataDir: undefined });
    directory = new DirectoryService(database);
    roles = new RolesService(database);
  }, 30000);
  afterAll(() => database.close());

  /** Inserts a live session for the member and returns the token's hash. */
  async function sessionFor(userId: string, hash: string): Promise<void> {
    await database.within(database.defaultOrg, async (db) => {
      await db.insert(sessions).values({
        orgId: database.defaultOrg,
        userId,
        tokenHash: hash,
        expiresAt: new Date(Date.now() + 3600_000),
      });
    });
  }

  it("defines roles, unfolds a base into the definition, and refuses unknown capabilities", async () => {
    const org = database.defaultOrg;
    const auditor = await roles.createRole(
      org,
      { name: "auditor", capabilities: ["console.read", "audit.read", "replay.read"] },
      "boss",
    );
    expect(auditor.capabilities).toEqual(
      expect.arrayContaining(["console.read", "audit.read", "replay.read"]),
    );

    // Deriving from a directory role unfolds its package; extras merge in.
    const operator = await roles.createRole(
      org,
      { name: "operator", basedOn: "member", capabilities: ["runner.manage"] },
      "boss",
    );
    expect(operator.basedOn).toBe("member");
    expect(operator.capabilities).toEqual(expect.arrayContaining(["agent.use", "runner.manage"]));

    // Deriving from a defined role unfolds that role's list.
    const reviewer = await roles.createRole(
      org,
      { name: "senior auditor", basedOn: "auditor", capabilities: ["approvals.decide"] },
      "boss",
    );
    expect(reviewer.capabilities).toEqual(
      expect.arrayContaining(["audit.read", "approvals.decide"]),
    );

    await expect(
      roles.createRole(org, { name: "x", capabilities: ["everything"] }, "boss"),
    ).rejects.toMatchObject({ code: "invalid_capabilities" });
    await expect(roles.createRole(org, { name: "auditor" }, "boss")).rejects.toMatchObject({
      code: "role_exists",
    });
    await expect(
      roles.createRole(org, { name: "y", basedOn: "nothing" }, "boss"),
    ).rejects.toMatchObject({ code: "unknown_base" });
  });

  it("edits and deletes role definitions", async () => {
    const org = database.defaultOrg;
    const [auditor] = await roles.roles(org);
    if (auditor === undefined) throw new Error("fixture missing");
    const renamed = await roles.updateRole(org, auditor.id, { name: "audit viewer" });
    expect(renamed?.name).toBe("audit viewer");
    const recapped = await roles.updateRole(org, auditor.id, { capabilities: ["audit.read"] });
    expect(recapped?.capabilities).toEqual(["audit.read"]);
    await expect(
      roles.updateRole(org, auditor.id, { capabilities: ["fly"] }),
    ).rejects.toMatchObject({ code: "invalid_capabilities" });
    await expect(roles.deleteRole(org, auditor.id)).resolves.toBe(true);
    await expect(roles.deleteRole(org, auditor.id)).resolves.toBe(false);
  });

  it("grants fold into the session's capabilities and lapse on their own", async () => {
    const org = database.defaultOrg;
    const member = await directory.create(org, "oidc", {
      externalId: "role-test-1",
      login: "vera@example.test",
      name: "Vera",
    });
    const helper = await roles.createRole(
      org,
      { name: "approver", capabilities: ["approvals.decide", "console.read"] },
      "boss",
    );

    // Without a grant the member holds only agent.use.
    await sessionFor(member.id, "b".repeat(64));
    const before = await database.findSession("b".repeat(64));
    expect(before?.capabilities).toEqual(["agent.use"]);

    // A standing grant widens the live session immediately.
    const grant = await roles.grant(org, { user: "vera@example.test", roleId: helper.id }, "boss");
    expect(grant.login).toBe("vera@example.test");
    const during = await database.findSession("b".repeat(64));
    expect(during?.capabilities).toEqual(
      expect.arrayContaining(["agent.use", "approvals.decide", "console.read"]),
    );

    await expect(
      roles.grant(org, { user: "vera@example.test", roleId: helper.id }, "boss"),
    ).rejects.toMatchObject({ code: "already_granted" });
    await expect(
      roles.grant(org, { user: "nobody", roleId: helper.id }, "boss"),
    ).rejects.toMatchObject({ code: "no_such_member" });
    await expect(
      roles.grant(org, { user: member.id, roleId: crypto.randomUUID() }, "boss"),
    ).rejects.toMatchObject({ code: "no_such_role" });
    await expect(
      roles.grant(
        org,
        { user: member.id, roleId: helper.id, expiresAt: Date.now() - 1000 },
        "boss",
      ),
    ).rejects.toMatchObject({ code: "invalid_expiry" });

    // Revoking takes it back on the very next lookup.
    await expect(roles.revoke(org, grant.id)).resolves.toBe(true);
    const after = await database.findSession("b".repeat(64));
    expect(after?.capabilities).toEqual(["agent.use"]);
    await expect(roles.revoke(org, grant.id)).resolves.toBe(false);
  });

  it("an expired grant no longer contributes; deleting a role removes its grants", async () => {
    const org = database.defaultOrg;
    const member = await directory.create(org, "oidc", {
      externalId: "role-test-2",
      login: "wes@example.test",
      name: "Wes",
    });
    const temporary = await roles.createRole(
      org,
      { name: "duty admin", capabilities: ["members.manage"] },
      "boss",
    );
    await roles.grant(
      org,
      {
        user: "wes@example.test",
        roleId: temporary.id,
        expiresAt: Date.now() + 60_000,
        note: "on-call",
      },
      "boss",
    );
    await sessionFor(member.id, "c".repeat(64));
    expect((await database.findSession("c".repeat(64)))?.capabilities).toEqual(
      expect.arrayContaining(["agent.use", "members.manage"]),
    );

    // A grant already past its expiry contributes nothing. (Written directly
    // for a second member: the service refuses to create one, and the app
    // role may not edit it.)
    const other = await directory.create(org, "oidc", {
      externalId: "role-test-3",
      login: "xena@example.test",
      name: "Xena",
    });
    await database.within(org, async (db) => {
      await db.insert(userGrants).values({
        orgId: org,
        userId: other.id,
        roleId: temporary.id,
        expiresAt: new Date(Date.now() - 1000),
        grantedBy: "boss",
      });
    });
    await sessionFor(other.id, "d".repeat(64));
    expect((await database.findSession("d".repeat(64)))?.capabilities).toEqual(["agent.use"]);

    const records = await roles.grants(org);
    expect(records.find((g) => g.login === "xena@example.test")).toMatchObject({
      roleName: "duty admin",
      active: false,
    });
    expect(records.find((g) => g.note === "on-call")).toMatchObject({
      login: "wes@example.test",
      roleName: "duty admin",
      active: true,
    });

    // Deleting the role removes its grant rows; the record list shrinks.
    await expect(roles.deleteRole(org, temporary.id)).resolves.toBe(true);
    expect((await roles.grants(org)).filter((g) => g.roleId === temporary.id)).toEqual([]);
  });

  it("refuses a grant that would put two exclusive duties on one member", async () => {
    const org = database.defaultOrg;
    await directory.create(org, "oidc", {
      externalId: "role-test-4",
      login: "yara@example.test",
      name: "Yara",
    });
    const operator = await roles.createRole(
      org,
      { name: "platform op", capabilities: ["members.manage", "console.read"] },
      "boss",
    );
    const watcher = await roles.createRole(
      org,
      { name: "audit eye", capabilities: ["audit.read", "replay.read"] },
      "boss",
    );
    const crossing = await roles.createRole(
      org,
      { name: "super seat", capabilities: ["models.manage", "audit.read"] },
      "boss",
    );

    await roles.grant(org, { user: "yara@example.test", roleId: operator.id }, "boss");

    // Administration plus audit on one member is refused.
    await expect(
      roles.grant(org, { user: "yara@example.test", roleId: watcher.id }, "boss"),
    ).rejects.toMatchObject({ code: "duty_conflict" });
    // So is a single role that itself crosses two duties.
    await expect(
      roles.grant(org, { user: "yara@example.test", roleId: crossing.id }, "boss"),
    ).rejects.toMatchObject({ code: "duty_conflict" });
    // A second role inside the same duty is fine.
    const second = await roles.createRole(
      org,
      { name: "project op", capabilities: ["projects.manage"] },
      "boss",
    );
    await expect(
      roles.grant(org, { user: "yara@example.test", roleId: second.id }, "boss"),
    ).resolves.toMatchObject({ login: "yara@example.test" });
    // Neutral capabilities (agent.use, console.read) never count.
    const reader = await roles.createRole(
      org,
      { name: "reader", capabilities: ["console.read"] },
      "boss",
    );
    await expect(
      roles.grant(org, { user: "yara@example.test", roleId: reader.id }, "boss"),
    ).resolves.toBeTruthy();
  });
});
