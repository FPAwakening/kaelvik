import type { INestApplication } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import type { Config } from "./config.js";
import { Database } from "./database.js";
import { DirectoryService } from "./directory.js";
import { OidcIdentity } from "./identity.js";
import { users } from "./schema.js";

const config: Config = {
  host: "127.0.0.1",
  port: 0,
  databaseUrl: undefined,
  dataDir: undefined,
  adminToken: "admin-token-for-tests-0123456789",
  github: undefined,
  githubApp: undefined,
  admins: ["boss"],
  members: ["dev"],
  sessionDays: 30,
  auditRetentionDays: 0,
  replayRetentionDays: 0,
  adminDir: undefined,
  model: undefined,
  bundleValidityDays: 7,
  runner: { concurrency: 2, timeoutMinutes: 30 },
  authProvider: undefined,
  oidc: undefined,
};

interface Injected {
  statusCode: number;
  body: string;
  json(): unknown;
}

describe("sign-in with OIDC", () => {
  let app: INestApplication;
  /** What the token endpoint was sent, most recent last. */
  const tokenPosts: Record<string, string>[] = [];
  let userinfo: Record<string, unknown> = {
    sub: "u-9",
    preferred_username: "dev",
    name: "Dev Example",
  };

  const idp = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://idp.example/.well-known/openid-configuration") {
      return Response.json({
        authorization_endpoint: "https://idp.example/authorize",
        token_endpoint: "https://idp.example/token",
        userinfo_endpoint: "https://idp.example/userinfo",
      });
    }
    if (url === "https://idp.example/token") {
      const fields = Object.fromEntries(
        new URLSearchParams(String(init?.body)).entries(),
      ) as Record<string, string>;
      tokenPosts.push(fields);
      return Response.json({ access_token: "atk-1", token_type: "Bearer" });
    }
    if (url === "https://idp.example/userinfo") {
      return Response.json(userinfo);
    }
    return new Response("unexpected call", { status: 500 });
  }) as typeof fetch;

  const oidc = new OidcIdentity({
    issuer: "https://idp.example",
    clientId: "kaelvik",
    clientSecret: "s3cr3t",
    redirectUri: "https://ctl.example/v1/auth/oidc/callback",
    scopes: "openid profile",
    name: "oidc",
    fetch: idp,
  });

  const call = (method: string, url: string, token?: string, payload?: unknown) =>
    (app.getHttpAdapter().getInstance() as { inject(options: object): Promise<Injected> }).inject({
      method,
      url,
      payload,
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    });

  beforeAll(async () => {
    app = await createApp(config, { quiet: true, provider: oidc });
    await app.getHttpAdapter().getInstance().ready();
  }, 30000);
  afterAll(() => app.close());

  const start = async () => {
    const started = await call("POST", "/v1/auth/device/start");
    expect(started.statusCode).toBe(200);
    return started.json() as {
      handle: string;
      verificationUri: string;
      userCode: string;
      expiresIn: number;
    };
  };

  it("runs a whole sign-in through the provider's callback", async () => {
    const { handle, verificationUri, userCode } = await start();
    const query = new URL(verificationUri).searchParams;
    expect(query.get("client_id")).toBe("kaelvik");
    expect(query.get("redirect_uri")).toBe("https://ctl.example/v1/auth/oidc/callback");
    const state = query.get("state");
    expect(state).not.toBeNull();
    // Still waiting: the provider has not called back yet.
    expect(
      (await call("POST", "/v1/auth/device/poll", undefined, { handle })).json(),
    ).toMatchObject({ status: "pending" });

    const landed = await call("GET", `/v1/auth/oidc/callback?code=authcode&state=${state}`);
    expect(landed.statusCode).toBe(200);
    expect(landed.body).toContain("确认码");
    expect(landed.body).not.toContain("登录完成");
    // The code was redeemed against the token endpoint with the confidential client's secret.
    expect(tokenPosts.at(-1)).toMatchObject({
      grant_type: "authorization_code",
      code: "authcode",
      client_id: "kaelvik",
      client_secret: "s3cr3t",
    });
    // Redeemed or not, the session is not released until the browser types the
    // confirmation code only the initiating device shows.
    expect(
      (await call("POST", "/v1/auth/device/poll", undefined, { handle })).json(),
    ).toMatchObject({ status: "pending" });

    const confirmed = await app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: "POST",
        url: "/v1/auth/oidc/confirm",
        payload: { state, code: userCode },
      });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.body).toContain("登录完成");

    const polled = (await call("POST", "/v1/auth/device/poll", undefined, { handle })).json() as {
      status: string;
      token?: string;
    };
    expect(polled.status).toBe("ok");
    expect(typeof polled.token).toBe("string");
    const me = await call("GET", "/v1/auth/me", polled.token);
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ login: "dev", name: "Dev Example" });
  });

  it("never completes a sign-in without the confirmation code, and kills it after enough wrong tries", async () => {
    const { handle, verificationUri, userCode } = await start();
    expect(userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const state = new URL(verificationUri).searchParams.get("state");
    await call("GET", `/v1/auth/oidc/callback?code=authcode&state=${state}`);
    const fastify = app.getHttpAdapter().getInstance() as {
      inject(options: object): Promise<Injected>;
    };

    // A wrong code neither releases nor kills the sign-in at once, but the retries are counted.
    const wrong = await fastify.inject({
      method: "POST",
      url: "/v1/auth/oidc/confirm",
      payload: { state, code: "0000-0000" },
    });
    expect(wrong.statusCode).toBe(200);
    expect(wrong.body).toContain("确认码不正确");
    expect(
      (await call("POST", "/v1/auth/device/poll", undefined, { handle })).json(),
    ).toMatchObject({ status: "pending" });

    // Spacing and case are the person's business, not the check's.
    const spaced = await fastify.inject({
      method: "POST",
      url: "/v1/auth/oidc/confirm",
      payload: { state, code: userCode.toLowerCase().replace("-", " ") },
    });
    expect(spaced.body).toContain("登录完成");
    expect(
      (await call("POST", "/v1/auth/device/poll", undefined, { handle })).json(),
    ).toMatchObject({ status: "ok" });

    // Five wrong codes kill another sign-in outright.
    const second = await start();
    const state2 = new URL(second.verificationUri).searchParams.get("state");
    await call("GET", `/v1/auth/oidc/callback?code=authcode&state=${state2}`);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await fastify.inject({
        method: "POST",
        url: "/v1/auth/oidc/confirm",
        payload: { state: state2, code: "0000-0000" },
      });
    }
    expect(
      (await call("POST", "/v1/auth/device/poll", undefined, { handle: second.handle })).json(),
    ).toMatchObject({ status: "failed" });
  });

  it("uses PKCE instead of a secret for a public client", async () => {
    const publicClient = new OidcIdentity({
      issuer: "https://idp.example",
      clientId: "kaelvik-public",
      redirectUri: "https://ctl.example/v1/auth/oidc/callback",
      scopes: "openid profile",
      name: "oidc",
      fetch: idp,
    });
    const bare = await createApp(config, { quiet: true, provider: publicClient });
    await bare.getHttpAdapter().getInstance().ready();
    const fastify = bare.getHttpAdapter().getInstance() as {
      inject(options: object): Promise<Injected>;
    };
    const started = (
      await fastify.inject({ method: "POST", url: "/v1/auth/device/start" })
    ).json() as { verificationUri: string };
    const query = new URL(started.verificationUri).searchParams;
    // The challenge goes to the provider; the verifier stays here for redemption.
    expect(query.get("code_challenge_method")).toBe("S256");
    const state = query.get("state");
    await fastify.inject({
      method: "GET",
      url: `/v1/auth/oidc/callback?code=abc&state=${state}`,
    });
    const fields = tokenPosts.at(-1);
    expect(fields?.client_secret).toBeUndefined();
    expect(typeof fields?.code_verifier).toBe("string");
    await bare.close();
  }, 20000);

  it("turns away a callback for a sign-in nobody started, and reports a refusal at once", async () => {
    expect((await call("GET", "/v1/auth/oidc/callback?code=x&state=nobody")).statusCode).toBe(400);
    const { handle, verificationUri } = await start();
    const state = new URL(verificationUri).searchParams.get("state");
    const refused = await call("GET", `/v1/auth/oidc/callback?state=${state}&error=access_denied`);
    expect(refused.statusCode).toBe(200);
    expect(
      (await call("POST", "/v1/auth/device/poll", undefined, { handle })).json(),
    ).toMatchObject({ status: "failed" });
  });

  it("lets a provisioned member sign in by a configured provider-specific claim", async () => {
    userinfo = {
      sub: "pairwise-sub",
      oid: "directory-object-1",
      preferred_username: "provisioned",
    };
    const custom = new OidcIdentity({
      issuer: "https://idp.example",
      clientId: "kaelvik",
      clientSecret: "s3cr3t",
      redirectUri: "https://ctl.example/v1/auth/oidc/callback",
      scopes: "openid profile",
      name: "oidc",
      externalIdClaim: "oid",
      fetch: idp,
    });
    const bare = await createApp(config, { quiet: true, provider: custom });
    await bare.getHttpAdapter().getInstance().ready();
    const database = bare.get(Database);
    await bare.get(DirectoryService).create(database.defaultOrg, "oidc", {
      externalId: "directory-object-1",
      login: "provisioned",
      name: "Provisioned Member",
    });
    const fastify = bare.getHttpAdapter().getInstance() as {
      inject(options: object): Promise<Injected>;
    };
    const started = (
      await fastify.inject({ method: "POST", url: "/v1/auth/device/start" })
    ).json() as { handle: string; verificationUri: string; userCode: string };
    const state = new URL(started.verificationUri).searchParams.get("state");
    await fastify.inject({ method: "GET", url: `/v1/auth/oidc/callback?code=abc&state=${state}` });
    await fastify.inject({
      method: "POST",
      url: "/v1/auth/oidc/confirm",
      payload: { state, code: started.userCode },
    });
    const polled = (
      await fastify.inject({
        method: "POST",
        url: "/v1/auth/device/poll",
        payload: { handle: started.handle },
      })
    ).json() as { status: string };
    expect(polled.status).toBe("ok");
    const rows = await database.within(database.defaultOrg, async (db) => db.select().from(users));
    const matches = rows.filter((row) => row.externalId === "directory-object-1");
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ login: "provisioned", status: "active" });
    await bare.close();
  }, 20000);

  it("stops at an organization choice when the identity lives in several (ADR 0079)", async () => {
    userinfo = { sub: "u-multi", preferred_username: "dev", name: "Dev Multi" };
    let database: Database | undefined;
    const chooser = new OidcIdentity({
      issuer: "https://idp.example",
      clientId: "kaelvik",
      clientSecret: "s3cr3t",
      redirectUri: "https://ctl.example/v1/auth/oidc/callback",
      scopes: "openid profile",
      name: "oidc",
      orgsFor: (identity) => (database as Database).orgsForMember("oidc", identity.externalId),
      fetch: idp,
    });
    const bare = await createApp(config, { quiet: true, provider: chooser });
    await bare.getHttpAdapter().getInstance().ready();
    const db = bare.get(Database);
    database = db;
    const directory = bare.get(DirectoryService);
    // The same identity is provisioned into two organizations.
    const second = await db.createOrganization("second", "Second Org");
    for (const org of [db.defaultOrg, second]) {
      await directory.create(org, "oidc", {
        externalId: "u-multi",
        login: "dev",
        name: "Dev Multi",
      });
    }
    const fastify = bare.getHttpAdapter().getInstance() as {
      inject(options: object): Promise<Injected>;
    };
    const started = (
      await fastify.inject({ method: "POST", url: "/v1/auth/device/start" })
    ).json() as { handle: string; verificationUri: string; userCode: string };
    const state = new URL(started.verificationUri).searchParams.get("state");

    const landed = await fastify.inject({
      method: "GET",
      url: `/v1/auth/oidc/callback?code=abc&state=${state}`,
    });
    expect(landed.statusCode).toBe(200);
    expect(landed.body).toContain("确认码");
    // The organization picker is behind the confirmation: choosing is part of completing.
    const confirmed = await fastify.inject({
      method: "POST",
      url: "/v1/auth/oidc/confirm",
      payload: { state, code: started.userCode },
    });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.body).toContain("选择要登录的组织");
    // While the browser picks, the device keeps waiting.
    expect(
      (
        await fastify.inject({
          method: "POST",
          url: "/v1/auth/device/poll",
          payload: { handle: started.handle },
        })
      ).json(),
    ).toMatchObject({ status: "pending" });

    // An organization that was not offered is refused.
    const bad = await fastify.inject({
      method: "POST",
      url: "/v1/auth/oidc/org",
      payload: { state, org: "00000000-0000-0000-0000-000000000000" },
    });
    expect(bad.statusCode).toBe(400);

    const picked = await fastify.inject({
      method: "POST",
      url: "/v1/auth/oidc/org",
      payload: { state, org: second },
    });
    expect(picked.statusCode).toBe(200);
    expect(picked.body).toContain("登录完成");

    const polled = (
      await fastify.inject({
        method: "POST",
        url: "/v1/auth/device/poll",
        payload: { handle: started.handle },
      })
    ).json() as { status: string; token?: string };
    expect(polled.status).toBe("ok");
    // The session belongs to the second organization's row, not the default's.
    const me = (
      await fastify.inject({
        method: "GET",
        url: "/v1/auth/me",
        headers: { authorization: `Bearer ${polled.token}` },
      })
    ).json() as { id: string };
    const secondRows = await db.within(second, async (scoped) => scoped.select().from(users));
    expect(me.id).toBe(secondRows[0]?.id);
    await bare.close();
  }, 20000);

  it("falls back to the id token's claims when there is no userinfo", async () => {
    userinfo = {};
    const claims = Buffer.from(
      JSON.stringify({ sub: "u-7", preferred_username: "dev", name: "Dev Seven" }),
    ).toString("base64url");
    const noUserinfo = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://idp.example/.well-known/openid-configuration") {
        return Response.json({
          authorization_endpoint: "https://idp.example/authorize",
          token_endpoint: "https://idp.example/token",
        });
      }
      if (url === "https://idp.example/token") {
        return Response.json({ access_token: "atk", id_token: `e30.${claims}.sig` });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;
    const bare = await createApp(config, {
      quiet: true,
      provider: new OidcIdentity({
        issuer: "https://idp.example",
        clientId: "kaelvik",
        clientSecret: "s3",
        redirectUri: "https://ctl.example/v1/auth/oidc/callback",
        scopes: "openid profile",
        name: "oidc",
        fetch: noUserinfo,
      }),
    });
    await bare.getHttpAdapter().getInstance().ready();
    const fastify = bare.getHttpAdapter().getInstance() as {
      inject(options: object): Promise<Injected>;
    };
    const started = (
      await fastify.inject({ method: "POST", url: "/v1/auth/device/start" })
    ).json() as { handle: string; verificationUri: string; userCode: string };
    const state = new URL(started.verificationUri).searchParams.get("state");
    await fastify.inject({
      method: "GET",
      url: `/v1/auth/oidc/callback?code=abc&state=${state}`,
    });
    await fastify.inject({
      method: "POST",
      url: "/v1/auth/oidc/confirm",
      payload: { state, code: started.userCode },
    });
    const polled = (
      await fastify.inject({
        method: "POST",
        url: "/v1/auth/device/poll",
        payload: { handle: started.handle },
      })
    ).json() as { status: string };
    expect(polled.status).toBe("ok");
    await bare.close();
  }, 20000);
});
