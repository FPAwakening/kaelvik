import type { INestApplication } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { AuthService } from "./auth.service.js";
import type { Config } from "./config.js";
import { Database } from "./database.js";
import type { DevicePoll, DeviceStart, IdentityProvider } from "./identity.js";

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
  admins: ["boss"],
  members: ["dev", "other"],
  sessionDays: 30,
  auditRetentionDays: 0,
  replayRetentionDays: 0,
  adminDir: undefined,
  model: undefined,
  bundleValidityDays: 7,
  runner: { concurrency: 2, timeoutMinutes: 30 },
};

class Instant implements IdentityProvider {
  readonly name = "github";
  who = "dev";
  async start(): Promise<DeviceStart> {
    return {
      deviceCode: this.who,
      userCode: "X",
      verificationUri: "https://id.example",
      interval: 0,
      expiresIn: 60,
    };
  }
  async poll(login: string): Promise<DevicePoll> {
    return { status: "ok", identity: { externalId: login, login, name: login } };
  }
}

interface Injected {
  statusCode: number;
  body: string;
  json(): Record<string, unknown>;
}

describe("knowledge base (FR-KB-02/03)", () => {
  let app: INestApplication;
  const provider = new Instant();
  const call = (
    method: "GET" | "POST" | "DELETE",
    url: string,
    token?: string,
    payload?: unknown,
    headers: Record<string, string> = {},
  ) =>
    (app.getHttpAdapter().getInstance() as { inject(options: object): Promise<Injected> }).inject({
      method,
      url,
      payload,
      headers: {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...headers,
      },
    });
  const signIn = async (login: string): Promise<string> => {
    provider.who = login;
    const auth = app.get(AuthService);
    const started = await auth.start(Date.now());
    const result = await auth.poll(started?.handle ?? "", Date.now());
    if (result.status !== "ok") throw new Error("sign-in failed");
    return result.token;
  };

  beforeAll(async () => {
    app = await createApp(config, { quiet: true, provider });
    await app.getHttpAdapter().getInstance().ready();
    // Sign-in mints the member rows; departments are filed afterwards.
    await signIn("dev");
    await signIn("other");
    const org = app.get(Database).defaultOrg;
    await app.get(Database).within(org, async (db) => {
      await db.execute(sql`update users set department = 'platform' where login = 'dev'`);
      await db.execute(sql`update users set department = 'sales' where login = 'other'`);
    });
  }, 30000);
  afterAll(() => app.close());

  it("files entries and answers a member's search", async () => {
    const admin = config.adminToken;
    const added = await call("POST", "/v1/admin/knowledge", admin, {
      kind: "spec",
      title: "Billing API v2",
      body: "The billing endpoint accepts idempotent POSTs with an Idempotency-Key header.",
    });
    expect(added.statusCode).toBe(201);

    const dev = await signIn("dev");
    const found = await call("GET", "/v1/knowledge/search?q=billing+idempotent", dev);
    const results = found.json().results as { title: string; snippet: string }[];
    expect(results.length).toBe(1);
    expect(results[0]?.title).toBe("Billing API v2");
    expect(results[0]?.snippet).toContain("billing endpoint");
    // No session, no search.
    expect((await call("GET", "/v1/knowledge/search?q=billing")).statusCode).toBe(401);
  });

  it("hides scoped entries from members outside the scope (FR-KB-03)", async () => {
    const admin = config.adminToken;
    await call("POST", "/v1/admin/knowledge", admin, {
      kind: "doc",
      title: "Platform runbook",
      body: "Restart the index fleet before failing the cache over.",
      departments: ["platform"],
    });
    await call("POST", "/v1/admin/knowledge", admin, {
      kind: "mr",
      title: "feat: retry upstream failover",
      body: "Merged: retry once on a 503 from the model upstream before failing.",
      projects: ["acme/app"],
    });

    // Same company, different department: the runbook does not answer "other".
    const other = await signIn("other");
    const sales = await call("GET", "/v1/knowledge/search?q=runbook+cache", other);
    expect(sales.json().results).toEqual([]);
    const dev = await signIn("dev");
    const platform = await call("GET", "/v1/knowledge/search?q=runbook+cache", dev);
    expect((platform.json().results as unknown[]).length).toBe(1);

    // The MR digest only answers from the project it is pinned to.
    expect((await call("GET", "/v1/knowledge/search?q=failover", dev)).json().results).toEqual([]);
    const inProject = await call("GET", "/v1/knowledge/search?q=failover", dev, undefined, {
      "x-kaelvik-project": "acme/app",
    });
    expect((inProject.json().results as unknown[]).length).toBe(1);
  });

  it("does not let a header name a registered project the member is not in", async () => {
    const admin = config.adminToken;
    await call("POST", "/v1/admin/policy", admin, { procedures: [] });
    const created = await call("POST", "/v1/admin/projects", admin, { key: "acme/vault" });
    expect(created.statusCode).toBe(201);
    const { id } = created.json() as { id: string };
    const dev = await signIn("dev");
    const other = await signIn("other");
    const directory = await call("GET", "/v1/admin/members", admin);
    const devId = (directory.json().members as { id: string; login: string }[]).find(
      (member) => member.login === "dev",
    )?.id;
    expect(
      (
        await call("POST", `/v1/admin/projects/${id}/members`, admin, {
          userId: devId,
          role: "developer",
        })
      ).statusCode,
    ).toBeLessThan(300);
    await call("POST", "/v1/admin/knowledge", admin, {
      kind: "spec",
      title: "Vault rotation interface",
      body: "The vault rotates signing material through the quorum endpoint.",
      projects: ["acme/vault"],
    });
    const header = { "x-kaelvik-project": "acme/vault" };
    const mine = await call("GET", "/v1/knowledge/search?q=quorum", dev, undefined, header);
    expect((mine.json().results as unknown[]).length).toBe(1);
    const theirs = await call("GET", "/v1/knowledge/search?q=quorum", other, undefined, header);
    expect(theirs.json().results).toEqual([]);
  });

  it("bulk-imports digests and refuses malformed input", async () => {
    const admin = config.adminToken;
    const imported = await call("POST", "/v1/admin/knowledge/import", admin, {
      items: [
        { kind: "mr", title: "fix: retries", body: "Merged under PR 12." },
        { kind: "mr", title: "feat: tokens", body: "Merged under PR 14." },
      ],
    });
    expect(imported.statusCode).toBe(201);
    expect(imported.json().added).toBe(2);
    expect(
      (await call("POST", "/v1/admin/knowledge/import", admin, { items: [{}] })).statusCode,
    ).toBe(400);
    // Without the capability the console cannot write: members hold only agent.use.
    const dev = await signIn("dev");
    expect(
      (await call("POST", "/v1/admin/knowledge", dev, { title: "x", body: "y" })).statusCode,
    ).toBe(403);
  });

  it("keeps line breaks in a body but not in a title", async () => {
    const admin = config.adminToken;
    const written = await call("POST", "/v1/admin/knowledge", admin, {
      title: "multiline",
      body: "first line\n\tindented second\nthird",
    });
    expect(written.statusCode).toBe(201);
    expect(
      (await call("POST", "/v1/admin/knowledge", admin, { title: "two\nlines", body: "y" }))
        .statusCode,
    ).toBe(400);
    // Bytes below tab are still refused everywhere, body included.
    expect(
      (await call("POST", "/v1/admin/knowledge", admin, { title: "x", body: "ab" })).statusCode,
    ).toBe(400);
  });
});
