import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthMethods, Member, SessionUser } from "@kaelvik/protocol";
import type { INestApplication } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { ApprovalsService } from "./approvals.service.js";
import { AuthService } from "./auth.service.js";
import type { Config } from "./config.js";
import { Database } from "./database.js";

const config: Config = {
  host: "127.0.0.1",
  port: 0,
  databaseUrl: undefined,
  dataDir: undefined,
  adminToken: "admin-token-for-tests-0123456789",
  github: undefined,
  githubApp: undefined,
  oidc: undefined,
  authProvider: undefined,
  admins: [],
  members: [],
  sessionDays: 30,
  auditRetentionDays: 0,
  replayRetentionDays: 0,
  adminDir: undefined,
  model: undefined,
  bundleValidityDays: 7,
  runner: { concurrency: 2, timeoutMinutes: 30 },
};

interface Injected {
  statusCode: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
  json<T = Record<string, unknown>>(): T;
}

describe("local accounts, console sign-in channels and role grants", () => {
  let app: INestApplication;
  let work: string;

  const call = (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    options: {
      token?: string;
      cookie?: string;
      payload?: unknown;
      consoleMark?: boolean;
    } = {},
  ): Promise<Injected> => {
    const headers: Record<string, string> = {};
    if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
    if (options.cookie !== undefined) headers.cookie = options.cookie;
    if (options.consoleMark !== false && method !== "GET") {
      headers["x-kaelvik-request"] = "1";
    }
    return (
      app.getHttpAdapter().getInstance() as { inject(spec: object): Promise<Injected> }
    ).inject({
      method,
      url,
      payload: options.payload,
      headers,
    });
  };

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "kaelvik-accounts-test-"));
    config.dataDir = join(work, "data");
    app = await createApp(config, { quiet: true });
    await app.getHttpAdapter().getInstance().ready();
  }, 60_000);

  afterAll(async () => {
    await app.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 4 });
  });

  it("reports available sign-in channels and signs in via emergency administrator token", async () => {
    const initial = await call("GET", "/v1/auth/methods");
    expect(initial.statusCode).toBe(200);
    expect(initial.json<AuthMethods>()).toEqual({
      local: true,
      hasLocalUsers: false,
      sso: null,
      emergencyToken: true,
    });

    const bad = await call("POST", "/v1/auth/emergency", { payload: { token: "wrong-token" } });
    expect(bad.statusCode).toBe(401);

    const ok = await call("POST", "/v1/auth/emergency", {
      payload: { token: config.adminToken },
    });
    expect(ok.statusCode).toBe(200);
    const cookie = String(ok.headers["set-cookie"]).split(";")[0] ?? "";
    expect(cookie).toContain("kaelvik_session=");

    const session = await call("GET", "/v1/auth/session", { cookie });
    expect(session.statusCode).toBe(200);
    expect(session.json<SessionUser>()).toMatchObject({
      id: "emergency-admin",
      login: "emergency-admin",
      role: "admin",
      provider: "emergency",
    });

    // Person-scoped endpoints still refuse the emergency token (ADR 0081 §5).
    expect((await call("GET", "/v1/auth/me", { cookie })).statusCode).toBe(401);
  });

  it("creates local accounts, signs in with password, rotates passwords and enforces reset revocation", async () => {
    const weak = await call("POST", "/v1/admin/accounts", {
      token: config.adminToken,
      payload: { login: "alice", name: "Alice Chen", password: "short", role: "member" },
    });
    expect(weak.statusCode).toBe(409);
    expect(weak.json()).toMatchObject({ code: "weak_password" });

    const created = await call("POST", "/v1/admin/accounts", {
      token: config.adminToken,
      payload: {
        login: "alice",
        name: "Alice Chen",
        password: "StrongPassword#2026",
        role: "member",
        department: "platform",
      },
    });
    expect(created.statusCode).toBe(201);
    const alice = created.json<Member>();
    expect(alice).toMatchObject({
      login: "alice",
      name: "Alice Chen",
      role: "member",
      provider: "local",
      department: "platform",
    });

    const methodsAfter = await call("GET", "/v1/auth/methods");
    expect(methodsAfter.json<AuthMethods>().hasLocalUsers).toBe(true);

    const wrongPwd = await call("POST", "/v1/auth/password", {
      payload: { login: "alice", password: "WrongPassword#1", browser: true },
    });
    expect(wrongPwd.statusCode).toBe(401);

    const signedIn = await call("POST", "/v1/auth/password", {
      payload: { login: "alice", password: "StrongPassword#2026", browser: true },
    });
    expect(signedIn.statusCode).toBe(200);
    expect(signedIn.json()).toMatchObject({
      status: "ok",
      token: "",
      user: { login: "alice", provider: "local", department: "platform" },
    });
    const cookie = String(signedIn.headers["set-cookie"]).split(";")[0] ?? "";

    // A second session, as a desktop would hold it, before the rotation.
    const desktop = await call("POST", "/v1/auth/password", {
      payload: { login: "alice", password: "StrongPassword#2026" },
    });
    expect(desktop.statusCode).toBe(200);
    const elsewhere = desktop.json<{ token: string }>().token;
    expect(elsewhere).not.toBe("");
    expect((await call("GET", "/v1/auth/me", { token: elsewhere })).statusCode).toBe(200);

    // Self-service password rotation checks the old password first.
    expect(
      (
        await call("POST", "/v1/auth/password/change", {
          cookie,
          payload: { currentPassword: "bad", newPassword: "NextStrongPassword#2" },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await call("POST", "/v1/auth/password/change", {
          cookie,
          payload: {
            currentPassword: "StrongPassword#2026",
            newPassword: "NextStrongPassword#2",
          },
        })
      ).statusCode,
    ).toBe(204);

    // The rotation ends every session but the one that proved the old password.
    expect((await call("GET", "/v1/auth/me", { token: elsewhere })).statusCode).toBe(401);
    expect((await call("GET", "/v1/auth/me", { cookie })).statusCode).toBe(200);

    // Admin password reset revokes existing sessions immediately.
    expect(
      (
        await call("POST", `/v1/admin/members/${alice.id}/password`, {
          token: config.adminToken,
          payload: { password: "AdminResetPassword#3" },
        })
      ).statusCode,
    ).toBe(204);
    expect((await call("GET", "/v1/auth/session", { cookie })).statusCode).toBe(401);
  });

  it("manages custom roles, grants capabilities to members, and enforces three-duty separation", async () => {
    const auditor = await call("POST", "/v1/admin/roles", {
      token: config.adminToken,
      payload: {
        name: "Security Auditor",
        capabilities: ["console.read", "audit.read", "replay.read"],
      },
    });
    expect(auditor.statusCode).toBe(201);
    const auditorRole = auditor.json<{ id: string; name: string }>();

    const secOps = await call("POST", "/v1/admin/roles", {
      token: config.adminToken,
      payload: {
        name: "Policy Officer",
        capabilities: ["console.read", "policy.manage"],
      },
    });
    expect(secOps.statusCode).toBe(201);
    const secOpsRole = secOps.json<{ id: string }>();

    const granted = await call("POST", "/v1/admin/grants", {
      token: config.adminToken,
      payload: { user: "alice", roleId: auditorRole.id, note: "Q4 compliance audit" },
    });
    expect(granted.statusCode).toBe(201);

    // Three-duty separation (FR-AC-09): audit + security cannot meet on one member.
    const conflict = await call("POST", "/v1/admin/grants", {
      token: config.adminToken,
      payload: { user: "alice", roleId: secOpsRole.id },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ code: "duty_conflict" });

    // Alice's live session now reflects her granted audit capabilities.
    const signedIn = await call("POST", "/v1/auth/password", {
      payload: { login: "alice", password: "AdminResetPassword#3" },
    });
    const { token, user } = signedIn.json<{ token: string; user: SessionUser }>();
    expect(user.capabilities).toEqual(
      expect.arrayContaining(["agent.use", "console.read", "audit.read", "replay.read"]),
    );
    expect((await call("GET", "/v1/admin/overview", { token })).statusCode).toBe(200);
  });

  it("lets a member with an approvals.decide grant decide an unassigned request", async () => {
    // Bob carries only the decision capability; the requester is alice.
    const created = await call("POST", "/v1/admin/accounts", {
      token: config.adminToken,
      payload: { login: "bob", name: "Bob", password: "BobPassword#2026x", role: "member" },
    });
    expect(created.statusCode).toBe(201);
    const deciderRole = await call("POST", "/v1/admin/roles", {
      token: config.adminToken,
      payload: { name: "Release Decider", capabilities: ["console.read", "approvals.decide"] },
    });
    expect(deciderRole.statusCode).toBe(201);
    const granted = await call("POST", "/v1/admin/grants", {
      token: config.adminToken,
      payload: { user: "bob", roleId: deciderRole.json<{ id: string }>().id },
    });
    expect(granted.statusCode).toBe(201);

    const database = app.get(Database);
    const membersService = app.get(AuthService);
    const directory = await membersService.members(database.defaultOrg);
    const alice = directory.members.find((member) => member.login === "alice");
    const asked = await app
      .get(ApprovalsService)
      .ask(
        database.defaultOrg,
        { id: alice?.id ?? "", login: "alice" },
        "credential",
        "acme/widgets",
        "push the release branch",
      );

    const signedIn = await call("POST", "/v1/auth/password", {
      payload: { login: "bob", password: "BobPassword#2026x" },
    });
    const { token } = signedIn.json<{ token: string }>();
    const decided = await call("POST", `/v1/approvals/${asked.id}/decide`, {
      token,
      payload: { decision: "approved" },
    });
    expect(decided.statusCode).toBe(204);

    // A plain member without the grant is still told no.
    const carol = await call("POST", "/v1/admin/accounts", {
      token: config.adminToken,
      payload: { login: "carol", name: "Carol", password: "CarolPassword#9x", role: "member" },
    });
    expect(carol.statusCode).toBe(201);
    const again = await app
      .get(ApprovalsService)
      .ask(
        database.defaultOrg,
        { id: alice?.id ?? "", login: "alice" },
        "credential",
        "acme/other",
        "push another branch",
      );
    const carolSignedIn = await call("POST", "/v1/auth/password", {
      payload: { login: "carol", password: "CarolPassword#9x" },
    });
    const refused = await call("POST", `/v1/approvals/${again.id}/decide`, {
      token: carolSignedIn.json<{ token: string }>().token,
      payload: { decision: "approved" },
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: "approval_needs_admin" });
  });
});
