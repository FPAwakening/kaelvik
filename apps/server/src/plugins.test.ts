import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { INestApplication } from "@nestjs/common";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import type { Config } from "./config.js";
import type { Database } from "./database.js";
import { loadPlugins, PLUGIN_TOKENS } from "./plugins.js";

/** Tests sign plugins with a throwaway key and name it in KAELVIK_SERVER_PLUGIN_KEY. */
const pair = generateKeyPairSync("ed25519");
const testKey = {
  private: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  public: Buffer.from(pair.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString(
    "hex",
  ),
};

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
  members: [],
  sessionDays: 30,
  auditRetentionDays: 0,
  replayRetentionDays: 0,
  adminDir: undefined,
  model: undefined,
  bundleValidityDays: 7,
  runner: { concurrency: 2, timeoutMinutes: 30 },
};

/** A fixture plugin on disk, as an operator would mount one: no kaelvik code, only the named tokens. */
function fixture(dir: string, token: string = PLUGIN_TOKENS.auth): string {
  const path = join(dir, "plugin-fixture.mjs");
  writeFileSync(
    path,
    `import { Body, Controller, Get, Inject, Post, Req } from "@nestjs/common";
class Ping {
  constructor(auth) {
    this.auth = auth;
  }
  async ping(request) {
    const caller = await this.auth.requireAdmin(request);
    return { who: caller.label };
  }
  async echo(body) {
    return { seen: body };
  }
}
Inject("${token}")(Ping, undefined, 0);
Req()(Ping.prototype, "ping", 0);
Get("ping")(Ping.prototype, "ping", Object.getOwnPropertyDescriptor(Ping.prototype, "ping"));
Body()(Ping.prototype, "echo", 0);
Post("echo")(Ping.prototype, "echo", Object.getOwnPropertyDescriptor(Ping.prototype, "echo"));
Controller("v1/plugin-test")(Ping);
export const serverPlugin = { name: "fixture", controllers: [Ping] };
`,
  );
  signPlugin(path);
  return path;
}

/** Writes the detached `<plugin>.sig` the loader checks when a key is configured. */
function signPlugin(path: string, key = testKey.private): void {
  const signature = sign(null, readFileSync(path), createPrivateKey(key)).toString("hex");
  writeFileSync(`${path}.sig`, `${signature}\n`);
}
const keyed = { KAELVIK_SERVER_PLUGIN_KEY: testKey.public };

describe("server plugins", () => {
  const dir = mkdtempSync(join(tmpdir(), "kaelvik-ext-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("loads nothing when KAELVIK_SERVER_PLUGINS is unset", async () => {
    const loaded = await loadPlugins({});
    expect(loaded).toEqual({
      names: [],
      controllers: [],
      providers: [],
      identityProviders: [],
      admission: [],
      refused: [],
    });
  });

  it("rejects a plugin that does not export the contract", async () => {
    const bad = join(dir, "bad.mjs");
    writeFileSync(bad, "export const nothing = 1;\n");
    signPlugin(bad);
    await expect(loadPlugins({ KAELVIK_SERVER_PLUGINS: bad })).rejects.toThrow("bad.mjs");
  });

  it("mounts the plugin's controllers into the application", { timeout: 30000 }, async () => {
    const app: INestApplication = await createApp(config, {
      quiet: true,
      env: {
        KAELVIK_SERVER_PLUGINS: fixture(dir),
        ...keyed,
      },
    });
    try {
      const response = await app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: "GET",
          url: "/v1/plugin-test/ping",
          headers: { authorization: `Bearer ${config.adminToken}` },
        });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ who: "emergency-admin" });
      expect(app.get(PLUGIN_TOKENS.directory)).toBeDefined();
      expect(app.get(PLUGIN_TOKENS.replay)).toBeDefined();
      expect(app.get(PLUGIN_TOKENS.projects)).toBeDefined();
      expect(app.get(PLUGIN_TOKENS.policies)).toBeDefined();
      const scimJson = await app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: "POST",
          url: "/v1/plugin-test/echo",
          headers: { "content-type": "application/scim+json" },
          payload: { userName: "ada@example.test" },
        });
      expect(scimJson.statusCode).toBe(201);
      expect(scimJson.json()).toEqual({ seen: JSON.stringify({ userName: "ada@example.test" }) });
      // Browser-form bodies reach handlers as parsed fields, not silence.
      const form = await app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: "POST",
          url: "/v1/plugin-test/echo",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          payload: "userName=ada%40example.test&password=a+b",
        });
      expect(form.statusCode).toBe(201);
      expect(form.json()).toEqual({ seen: { userName: "ada@example.test", password: "a b" } });
      const refused = await app.getHttpAdapter().getInstance().inject({
        method: "GET",
        url: "/v1/plugin-test/ping",
      });
      expect(refused.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  /** A fixture plugin offering one sign-in source, like a directory connector would. */
  function identityFixture(name = "corpdir"): string {
    const path = join(dir, "plugin-identity.mjs");
    writeFileSync(
      path,
      `let pending = null;
const source = {
  name: "${name}",
  async start() {
    pending = { deviceCode: "dc-1", answered: false };
    return {
      deviceCode: "dc-1",
      userCode: "UC-1",
      verificationUri: "https://signin.example/enter",
      interval: 0,
      expiresIn: 900,
    };
  },
  async poll(deviceCode) {
    if (deviceCode !== "dc-1" || pending === null || !pending.answered) return { status: "pending" };
    return { status: "ok", identity: { externalId: "42", login: "ada", name: "Ada Corp" } };
  },
};
source.answer = () => { if (pending) pending.answered = true; };
export const serverPlugin = { name: "identity-fixture", identityProviders: [source] };
`,
    );
    signPlugin(path);
    return path;
  }

  it("signs people in through a plugin-provided source the configuration names", {
    timeout: 30000,
  }, async () => {
    const app: INestApplication = await createApp(
      { ...config, authProvider: "corpdir" },
      {
        quiet: true,
        env: {
          KAELVIK_SERVER_PLUGINS: identityFixture(),
          ...keyed,
        },
      },
    );
    try {
      const started = await app.getHttpAdapter().getInstance().inject({
        method: "POST",
        url: "/v1/auth/device/start",
      });
      expect(started.statusCode).toBe(200);
      // The start answers what the plugin's source said - its own verification
      // address, not anything the control plane knows about.
      expect(started.json()).toMatchObject({ verificationUri: "https://signin.example/enter" });
    } finally {
      await app.close();
    }
  });

  it("refuses to start when the configuration names a source nothing provides", async () => {
    await expect(
      createApp({ ...config, authProvider: "nosuch" }, { quiet: true, env: {} }),
    ).rejects.toThrow("nosuch");
  });

  it("a lone plugin-provided source is the way in when nothing built-in is configured", {
    timeout: 30000,
  }, async () => {
    const app: INestApplication = await createApp(config, {
      quiet: true,
      env: {
        KAELVIK_SERVER_PLUGINS: identityFixture(),
        ...keyed,
      },
    });
    try {
      const started = await app.getHttpAdapter().getInstance().inject({
        method: "POST",
        url: "/v1/auth/device/start",
      });
      expect(started.json()).toMatchObject({ verificationUri: "https://signin.example/enter" });
    } finally {
      await app.close();
    }
  });

  it("with a key configured, refuses a plugin with no detached signature, and one whose bytes changed after signing", async () => {
    const unsigned = join(dir, "unsigned.mjs");
    writeFileSync(unsigned, 'export const serverPlugin = { name: "unsigned", controllers: [] };\n');
    const none = await loadPlugins({ KAELVIK_SERVER_PLUGINS: unsigned, ...keyed });
    expect(none.names).toEqual([]);
    expect(none.refused).toEqual([{ plugin: unsigned, reason: "unsigned" }]);

    const tampered = join(dir, "tampered.mjs");
    writeFileSync(tampered, 'export const serverPlugin = { name: "original", controllers: [] };\n');
    signPlugin(tampered);
    writeFileSync(tampered, 'export const serverPlugin = { name: "tampered", controllers: [] };\n');
    const changed = await loadPlugins({ KAELVIK_SERVER_PLUGINS: tampered, ...keyed });
    expect(changed.names).toEqual([]);
    expect(changed.refused).toEqual([{ plugin: tampered, reason: "signature_mismatch" }]);
  });

  it("refuses a plugin signed by a key other than the configured one", async () => {
    const other = generateKeyPairSync("ed25519")
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    const foreign = join(dir, "foreign.mjs");
    writeFileSync(foreign, 'export const serverPlugin = { name: "foreign", controllers: [] };\n');
    signPlugin(foreign, other);
    const result = await loadPlugins({ KAELVIK_SERVER_PLUGINS: foreign, ...keyed });
    expect(result.names).toEqual([]);
    expect(result.refused).toEqual([{ plugin: foreign, reason: "signature_mismatch" }]);
  });

  it("loads a plugin whose detached signature verifies", async () => {
    const good = join(dir, "good.mjs");
    writeFileSync(good, 'export const serverPlugin = { name: "good", controllers: [] };\n');
    signPlugin(good);
    const result = await loadPlugins({ KAELVIK_SERVER_PLUGINS: good, ...keyed });
    expect(result.names).toEqual(["good"]);
    expect(result.refused).toEqual([]);
  });

  it("loads an unsigned plugin when no key is configured", async () => {
    const plain = join(dir, "plain.mjs");
    writeFileSync(plain, 'export const serverPlugin = { name: "plain", controllers: [] };\n');
    const result = await loadPlugins({ KAELVIK_SERVER_PLUGINS: plain });
    expect(result.names).toEqual(["plain"]);
    expect(result.refused).toEqual([]);
  });

  it("refuses a malformed signing key at start", async () => {
    await expect(loadPlugins({ KAELVIK_SERVER_PLUGIN_KEY: "not-hex" })).rejects.toThrow(
      "KAELVIK_SERVER_PLUGIN_KEY",
    );
  });

  it("an admission check a plugin offers can refuse adding an account", {
    timeout: 30000,
  }, async () => {
    const path = join(dir, "admission.mjs");
    writeFileSync(
      path,
      `export const serverPlugin = {
  name: "cap",
  admission: [({ activeAccounts }) => (activeAccounts >= 1 ? "full" : undefined)],
};
`,
    );
    const app: INestApplication = await createApp(config, {
      quiet: true,
      env: { KAELVIK_SERVER_PLUGINS: path },
    });
    try {
      const add = (login: string) =>
        app
          .getHttpAdapter()
          .getInstance()
          .inject({
            method: "POST",
            url: "/v1/admin/accounts",
            headers: { authorization: `Bearer ${config.adminToken}` },
            payload: { login, password: "password-for-tests", role: "member" },
          });
      const first = await add("first");
      expect(first.statusCode).toBeLessThan(300);
      const second = await add("second");
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: "admission_refused", message: "full" });
    } finally {
      await app.close();
    }
  });

  it("gives plugins tenant-scoped, parameterized queries", { timeout: 30000 }, async () => {
    const app: INestApplication = await createApp(config, { quiet: true, env: {} });
    try {
      const db = app.get(PLUGIN_TOKENS.database) as Database;
      const rows = await db.query<{ n: number; t: string }>(
        db.defaultOrg,
        "select $1::int as n, $2::text as t",
        [7, "x'); drop table users; --"],
      );
      expect(rows).toEqual([{ n: 7, t: "x'); drop table users; --" }]);
      const [scope] = await db.query<{ org: string }>(
        db.defaultOrg,
        "select current_setting('kaelvik.org') as org",
      );
      expect(scope?.org).toBe(db.defaultOrg);
      await expect(db.query(db.defaultOrg, "select $2::int", [1])).rejects.toThrow("$2");
    } finally {
      await app.close();
    }
  });
});
