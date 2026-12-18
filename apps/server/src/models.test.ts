import type { INestApplication } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { AuthService } from "./auth.service.js";
import type { Config } from "./config.js";
import type { DevicePoll, DeviceStart, IdentityProvider } from "./identity.js";
import { mayUse, validModel } from "./models.service.js";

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

const base = {
  key: "main",
  label: "主力模型",
  baseUrl: "https://main.example/v1/",
  model: "big-1",
  keyEnv: "KAELVIK_MODEL_KEY_MAIN",
  contextTokens: 128_000,
  dailyTokens: 0,
  roles: [],
  projects: [],
  inputPrice: 2,
  outputPrice: 8,
  cacheReadPrice: 0.5,
  cacheWritePrice: 2.5,
  isDefault: true,
  enabled: true,
};

describe("validModel", () => {
  it("accepts a well-formed model and normalises it", () => {
    const model = validModel({ ...base, key: "Main" });
    expect(model.key).toBe("main");
    expect(model.baseUrl).toBe("https://main.example/v1");
  });

  it("refuses keys from arbitrary variables, credentials in addresses and unknown roles", () => {
    expect(() => validModel({ ...base, keyEnv: "DATABASE_URL" })).toThrow(/keyEnv/);
    expect(() => validModel({ ...base, baseUrl: "https://u:p@x.example/v1" })).toThrow(
      /credentials/,
    );
    expect(() => validModel({ ...base, baseUrl: "file:///etc/passwd" })).toThrow(/http/);
    expect(() => validModel({ ...base, roles: ["root"] })).toThrow(/roles/);
    expect(() => validModel({ ...base, key: "../x" })).toThrow(/key/);
    expect(() => validModel({ ...base, dailyTokens: -1 })).toThrow(/numbers/);
  });

  it("limits a model by role and project", () => {
    const model = validModel({ ...base, roles: ["admin"], projects: ["acme/erp"] });
    expect(mayUse(model, "admin", "acme/erp")).toBe(true);
    expect(mayUse(model, "member", "acme/erp")).toBe(false);
    expect(mayUse(model, "admin", undefined)).toBe(false);
    expect(mayUse({ ...model, enabled: false }, "admin", "acme/erp")).toBe(false);
  });

  it("keeps a restricted project to internal models", () => {
    const model = validModel({ ...base, internal: true });
    expect(mayUse(model, "member", "acme/vault", true)).toBe(true);
    expect(mayUse({ ...model, internal: false }, "member", "acme/vault", true)).toBe(false);
  });
});

describe("gateway models from the console", () => {
  let app: INestApplication;
  const provider = new Instant();
  const sent: { url: string; authorization: string | null; model: unknown }[] = [];
  const upstream = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model?: unknown };
    sent.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
      model: body.model,
    });
    return new Response(
      JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 600_000, completion_tokens: 100_000 },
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
  const ask = (model: string) => ({ model, messages: [{ role: "user", content: "hi" }] });

  beforeAll(async () => {
    app = await createApp(config, {
      quiet: true,
      provider,
      fetch: upstream,
      env: {
        KAELVIK_MODEL_KEY_MAIN: "main-secret",
        KAELVIK_MODEL_KEY_FAST: "fast-secret",
        KAELVIK_MODEL_KEY_ERP: "erp-secret",
        KAELVIK_MODEL_KEY_INSIDE: "inside-secret",
      },
    });
    await app.getHttpAdapter().getInstance().ready();
  }, 30000);
  afterAll(() => app.close());

  it("lets only administrators manage models, and never shows a key", async () => {
    const boss = await signIn("boss");
    const dev = await signIn("dev");
    expect((await call("PUT", "/v1/admin/models", dev, base)).statusCode).toBe(403);
    expect((await call("PUT", "/v1/admin/models", boss, base)).statusCode).toBe(204);
    const fast = {
      ...base,
      key: "fast",
      label: "快速",
      baseUrl: "https://fast.example/v1",
      model: "small-2",
      keyEnv: "KAELVIK_MODEL_KEY_FAST",
      isDefault: false,
      dailyTokens: 1000,
    };
    expect((await call("PUT", "/v1/admin/models", boss, fast)).statusCode).toBe(204);
    const erp = {
      ...fast,
      key: "erp",
      label: "ERP 专用",
      keyEnv: "KAELVIK_MODEL_KEY_ERP",
      projects: ["acme/erp"],
      dailyTokens: 0,
    };
    expect((await call("PUT", "/v1/admin/models", boss, erp)).statusCode).toBe(204);
    const missing = { ...fast, key: "nokey", keyEnv: "KAELVIK_MODEL_KEY_NONE", roles: ["admin"] };
    expect((await call("PUT", "/v1/admin/models", boss, missing)).statusCode).toBe(204);
    const bad = await call("PUT", "/v1/admin/models", boss, { ...base, keyEnv: "HOME" });
    expect(bad.statusCode).toBe(400);

    const listed = await call("GET", "/v1/admin/models", boss);
    expect(listed.body).not.toContain("secret");
    const models = listed.json() as { key: string; keyPresent: boolean }[];
    expect(models.map((model) => model.key)).toEqual(["main", "erp", "fast", "nokey"]);
    expect(models.find((model) => model.key === "nokey")?.keyPresent).toBe(false);
  });

  it("offers each person the models they may use, by role and project", async () => {
    const dev = await signIn("dev");
    const plain = (await call("GET", "/v1/llm/info", dev)).json() as {
      model: string;
      models: { id: string }[];
    };
    expect(plain.model).toBe("main");
    expect(plain.models.map((model) => model.id)).toEqual(["main", "fast"]);
    const inErp = (
      await call("GET", "/v1/llm/info", dev, undefined, { "x-kaelvik-project": "ACME/erp" })
    ).json() as { models: { id: string }[] };
    expect(inErp.models.map((model) => model.id)).toEqual(["main", "erp", "fast"]);
  });

  it("routes a request to the model asked for, with its own key, and falls back otherwise", async () => {
    const dev = await signIn("dev");
    expect((await call("POST", "/v1/llm/chat/completions", dev, ask("fast"))).statusCode).toBe(200);
    expect(sent.at(-1)).toEqual({
      url: "https://fast.example/v1/chat/completions",
      authorization: "Bearer fast-secret",
      model: "small-2",
    });
    // Not allowed outside its project: the default model answers instead.
    await call("POST", "/v1/llm/chat/completions", dev, ask("erp"));
    expect(sent.at(-1)?.authorization).toBe("Bearer main-secret");
    await call("POST", "/v1/llm/chat/completions", dev, ask("erp"), {
      "x-kaelvik-project": "acme/erp",
    });
    expect(sent.at(-1)?.authorization).toBe("Bearer erp-secret");
    await call("POST", "/v1/llm/chat/completions", dev, ask("erp"), {
      "x-cirqua-project": "acme/erp",
    });
    expect(sent.at(-1)?.authorization).toBe("Bearer erp-secret");
  });

  it("refuses a member who names a registered project they are not in", async () => {
    const boss = await signIn("boss");
    const dev = await signIn("dev");
    expect((await call("POST", "/v1/admin/policy", boss, { procedures: [] })).statusCode).toBe(201);
    const registered = await call("POST", "/v1/admin/projects", boss, { key: "acme/ledger" });
    expect(registered.statusCode).toBe(201);
    const id = (registered.json() as { id: string }).id;
    const header = { "x-kaelvik-project": "acme/ledger" };
    // Not in it yet: the outsider is told no at the gateway, whatever they claim.
    expect((await call("GET", "/v1/llm/info", dev, undefined, header)).statusCode).toBe(403);
    const refused = await call("POST", "/v1/llm/chat/completions", dev, ask("main"), header);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: "not_project_member" });
    // The member passes the same check.
    const self = (await call("GET", "/v1/auth/me", dev)).json() as { id: string };
    expect(
      (
        await call("POST", `/v1/admin/projects/${id}/members`, boss, {
          userId: self.id,
          role: "developer",
        })
      ).statusCode,
    ).toBe(204);
    expect((await call("GET", "/v1/llm/info", dev, undefined, header)).statusCode).toBe(200);
    // A repository nobody registered has no membership to check: the header is a label only.
    expect(
      (await call("GET", "/v1/llm/info", dev, undefined, { "x-kaelvik-project": "acme/free" }))
        .statusCode,
    ).toBe(200);
  });

  it("keeps restricted work on internal models, and refuses while there are none", async () => {
    const boss = await signIn("boss");
    const dev = await signIn("dev");
    // Projects need a published policy to carry roles; an empty one is enough here.
    expect((await call("POST", "/v1/admin/policy", boss, { procedures: [] })).statusCode).toBe(201);
    const registered = await call("POST", "/v1/admin/projects", boss, {
      key: "acme/vault",
      name: "涉密库",
      restricted: true,
    });
    expect(registered.statusCode).toBe(201);
    const id = (registered.json() as { id: string }).id;
    const self = (await call("GET", "/v1/auth/me", dev)).json() as { id: string };
    expect(
      (
        await call("POST", `/v1/admin/projects/${id}/members`, boss, {
          userId: self.id,
          role: "developer",
        })
      ).statusCode,
    ).toBe(204);

    // Nothing is internal yet: the project is told so instead of being silently answered.
    const sealed = (
      await call("GET", "/v1/llm/info", dev, undefined, { "x-kaelvik-project": "acme/vault" })
    ).json() as { enabled: boolean; restricted?: boolean };
    expect(sealed).toEqual({ enabled: false, restricted: true });
    const before = sent.length;
    const refused = await call("POST", "/v1/llm/chat/completions", dev, ask("main"), {
      "x-kaelvik-project": "acme/vault",
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: "project_restricted" });
    expect(sent.length).toBe(before);

    // An internal model becomes the only one the project may use.
    const inside = {
      ...base,
      key: "inside",
      label: "内网模型",
      baseUrl: "https://inside.example/v1",
      model: "local-1",
      keyEnv: "KAELVIK_MODEL_KEY_INSIDE",
      isDefault: false,
      internal: true,
    };
    expect((await call("PUT", "/v1/admin/models", boss, inside)).statusCode).toBe(204);
    const info = (
      await call("GET", "/v1/llm/info", dev, undefined, { "x-kaelvik-project": "acme/vault" })
    ).json() as { model: string; models: { id: string }[]; restricted?: boolean };
    expect(info.restricted).toBe(true);
    expect(info.models.map((model) => model.id)).toEqual(["inside"]);
    // Even asking for an outside model the request lands on the internal one.
    expect(
      (
        await call("POST", "/v1/llm/chat/completions", dev, ask("main"), {
          "x-kaelvik-project": "acme/vault",
        })
      ).statusCode,
    ).toBe(200);
    expect(sent.at(-1)).toEqual({
      url: "https://inside.example/v1/chat/completions",
      authorization: "Bearer inside-secret",
      model: "local-1",
    });
    // Away from the restricted project the usual models answer as before.
    const plain = (await call("GET", "/v1/llm/info", dev)).json() as {
      restricted?: boolean;
      models: { id: string }[];
    };
    expect(plain.restricted).toBeUndefined();

    // Lifting the flag opens the usual models again.
    expect(
      (await call("PUT", `/v1/admin/projects/${id}`, boss, { restricted: false })).statusCode,
    ).toBe(204);
    const open = (
      await call("GET", "/v1/llm/info", dev, undefined, { "x-kaelvik-project": "acme/vault" })
    ).json() as { models: { id: string }[]; restricted?: boolean };
    expect(open.restricted).toBeUndefined();
    expect(open.models.length).toBeGreaterThan(1);
  });

  it("stops a person at a model's own daily allowance without blocking the others", async () => {
    const dev = await signIn("dev");
    // The earlier request to "fast" used 700k tokens, far past its 1000.
    const before = sent.length;
    const refused = await call("POST", "/v1/llm/chat/completions", dev, ask("fast"));
    expect(refused.statusCode).toBe(403);
    expect(sent.length).toBe(before);
    expect((await call("POST", "/v1/llm/chat/completions", dev, ask("main"))).statusCode).toBe(200);
  });

  it("reports cost per model from its prices", async () => {
    const boss = await signIn("boss");
    const costs = (await call("GET", "/v1/admin/usage/models?days=1", boss)).json() as {
      model: string;
      requests: number;
      cost: number;
    }[];
    const main = costs.find((row) => row.model === "main");
    // Two requests of 600k in and 100k out at 2 and 8 per million.
    expect(main).toMatchObject({ requests: 2, cost: 2 * (1.2 + 0.8) });
    expect((await call("GET", "/v1/admin/usage/models", await signIn("dev"))).statusCode).toBe(403);
  });

  it("tests a model's connection and removes models", async () => {
    const boss = await signIn("boss");
    const ok = (await call("POST", "/v1/admin/models/test", boss, base)).json() as { ok: boolean };
    expect(ok.ok).toBe(true);
    const missing = (
      await call("POST", "/v1/admin/models/test", boss, {
        ...base,
        keyEnv: "KAELVIK_MODEL_KEY_NONE",
      })
    ).json() as { ok: boolean; message: string };
    expect(missing).toMatchObject({ ok: false });
    expect(missing.message).toContain("KAELVIK_MODEL_KEY_NONE");
    expect((await call("DELETE", "/v1/admin/models/nokey", boss)).statusCode).toBe(204);
    expect((await call("DELETE", "/v1/admin/models/nokey", boss)).statusCode).toBe(404);
  });
});
