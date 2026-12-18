import { createPublicKey, verify } from "node:crypto";
import type { DeviceSignIn, DeviceSignInResult } from "@kaelvik/protocol";
import type { INestApplication } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import type { Config } from "./config.js";
import type { DevicePoll, DeviceStart, Identity, IdentityProvider } from "./identity.js";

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
  members: ["dev"],
  sessionDays: 30,
  auditRetentionDays: 0,
  replayRetentionDays: 0,
  adminDir: undefined,
  model: undefined,
  bundleValidityDays: 7,
  runner: { concurrency: 2, timeoutMinutes: 30 },
};

class FakeProvider implements IdentityProvider {
  readonly name = "github";
  readonly #answers = new Map<string, Identity | "denied">();
  #count = 0;
  async start(): Promise<DeviceStart> {
    this.#count += 1;
    return {
      deviceCode: `device-${this.#count}`,
      userCode: `CODE-${this.#count}`,
      verificationUri: "https://id.example/device",
      interval: 0,
      expiresIn: 900,
    };
  }
  async poll(deviceCode: string): Promise<DevicePoll> {
    const answer = this.#answers.get(deviceCode);
    if (answer === undefined) return { status: "pending" };
    if (answer === "denied") return { status: "failed", reason: "access_denied" };
    return { status: "ok", identity: answer };
  }
  answer(identity: Identity): void {
    this.#answers.set(`device-${this.#count}`, identity);
  }
}

interface Injected {
  statusCode: number;
  json(): unknown;
}

const procedures = [
  {
    id: "release",
    title: "发布流程",
    steps: [{ title: "检查", tools: ["file_read"], prompt: "Read only." }],
  },
];

describe("connector tokens (ADR 0082)", () => {
  let app: INestApplication;
  const provider = new FakeProvider();
  const request = (method: "GET" | "POST", url: string, token?: string, payload?: unknown) =>
    (app.getHttpAdapter().getInstance() as { inject(options: object): Promise<Injected> }).inject({
      method,
      url,
      payload,
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    });

  const tokenOf = async (identity: Identity): Promise<string> => {
    const started = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    await request("POST", "/v1/auth/device/poll", undefined, { handle: started.handle });
    provider.answer(identity);
    const done = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: started.handle,
    });
    const result = done.json() as DeviceSignInResult;
    if (result.status !== "ok") throw new Error(`sign-in failed: ${JSON.stringify(result)}`);
    return result.token;
  };

  beforeAll(async () => {
    app = await createApp(config, { quiet: true, provider });
    await app.getHttpAdapter().getInstance().ready();
  }, 30000);
  afterAll(() => app.close());

  it("publishes a policy declaring connectors, minting a JWS the connector verifies against the public key", async () => {
    const admin = await tokenOf({ externalId: "1", login: "Boss", name: "The Boss" });
    const member = await tokenOf({ externalId: "2", login: "dev", name: "A Developer" });

    // Only `identity: "user"` is a legal flag value.
    const bad = await request("POST", "/v1/admin/policy", admin, {
      procedures,
      mcpServers: [{ name: "erp", command: "https://erp.internal/mcp", identity: "admin" }],
    });
    expect(bad.statusCode).toBe(400);

    const published = await request("POST", "/v1/admin/policy", admin, {
      procedures,
      mcpServers: [
        { name: "erp", command: "https://erp.internal/mcp", identity: "user" },
        { name: "local", command: "http://localhost:9100/mcp", identity: "user" },
        { name: "static", command: "npx -y @corp/ticket-mcp" },
        { name: "plain", command: "http://plain.internal/mcp", identity: "user" },
      ],
    });
    expect(published.statusCode).toBe(201);

    const minted = await request("POST", "/v1/connectors/tokens", member, { server: "erp" });
    expect(minted.statusCode).toBe(200);
    const { token, expiresAt } = minted.json() as { token: string; expiresAt: number };
    expect(expiresAt).toBeGreaterThan(Date.now() + 800_000);

    // The connector's side of the contract: public key → JWK → EdDSA verify.
    const [head, payload, signature] = token.split(".");
    const { publicKey } = (await request("GET", "/v1/policy/key")).json() as {
      publicKey: string;
    };
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKey, "hex").toString("base64url") },
      format: "jwk",
    });
    expect(
      verify(
        null,
        Buffer.from(`${head}.${payload}`),
        key,
        Buffer.from(signature ?? "", "base64url"),
      ),
    ).toBe(true);
    const claims = JSON.parse(Buffer.from(payload ?? "", "base64url").toString()) as Record<
      string,
      unknown
    >;
    expect(JSON.parse(Buffer.from(head ?? "", "base64url").toString())).toEqual({
      alg: "EdDSA",
      typ: "JWT",
    });
    expect(claims).toMatchObject({
      login: "dev",
      name: "A Developer",
      aud: "https://erp.internal/mcp",
      scope: "mcp-user",
    });
    expect(typeof claims.iss).toBe("string");
    expect(typeof claims.sub).toBe("string");
    expect((claims.exp as number) - (claims.iat as number)).toBe(900);

    // A local connector gets a token too; anything else does not.
    expect(
      (await request("POST", "/v1/connectors/tokens", member, { server: "local" })).statusCode,
    ).toBe(200);
    for (const server of ["static", "plain", "unknown", ""]) {
      expect((await request("POST", "/v1/connectors/tokens", member, { server })).statusCode).toBe(
        server === "" ? 400 : 404,
      );
    }
    expect((await request("POST", "/v1/connectors/tokens", member, {})).statusCode).toBe(400);
  });

  it("refuses callers without a session, and the emergency administrator who is not a person", async () => {
    expect(
      (await request("POST", "/v1/connectors/tokens", undefined, { server: "erp" })).statusCode,
    ).toBe(401);
    expect(
      (await request("POST", "/v1/connectors/tokens", config.adminToken, { server: "erp" }))
        .statusCode,
    ).toBe(401);
  });
});
