import type { INestApplication } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { AuthService } from "./auth.service.js";
import type { Config } from "./config.js";
import type { DevicePoll, DeviceStart, IdentityProvider } from "./identity.js";

/** The embedding relay for code search (ADR 0030). */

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
  json(): unknown;
}

function harness(internal: boolean) {
  let app: INestApplication;
  const provider = new Instant();
  const sent: { url: string; authorization: string | null; model: unknown; input: unknown }[] = [];
  const upstream = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model?: unknown; input?: string[] };
    sent.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
      model: body.model,
      input: body.input,
    });
    return new Response(
      JSON.stringify({
        data: (body.input ?? []).map((_, index) => ({ index, embedding: [0.6, 0.8] })),
        usage: { prompt_tokens: 12, total_tokens: 12 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  const call = (
    method: string,
    url: string,
    token?: string,
    payload?: unknown,
    headers: Record<string, string> = {},
  ) =>
    (app.getHttpAdapter().getInstance() as { inject(options: object): Promise<Injected> }).inject({
      method,
      url,
      payload,
      headers: { ...headers, ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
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
    app = await createApp(
      {
        ...config,
        embedding: {
          baseUrl: "https://embed.example/v1",
          name: "bge-m3",
          apiKey: internal ? "" : "embed-secret",
          internal,
        },
      },
      { quiet: true, provider, fetch: upstream, env: {} },
    );
    await app.getHttpAdapter().getInstance().ready();
    const boss = await signIn("boss");
    await call("POST", "/v1/admin/policy", boss, { procedures: [] });
    const registered = await call("POST", "/v1/admin/projects", boss, {
      key: "acme/vault",
      name: "涉密库",
      restricted: true,
    });
    const projectId = (registered.json() as { id: string }).id;
    const dev = await signIn("dev");
    const me = (await call("GET", "/v1/auth/me", dev)).json() as { id: string };
    await call("POST", `/v1/admin/projects/${projectId}/members`, boss, {
      userId: me.id,
      role: "developer",
    });
  }, 30000);
  afterAll(() => app.close());
  return { sent, call, signIn };
}

const vault = { "x-kaelvik-project": "acme/vault" };

describe("embedding relay with an outside model", () => {
  const { sent, call, signIn } = harness(false);

  it("relays a person's texts with the server's key and names it in llm/info", async () => {
    const dev = await signIn("dev");
    const info = (await call("GET", "/v1/llm/info", dev)).json() as {
      embedding?: { model: string };
    };
    expect(info.embedding).toEqual({ model: "bge-m3" });
    const answer = await call("POST", "/v1/llm/embeddings", dev, {
      model: "other",
      input: ["a", "b"],
    });
    expect(answer.statusCode).toBe(200);
    expect((answer.json() as { data: unknown[] }).data).toHaveLength(2);
    expect(sent.at(-1)).toEqual({
      url: "https://embed.example/v1/embeddings",
      authorization: "Bearer embed-secret",
      model: "bge-m3",
      input: ["a", "b"],
    });
    expect((await call("POST", "/v1/llm/embeddings", undefined, { input: ["a"] })).statusCode).toBe(
      401,
    );
    expect((await call("POST", "/v1/llm/embeddings", dev, { input: [] })).statusCode).toBe(400);
    expect((await call("POST", "/v1/llm/embeddings", dev, { input: [1] })).statusCode).toBe(400);
  });

  it("never sends a restricted project's code to it", async () => {
    const dev = await signIn("dev");
    const info = (await call("GET", "/v1/llm/info", dev, undefined, vault)).json() as {
      restricted?: boolean;
      embedding?: unknown;
    };
    expect(info.restricted).toBe(true);
    expect(info.embedding).toBeUndefined();
    const before = sent.length;
    const refused = await call(
      "POST",
      "/v1/llm/embeddings",
      dev,
      { input: ["secret code"] },
      vault,
    );
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: "project_restricted" });
    expect(sent.length).toBe(before);
  });
});

describe("embedding relay with an internal model", () => {
  const { sent, call, signIn } = harness(true);

  it("serves restricted projects too, without a key when none is set", async () => {
    const dev = await signIn("dev");
    const info = (await call("GET", "/v1/llm/info", dev, undefined, vault)).json() as {
      embedding?: { model: string };
    };
    expect(info.embedding).toEqual({ model: "bge-m3" });
    const answer = await call("POST", "/v1/llm/embeddings", dev, { input: "one" }, vault);
    expect(answer.statusCode).toBe(200);
    expect(sent.at(-1)).toMatchObject({ authorization: null, input: ["one"] });
  });
});
