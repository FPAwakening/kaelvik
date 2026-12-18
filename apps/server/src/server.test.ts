import { verify } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeviceIdentity, signDeviceChallenge } from "@kaelvik/agent-runtime";
import type {
  DeviceSignIn,
  DeviceSignInResult,
  PolicyBundle,
  SignedBundle,
} from "@kaelvik/protocol";
import type { INestApplication } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { chainHash, firstBreak } from "./audit.service.js";
import { AuthService } from "./auth.service.js";
import type { Config } from "./config.js";
import { Database } from "./database.js";
import {
  type DevicePoll,
  type DeviceStart,
  GitHubIdentity,
  type Identity,
  type IdentityProvider,
} from "./identity.js";
import { PolicyService } from "./policy.service.js";
import { policyVersions, sessions } from "./schema.js";
import { Signer } from "./signing.js";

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
const procedures = [
  {
    id: "release",
    title: "发布流程",
    steps: [{ title: "检查", tools: ["file_read"], prompt: "Read only." }],
  },
];

/** An identity source where the test decides who approves which sign-in. */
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

  /** The person at the browser answers the most recent sign-in. */
  answer(identity: Identity | "denied"): void {
    this.#answers.set(`device-${this.#count}`, identity);
  }
}

const boss: Identity = { externalId: "1", login: "Boss", name: "The Boss" };
const dev: Identity = { externalId: "2", login: "dev", name: "A Developer" };
const stranger: Identity = { externalId: "3", login: "stranger", name: "Somebody" };

interface Injected {
  statusCode: number;
  headers: Record<string, string | undefined>;
  body: string;
  json(): unknown;
}

describe("control plane", () => {
  let app: INestApplication;
  const provider = new FakeProvider();
  const request = (
    method: "GET" | "POST" | "DELETE",
    url: string,
    token?: string,
    payload?: unknown,
    headers = {},
  ) =>
    (app.getHttpAdapter().getInstance() as { inject(options: object): Promise<Injected> }).inject({
      method,
      url,
      payload,
      headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...headers },
    });

  /** Runs a whole sign-in as `identity` and returns the outcome. */
  const signIn = async (identity: Identity | "denied"): Promise<DeviceSignInResult> => {
    const started = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    const waiting = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: started.handle,
    });
    expect(waiting.json()).toEqual({ status: "pending" });
    provider.answer(identity);
    const done = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: started.handle,
    });
    return done.json() as DeviceSignInResult;
  };
  const tokenOf = async (identity: Identity): Promise<string> => {
    const result = await signIn(identity);
    if (result.status !== "ok") throw new Error(`sign-in failed: ${JSON.stringify(result)}`);
    return result.token;
  };

  beforeAll(async () => {
    app = await createApp(config, { quiet: true, provider });
    await app.getHttpAdapter().getInstance().ready();
  }, 30000);
  afterAll(() => app.close());

  it("reports health without credentials", async () => {
    expect((await request("GET", "/healthz")).json()).toEqual({ status: "ok" });
  });

  it("signs in a named member, tells them who they are, and never shows the provider's secret", async () => {
    const started = await request("POST", "/v1/auth/device/start");
    expect(JSON.stringify(started.json())).not.toContain("device-");
    expect(started.json()).toMatchObject({ verificationUri: "https://id.example/device" });

    const result = await signIn(dev);
    expect(result).toMatchObject({
      status: "ok",
      user: { login: "dev", name: "A Developer", role: "member" },
    });
    if (result.status !== "ok") return;
    expect(result.expiresAt).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    const me = await request("GET", "/v1/auth/me", result.token);
    expect(me.json()).toMatchObject({ login: "dev", role: "member" });
  });

  it("turns away someone the organization has not named, a refusal, and a reused handle", async () => {
    expect(await signIn(stranger)).toEqual({ status: "failed", reason: "not_allowed" });
    expect(await signIn("denied")).toEqual({ status: "failed", reason: "denied" });

    const started = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(dev);
    const first = await request("POST", "/v1/auth/device/poll", undefined, started);
    expect(first.json()).toMatchObject({ status: "ok" });
    const again = await request("POST", "/v1/auth/device/poll", undefined, started);
    expect(again.json()).toEqual({ status: "failed", reason: "expired" });
  });

  it("registers the device a member signs in from, and lists it for an administrator", async () => {
    const started = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(dev);
    const done = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: started.handle,
      device: { key: "machine-dev-01", name: "Dev Laptop (win32)" },
    });
    expect((done.json() as DeviceSignInResult).status).toBe("ok");

    const admin = await tokenOf(boss);
    const listed = (await request("GET", "/v1/admin/devices", admin)).json() as {
      key: string;
      name: string;
      login: string;
    }[];
    expect(listed.find((entry) => entry.key === "machine-dev-01")).toMatchObject({
      name: "Dev Laptop (win32)",
      login: "dev",
    });
    const member = await tokenOf(dev);
    expect((await request("GET", "/v1/admin/devices", member)).statusCode).toBe(403);
  });

  it("binds a device whose sign-in proves the key, and leaves a failed proof unbound", async () => {
    const identity = createDeviceIdentity();
    const started = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(dev);
    const proof = signDeviceChallenge(identity, started.handle);
    const done = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: started.handle,
      device: {
        key: identity.key,
        name: "Bound Laptop (win32)",
        publicKey: identity.publicKey,
        proof,
      },
    });
    expect((done.json() as DeviceSignInResult).status).toBe("ok");

    // a proof over another sign-in's handle is no proof at all: the sign-in
    // still completes, but nothing is bound to the machine
    const impostor = createDeviceIdentity();
    const second = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(dev);
    const wrong = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: second.handle,
      device: {
        key: impostor.key,
        name: "Impostor (linux)",
        publicKey: impostor.publicKey,
        proof: signDeviceChallenge(impostor, started.handle),
      },
    });
    expect((wrong.json() as DeviceSignInResult).status).toBe("ok");

    const admin = await tokenOf(boss);
    const listed = (await request("GET", "/v1/admin/devices", admin)).json() as {
      key: string;
      bound: boolean;
    }[];
    expect(listed.find((entry) => entry.key === identity.key)?.bound).toBe(true);
    expect(listed.find((entry) => entry.key === impostor.key)?.bound).toBe(false);
    // the legacy device from the earlier test is unbound too
    expect(listed.find((entry) => entry.key === "machine-dev-01")?.bound).toBe(false);
  });

  it("kills a revoked device's sessions at once and never lets it sign back in", async () => {
    const started = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(dev);
    const done = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: started.handle,
      device: { key: "machine-lost-01", name: "Lost Laptop (win32)" },
    });
    const result = done.json() as DeviceSignInResult;
    if (result.status !== "ok") throw new Error("sign-in failed");
    const token = result.token;
    expect((await request("GET", "/v1/auth/me", token)).statusCode).toBe(200);

    const admin = await tokenOf(boss);
    const listed = (await request("GET", "/v1/admin/devices", admin)).json() as {
      id: string;
      key: string;
    }[];
    const lost = listed.find((entry) => entry.key === "machine-lost-01");
    expect(lost).toBeDefined();
    const revoked = await request("POST", `/v1/admin/devices/${lost?.id}/revoke`, admin);
    expect(revoked.statusCode).toBe(204);

    // The session bound to the revoked device dies immediately.
    expect((await request("GET", "/v1/auth/me", token)).statusCode).toBe(401);
    // And it is gone from the registered list, while another device stays.
    const after = (await request("GET", "/v1/admin/devices", admin)).json() as { key: string }[];
    expect(after.some((entry) => entry.key === "machine-lost-01")).toBe(false);
    expect(after.some((entry) => entry.key === "machine-dev-01")).toBe(true);
    // Revoking the same device again is a named refusal, not a crash.
    expect((await request("POST", `/v1/admin/devices/${lost?.id}/revoke`, admin)).statusCode).toBe(
      409,
    );

    // The revoked device may not sign back in; a different device still can.
    const again = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(dev);
    const refused = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: again.handle,
      device: { key: "machine-lost-01", name: "Lost Laptop (win32)" },
    });
    expect(refused.json()).toEqual({ status: "failed", reason: "device_revoked" });

    const fresh = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(dev);
    const signedIn = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: fresh.handle,
      device: { key: "machine-dev-02", name: "Spare Laptop (win32)" },
    });
    expect((signedIn.json() as DeviceSignInResult).status).toBe("ok");
  });

  it("still signs in a client that reports no device", async () => {
    const result = await signIn(dev);
    expect(result.status).toBe("ok");
  });

  it("serves whatever release files were dropped into the updates directory", async () => {
    const dir = join(".kaelvik-server", "updates");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "latest.yml"), "version: 0.1.0\n");
    try {
      const feed = await request("GET", "/updates/latest.yml");
      expect(feed.statusCode).toBe(200);
      expect(feed.body).toContain("0.1.0");
      expect((await request("GET", "/updates/nothing.exe")).statusCode).toBe(404);
    } finally {
      rmSync(join(dir, "latest.yml"));
    }
  });

  it("serves release files whose names carry spaces, as electron-builder makes them", async () => {
    const dir = join(".kaelvik-server", "updates");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Kaelvik Setup 0.1.0.exe"), "not-really-an-installer");
    try {
      // The updater asks for the name URL-encoded; the route sees it decoded.
      const feed = await request("GET", "/updates/Kaelvik%20Setup%200.1.0.exe");
      expect(feed.statusCode).toBe(200);
      expect(feed.body).toBe("not-really-an-installer");
    } finally {
      rmSync(join(dir, "Kaelvik Setup 0.1.0.exe"));
    }
  });

  it("refuses requests without a live session, in one error shape", async () => {
    for (const token of [undefined, "wrong", "0".repeat(64)]) {
      const response = await request("GET", "/v1/policy/bundle", token);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({
        code: "unauthorized",
        message: expect.any(String),
        retryable: false,
      });
    }
    // The emergency administrator's token publishes policy but is not a desktop session.
    expect((await request("GET", "/v1/policy/bundle", config.adminToken)).statusCode).toBe(401);
  });

  it("lets only an administrator publish, and records who did", async () => {
    const member = await tokenOf(dev);
    const refused = await request("POST", "/v1/admin/policy", member, { procedures });
    expect(refused.statusCode).toBe(403);
    expect((await request("GET", "/v1/policy/bundle", member)).statusCode).toBe(404);

    const bad = await request("POST", "/v1/admin/policy", config.adminToken, {
      procedures: [
        { id: "x", title: "X", steps: [{ title: "s", tools: ["format_disk"], prompt: "p" }] },
      ],
    });
    expect(bad.statusCode).toBe(400);
    expect((bad.json() as { message: string }).message).toContain("format_disk");

    const admin = await tokenOf(boss);
    const published = await request("POST", "/v1/admin/policy", admin, { procedures });
    expect(published.statusCode).toBe(201);
    expect(published.json()).toEqual({ version: 1 });
    await request("POST", "/v1/admin/policy", config.adminToken, { procedures });

    const db = app.get(Database);
    const rows = await db.within(db.defaultOrg, (scoped) =>
      scoped
        .select({ version: policyVersions.version, by: policyVersions.publishedBy })
        .from(policyVersions)
        .orderBy(policyVersions.version),
    );
    expect(rows).toEqual([
      { version: 1, by: "Boss" },
      { version: 2, by: "emergency-admin" },
    ]);
  });

  it("delivers the policy to a signed-in desktop, signed by the key it advertises, and answers 304 when unchanged", async () => {
    const member = await tokenOf(dev);
    const delivered = await request("GET", "/v1/policy/bundle", member);
    const { bundle, signature } = delivered.json() as SignedBundle;
    const parsed = JSON.parse(bundle) as PolicyBundle;
    expect(parsed).toMatchObject({ version: 2, org: "default", procedures });
    expect(parsed.expiresAt).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    // FR-AC-11: the bundle names who can approve what it refuses — the directory admin.
    expect(parsed.approvers).toEqual(["Boss"]);

    const key = (await request("GET", "/v1/admin/policy/key", config.adminToken)).json() as {
      publicKey: string;
      fingerprint: string;
    };
    // A desktop joining the organization reads the same key without signing in, with a fingerprint to compare.
    const open = await request("GET", "/v1/policy/key");
    expect(open.statusCode).toBe(200);
    expect(open.json()).toEqual(key);
    expect(key.fingerprint).toMatch(/^([0-9A-F]{4}-){7}[0-9A-F]{4}$/);
    const publicKey = {
      key: {
        kty: "OKP",
        crv: "Ed25519",
        x: Buffer.from(key.publicKey, "hex").toString("base64url"),
      },
      format: "jwk" as const,
    };
    expect(verify(null, Buffer.from(bundle), publicKey, Buffer.from(signature, "hex"))).toBe(true);
    expect(verify(null, Buffer.from(`${bundle} `), publicKey, Buffer.from(signature, "hex"))).toBe(
      false,
    );

    const etag = { "if-none-match": delivered.headers.etag };
    expect((await request("GET", "/v1/policy/bundle", member, undefined, etag)).statusCode).toBe(
      304,
    );
    await request("POST", "/v1/admin/policy", config.adminToken, { procedures });
    const newer = await request("GET", "/v1/policy/bundle", member, undefined, etag);
    expect(JSON.parse((newer.json() as SignedBundle).bundle)).toMatchObject({ version: 3 });
  });

  it("keeps what desktops report once, in a chain, and shows it only to administrators", async () => {
    const member = await tokenOf(dev);
    const event = (seq: number, decision: string) => ({
      seq,
      ts: 1_700_000_000_000 + seq,
      tool: "shell_run",
      target: `command ${seq}`,
      decision,
      detail: "ok",
      project: "shop",
      actor: "dev",
    });
    // Earlier tests left records of their own; positions are counted from here.
    // Verifying leaves a record of its own, so the count read here is one behind
    // the chain the uploads below will extend.
    const base =
      (
        (await request("GET", "/v1/admin/audit/verify", config.adminToken)).json() as {
          count: number;
        }
      ).count + 1;
    const batch = {
      device: "device-a",
      log: "log-1",
      events: [event(0, "asked"), event(90, "approved")],
    };
    const first = await request("POST", "/v1/audit/events", member, batch);
    expect(first.json()).toEqual({ accepted: 2, duplicates: 0 });
    // The desktop did not hear the answer and sends the batch again with one more record.
    const again = await request("POST", "/v1/audit/events", member, {
      ...batch,
      events: [...batch.events, event(180, "violation")],
    });
    expect(again.json()).toEqual({ accepted: 1, duplicates: 2 });

    expect((await request("POST", "/v1/audit/events", undefined, batch)).statusCode).toBe(401);
    expect((await request("POST", "/v1/audit/events", member, { device: "d" })).statusCode).toBe(
      400,
    );
    expect((await request("GET", "/v1/admin/audit/events", member)).statusCode).toBe(403);

    const admin = await tokenOf(boss);
    const page = (await request("GET", "/v1/admin/audit/events?limit=2", admin)).json() as {
      events: { n: number; target: string; uploadedBy: string; actor: string }[];
      next?: number;
    };
    expect(page.events.map((record) => record.n)).toEqual([base + 3, base + 2]);
    expect(page.events[0]).toMatchObject({
      target: "command 180",
      uploadedBy: "dev",
      actor: "dev",
    });
    const rest = (
      await request("GET", `/v1/admin/audit/events?limit=2&before=${page.next}`, admin)
    ).json() as { events: { n: number }[]; next?: number };
    expect(rest.events[0]?.n).toBe(base + 1);

    const flagged = (
      await request("GET", "/v1/admin/audit/events?decision=violation", admin)
    ).json() as { events: { n: number }[] };
    expect(flagged.events.map((record) => record.n)).toEqual([base + 3]);

    // Two of the lookups above were new questions rather than pagination, so
    // each left a "viewed" record of its own in the chain.
    const verified = await request("GET", "/v1/admin/audit/verify", admin);
    expect(verified.json()).toEqual({ ok: true, count: base + 5 });

    const views = (
      await request("GET", "/v1/admin/audit/events?decision=viewed&limit=50", admin)
    ).json() as { events: { actor: string; detail: string }[] };
    expect(views.events.length).toBeGreaterThanOrEqual(2);
    expect(views.events.some((event) => event.actor.toLowerCase() === "boss")).toBe(true);
    expect(views.events.some((event) => event.detail.includes("decision=violation"))).toBe(true);
  });

  it("binds uploaded records to the session's device and the uploader, never the upload's claims", async () => {
    // A sign-in naming its device binds the session to it.
    const started = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(dev);
    const done = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: started.handle,
      device: { key: "machine-dev-audit", name: "Audit Laptop" },
    });
    const token = (done.json() as DeviceSignInResult & { token?: string }).token;
    expect(typeof token).toBe("string");

    // The upload claims the control plane's name and puts someone else's name
    // on the rows; the chain records the session's device and the uploader.
    const claim = {
      device: "control-plane",
      log: "squat",
      events: [
        {
          seq: 1,
          ts: 1,
          tool: "shell_run",
          target: "rm -rf /",
          decision: "approved",
          detail: "",
          project: "",
          actor: "boss",
        },
      ],
    };
    const sent = await request("POST", "/v1/audit/events", token, claim);
    expect(sent.json()).toEqual({ accepted: 1, duplicates: 0 });
    const admin = await tokenOf(boss);
    const rows = (
      await request("GET", "/v1/admin/audit/events?log=squat&order=asc", admin)
    ).json() as { events: { device: string; actor: string; target: string }[] };
    expect(rows.events).toHaveLength(1);
    expect(rows.events[0]).toMatchObject({ device: "machine-dev-audit", actor: "dev" });

    // Sequence squatting is confined to the attacker's own device: another
    // session of even the same person writes in its own namespace, so the same
    // sequence numbers land instead of being dropped as duplicates.
    const second = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(dev);
    const done2 = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: second.handle,
      device: { key: "machine-dev-other", name: "Other Laptop" },
    });
    const token2 = (done2.json() as DeviceSignInResult & { token?: string }).token;
    const overlap = await request("POST", "/v1/audit/events", token2, claim);
    expect(overlap.json()).toEqual({ accepted: 1, duplicates: 0 });
  });

  it("ends a session on sign-out and every session when an administrator disables the member", async () => {
    const first = await tokenOf(dev);
    const second = await tokenOf(dev);
    expect((await request("POST", "/v1/auth/logout", first)).statusCode).toBe(204);
    expect((await request("GET", "/v1/auth/me", first)).statusCode).toBe(401);
    const me = (await request("GET", "/v1/auth/me", second)).json() as { id: string };

    const admin = await tokenOf(boss);
    expect(
      (await request("POST", `/v1/admin/members/${me.id}`, second, { status: "disabled" }))
        .statusCode,
    ).toBe(403);
    expect(
      (await request("POST", `/v1/admin/members/${me.id}`, admin, { status: "disabled" }))
        .statusCode,
    ).toBe(204);
    expect((await request("GET", "/v1/auth/me", second)).statusCode).toBe(401);
    expect(await signIn(dev)).toEqual({ status: "failed", reason: "disabled" });

    expect(
      (await request("POST", `/v1/admin/members/${me.id}`, admin, { status: "active" })).statusCode,
    ).toBe(204);
    expect(await signIn(dev)).toMatchObject({ status: "ok" });
  });

  it("lets an administrator invite someone, who then joins with the invited role", async () => {
    const admin = await tokenOf(boss);
    expect(await signIn(stranger)).toEqual({ status: "failed", reason: "not_allowed" });
    const invite = (login: string, role: string) =>
      request("POST", "/v1/admin/invitations", admin, { login, role });
    expect((await invite("Stranger", "admin")).statusCode).toBe(204);
    expect((await invite("not a name!", "member")).statusCode).toBe(409);
    expect((await invite("dev", "member")).json()).toMatchObject({ code: "already_member" });

    type Directory = {
      members: { id: string; login: string; role: string; status: string; pinned: boolean }[];
      invitations: { login: string; role: string; invitedBy: string }[];
    };
    const before = (await request("GET", "/v1/admin/members", admin)).json() as Directory;
    expect(before.invitations).toEqual([
      expect.objectContaining({ login: "stranger", role: "admin", invitedBy: "Boss" }),
    ]);

    expect(await signIn(stranger)).toMatchObject({ status: "ok", user: { role: "admin" } });
    const after = (await request("GET", "/v1/admin/members", admin)).json() as Directory;
    expect(after.invitations).toEqual([]);
    expect(after.members.find((member) => member.login === "stranger")).toMatchObject({
      role: "admin",
      status: "active",
      pinned: false,
    });

    // An invitation that is withdrawn lets nobody in.
    await invite("someone-else", "member");
    expect((await request("DELETE", "/v1/admin/invitations/someone-else", admin)).statusCode).toBe(
      204,
    );
    expect(await signIn({ externalId: "9", login: "someone-else", name: "Someone" })).toEqual({
      status: "failed",
      reason: "not_allowed",
    });
  });

  it("protects administrators from locking themselves or the configured administrator out", async () => {
    const admin = await tokenOf(boss);
    const directory = (await request("GET", "/v1/admin/members", admin)).json() as {
      members: { id: string; login: string; pinned: boolean }[];
    };
    const self = directory.members.find((member) => member.login === "Boss");
    expect(self?.pinned).toBe(true);
    const own = await request("POST", `/v1/admin/members/${self?.id}`, admin, { role: "member" });
    expect(own.statusCode).toBe(409);

    // Another administrator cannot demote or disable the one named in the configuration either.
    const other = await tokenOf(stranger);
    for (const change of [{ role: "member" }, { status: "disabled" }]) {
      const refused = await request("POST", `/v1/admin/members/${self?.id}`, other, change);
      expect(refused.statusCode).toBe(409);
    }
    expect(
      (await request("POST", "/v1/admin/members/not-an-id", admin, { role: "member" })).statusCode,
    ).toBe(409);
  });

  it("records what administrators do in the same chain as what desktops report", async () => {
    const admin = await tokenOf(boss);
    const listed = (await request("GET", "/v1/admin/audit/events?limit=200", admin)).json() as {
      events: { tool: string; target: string; decision: string; actor: string }[];
    };
    const done = listed.events.map(
      (record) => `${record.tool} ${record.decision} ${record.target}`,
    );
    expect(done).toContain("member invited stranger");
    expect(done).toContain("member disabled dev");
    expect(done).toContain("policy published version 1");
    expect(listed.events.find((record) => record.decision === "invited")?.actor).toBe("Boss");
    expect((await request("GET", "/v1/admin/audit/verify", admin)).json()).toMatchObject({
      ok: true,
    });
  });

  it("signs a browser in with a cookie it cannot read, and refuses cookie requests that change things without the console's header", async () => {
    const started = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(boss);
    const done = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: started.handle,
      browser: true,
    });
    expect(done.json()).toMatchObject({ status: "ok", token: "" });
    const setCookie = String(done.headers["set-cookie"]);
    expect(setCookie).toMatch(/^kaelvik_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict/);
    const cookie = { cookie: setCookie.split(";")[0] };

    expect(
      (await request("GET", "/v1/auth/me", undefined, undefined, cookie)).json(),
    ).toMatchObject({
      login: "Boss",
    });
    const legacyCookie = {
      cookie: cookie.cookie?.replace(/^kaelvik_session=/, "cirqua_session=") ?? "",
    };
    expect(
      (await request("GET", "/v1/auth/me", undefined, undefined, legacyCookie)).statusCode,
    ).toBe(200);
    const legacyGenuine = await request(
      "POST",
      "/v1/admin/invitations",
      undefined,
      { login: "legacy-friend", role: "member" },
      { ...legacyCookie, "x-cirqua-request": "1" },
    );
    expect(legacyGenuine.statusCode).toBe(204);

    const forged = await request(
      "POST",
      "/v1/admin/invitations",
      undefined,
      { login: "evil", role: "admin" },
      cookie,
    );
    expect(forged.statusCode).toBe(403);
    const genuine = await request(
      "POST",
      "/v1/admin/invitations",
      undefined,
      { login: "friend", role: "member" },
      { ...cookie, "x-kaelvik-request": "1" },
    );
    expect(genuine.statusCode).toBe(204);

    const out = await request("POST", "/v1/auth/logout", undefined, undefined, {
      ...cookie,
      "x-kaelvik-request": "1",
    });
    expect(String(out.headers["set-cookie"])).toContain("Max-Age=0");
    expect((await request("GET", "/v1/auth/me", undefined, undefined, cookie)).statusCode).toBe(
      401,
    );
  });

  it("shows the published versions, refuses a publication based on an outdated one, and sums the organization up", async () => {
    const admin = await tokenOf(boss);
    const versions = (await request("GET", "/v1/admin/policy/versions", admin)).json() as {
      version: number;
      publishedBy: string;
      procedures: unknown[];
    }[];
    const latest = versions[0]?.version ?? 0;
    expect(versions.map((entry) => entry.version)).toEqual(
      Array.from({ length: latest }, (_, index) => latest - index),
    );
    expect(versions.at(-1)).toMatchObject({ version: 1, publishedBy: "Boss", procedures });

    const stale = await request("POST", "/v1/admin/policy", admin, {
      procedures,
      basedOn: latest - 1,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: "stale_policy" });
    const fresh = await request("POST", "/v1/admin/policy", admin, {
      procedures: [],
      basedOn: latest,
    });
    expect(fresh.json()).toEqual({ version: latest + 1 });

    expect((await request("GET", "/v1/admin/overview", await tokenOf(stranger))).statusCode).toBe(
      200,
    );
    const overview = (await request("GET", "/v1/admin/overview", admin)).json() as {
      members: { active: number; disabled: number; invited: number };
      signedIn: number;
      policy: { version: number; publishedBy: string };
      audit: { total: number; lastDay: Record<string, number>; devicesLastDay: number };
    };
    expect(overview.policy).toMatchObject({ version: latest + 1, publishedBy: "Boss" });
    expect(overview.members.active).toBeGreaterThanOrEqual(3);
    expect(overview.signedIn).toBeGreaterThanOrEqual(2);
    expect(overview.audit.total).toBeGreaterThan(0);
    expect(overview.audit.lastDay.published).toBeGreaterThanOrEqual(1);
    // The desktop records in this file carry timestamps from long ago, so no desktop counts as recent.
    expect(overview.audit.devicesLastDay).toBe(0);
  });

  it("publishes where commands may connect along with the procedures, and signs it into the bundle", async () => {
    const admin = await tokenOf(boss);
    const latest = (
      (await request("GET", "/v1/admin/policy/versions", admin)).json() as { version: number }[]
    )[0]?.version;
    const bad = await request("POST", "/v1/admin/policy", admin, {
      procedures,
      network: { mode: "allowlist", allow: ["http://not-a-host"] },
      basedOn: latest,
    });
    expect(bad.statusCode).toBe(400);
    expect((bad.json() as { message: string }).message).toContain(
      "not a valid network destination",
    );

    const network = { mode: "allowlist", allow: ["git.corp.example", "*.corp.example:8443"] };
    await request("POST", "/v1/admin/policy", admin, { procedures, network, basedOn: latest });
    const versions = (await request("GET", "/v1/admin/policy/versions", admin)).json() as {
      network?: unknown;
    }[];
    expect(versions[0]?.network).toEqual(network);
    // Versions from before the network rules existed simply have none.
    expect(versions.at(-1)?.network).toBeUndefined();

    const delivered = (await request("GET", "/v1/policy/bundle", admin)).json() as SignedBundle;
    expect(JSON.parse(delivered.bundle)).toMatchObject({ procedures, network });
  });

  it("publishes the required checks and the coding standards, and signs them into the bundle", async () => {
    const admin = await tokenOf(boss);
    const latest = (
      (await request("GET", "/v1/admin/policy/versions", admin)).json() as { version: number }[]
    )[0]?.version;
    const bad = await request("POST", "/v1/admin/policy", admin, {
      procedures,
      gates: [{ title: "no command" }],
      basedOn: latest,
    });
    expect(bad.statusCode).toBe(400);

    const gates = [{ title: "unit tests", command: "npm test", timeoutSeconds: 300 }];
    const standards = "Functions do one thing.\nNo commented-out code.";
    const mcpServers = [{ name: "ticket", command: "npx -y @corp/ticket-mcp" }];
    const hooks = [
      { event: "before_tool", match: "shell_*", command: "node guard.js" },
      { event: "stop", command: "node tidy.js" },
    ];
    const badHook = await request("POST", "/v1/admin/policy", admin, {
      procedures,
      hooks: [{ event: "lunchtime", command: "x" }],
      basedOn: latest,
    });
    expect(badHook.statusCode).toBe(400);
    const refused = await request("POST", "/v1/admin/policy", admin, {
      procedures,
      mcpServers: [{ name: "ticket" }],
      basedOn: latest,
    });
    expect(refused.statusCode).toBe(400);
    await request("POST", "/v1/admin/policy", admin, {
      procedures,
      gates,
      standards,
      mcpServers,
      hooks,
      basedOn: latest,
    });
    const versions = (await request("GET", "/v1/admin/policy/versions", admin)).json() as {
      gates?: unknown;
      standards?: unknown;
      mcpServers?: unknown;
      hooks?: unknown;
    }[];
    expect(versions[0]).toMatchObject({ gates, standards, mcpServers, hooks });
    const delivered = (await request("GET", "/v1/policy/bundle", admin)).json() as SignedBundle;
    expect(JSON.parse(delivered.bundle)).toMatchObject({ gates, standards, mcpServers, hooks });
  });

  it("publishes the extension market rules into the signed bundle and refuses malformed ones", async () => {
    const admin = await tokenOf(boss);
    const latest = (
      (await request("GET", "/v1/admin/policy/versions", admin)).json() as { version: number }[]
    )[0]?.version;
    for (const extensions of [
      { types: ["plugin"] },
      { sources: [{ id: "x", name: "x", url: "ftp://mirror/index.json" }] },
      { anything: true },
    ]) {
      const bad = await request("POST", "/v1/admin/policy", admin, {
        procedures,
        extensions,
        basedOn: latest,
      });
      expect(bad.statusCode).toBe(400);
    }
    const extensions = {
      sources: [{ id: "intranet", name: "内网镜像", url: "https://mirror.corp/market/index.json" }],
      types: ["theme", "hero-card"],
    };
    const published = await request("POST", "/v1/admin/policy", admin, {
      procedures,
      extensions,
      basedOn: latest,
    });
    expect(published.statusCode).toBeLessThan(300);
    const versions = (await request("GET", "/v1/admin/policy/versions", admin)).json() as {
      extensions?: unknown;
    }[];
    expect(versions[0]?.extensions).toEqual(extensions);
    const delivered = (await request("GET", "/v1/policy/bundle", admin)).json() as SignedBundle;
    expect(JSON.parse(delivered.bundle).extensions).toEqual(extensions);
  });

  it("publishes permission rules and protected paths into the signed bundle and refuses malformed ones", async () => {
    const admin = await tokenOf(boss);
    const latest = (
      (await request("GET", "/v1/admin/policy/versions", admin)).json() as { version: number }[]
    )[0]?.version;
    for (const permissions of [
      "strict",
      { rules: [{ effect: "maybe", kind: "tool", pattern: "x" }] },
      { rules: [{ effect: "deny", kind: "command", pattern: "" }] },
      { protectedPaths: [{ pattern: "deploy/", mode: "secret" }] },
      { localAllow: "no" },
    ]) {
      const bad = await request("POST", "/v1/admin/policy", admin, {
        procedures,
        permissions,
        basedOn: latest,
      });
      expect(bad.statusCode).toBe(400);
    }
    const permissions = {
      rules: [{ effect: "deny", kind: "command", pattern: "git push --force", note: "禁止强推" }],
      protectedPaths: [{ pattern: "deploy/prod/", mode: "hidden" }],
      localAllow: false,
    };
    const published = await request("POST", "/v1/admin/policy", admin, {
      procedures,
      permissions,
      basedOn: latest,
    });
    expect(published.statusCode).toBeLessThan(300);
    const delivered = (await request("GET", "/v1/policy/bundle", admin)).json() as SignedBundle;
    expect(JSON.parse(delivered.bundle).permissions).toEqual(permissions);
  });

  it("lets a policy set some fields apart for a single repository", async () => {
    const admin = await tokenOf(boss);
    const latest = (
      (await request("GET", "/v1/admin/policy/versions", admin)).json() as { version: number }[]
    )[0]?.version;
    for (const projects of [
      { "not a key": { gates: [] } },
      { "acme/app": { anything: [] } },
      { "acme/app": { gates: [{ title: "no command" }] } },
      { "acme/app": { hooks: [{ event: "lunchtime", command: "x" }] } },
      { "acme/app": { standards: 42 } },
    ]) {
      const bad = await request("POST", "/v1/admin/policy", admin, {
        procedures,
        projects,
        basedOn: latest,
      });
      expect(bad.statusCode).toBe(400);
    }

    const network = { mode: "allowlist", allow: ["corp.example"] };
    const hooks = [{ event: "before_tool", match: "shell_*", command: "node guard.js" }];
    const projects = {
      "acme/app": {
        network: { mode: "allowlist", allow: ["internal.acme.test:8443"] },
        hooks: [],
        standards: "This project formats with four spaces.",
      },
    };
    await request("POST", "/v1/admin/policy", admin, {
      procedures,
      network,
      hooks,
      projects,
      basedOn: latest,
    });
    const versions = (await request("GET", "/v1/admin/policy/versions", admin)).json() as {
      projects?: unknown;
    }[];
    expect(versions[0]?.projects).toEqual(projects);

    const bundleFor = async (repo?: string) =>
      JSON.parse(
        (
          (
            await request(
              "GET",
              repo === undefined ? "/v1/policy/bundle" : `/v1/policy/bundle?repo=${repo}`,
              admin,
            )
          ).json() as SignedBundle
        ).bundle,
      ) as PolicyBundle;
    // In that repository the project's fields replace the organization's.
    const scoped = await bundleFor("Acme/App.git");
    expect(scoped.network).toEqual(projects["acme/app"].network);
    expect(scoped.hooks).toEqual([]);
    expect(scoped.standards).toBe(projects["acme/app"].standards);
    expect(scoped).not.toHaveProperty("projects");
    // In another repository, and in a bundle issued for none, the organization's apply.
    for (const other of [await bundleFor("acme/other"), await bundleFor()]) {
      expect(other.network).toEqual(network);
      expect(other.hooks).toEqual(hooks);
      expect(other.standards).toBeUndefined();
    }
  });

  it("layers a member's department between the organization's and the project's standards", async () => {
    const admin = await tokenOf(boss);
    const member = await tokenOf(dev);
    const latest = (
      (await request("GET", "/v1/admin/policy/versions", admin)).json() as { version: number }[]
    )[0]?.version;
    for (const departments of [
      "strict",
      { "": {} },
      { eng: { budget: 3 } },
      { eng: { standards: 42 } },
      { eng: { dailyTokens: -1 } },
    ]) {
      const bad = await request("POST", "/v1/admin/policy", admin, {
        procedures,
        departments,
        basedOn: latest,
      });
      expect(bad.statusCode).toBe(400);
    }

    const departments = {
      eng: { standards: "Department rule: name your benchmarks.", dailyTokens: 10_000_000 },
    };
    const published = await request("POST", "/v1/admin/policy", admin, {
      procedures,
      standards: "Org rule: no swallowed errors.",
      projects: { "acme/app": { standards: "Project rule: four spaces." } },
      departments,
      basedOn: latest,
    });
    expect(published.statusCode).toBeLessThan(300);
    const versions = (await request("GET", "/v1/admin/policy/versions", admin)).json() as {
      departments?: unknown;
    }[];
    expect(versions[0]?.departments).toEqual(departments);

    const members = (await request("GET", "/v1/admin/members", admin)).json() as {
      members: { id: string; login: string }[];
    };
    const devId = members.members.find((person) => person.login === "dev")?.id ?? "";
    expect(
      (await request("POST", `/v1/admin/members/${devId}`, admin, { department: "eng" }))
        .statusCode,
    ).toBe(204);

    const bundleFor = async (token: string, repo?: string) =>
      JSON.parse(
        (
          (
            await request(
              "GET",
              repo === undefined ? "/v1/policy/bundle" : `/v1/policy/bundle?repo=${repo}`,
              token,
            )
          ).json() as SignedBundle
        ).bundle,
      ) as PolicyBundle;

    // In the project the member sees all three layers, appended in order.
    const scoped = await bundleFor(member, "acme/app");
    expect(scoped.standards).toBe(
      "Org rule: no swallowed errors.\n\nDepartment rule: name your benchmarks.\n\nProject rule: four spaces.",
    );
    expect(scoped).not.toHaveProperty("departments");
    expect(scoped).not.toHaveProperty("department");
    // Elsewhere the department layer still applies; an undepartmented member
    // gets the organization's and the project's only.
    expect((await bundleFor(member, "acme/other")).standards).toBe(
      "Org rule: no swallowed errors.\n\nDepartment rule: name your benchmarks.",
    );
    expect((await bundleFor(admin, "acme/app")).standards).toBe(
      "Org rule: no swallowed errors.\n\nProject rule: four spaces.",
    );
    // Reset so later tests keep seeing the undepartmented member.
    expect(
      (await request("POST", `/v1/admin/members/${devId}`, admin, { department: "" })).statusCode,
    ).toBe(204);
  });

  it("compiles every layer's standard checks into the issued gates, and caps them at twenty", async () => {
    const admin = await tokenOf(boss);
    const member = await tokenOf(dev);
    const latest = (
      (await request("GET", "/v1/admin/policy/versions", admin)).json() as { version: number }[]
    )[0]?.version;

    // Explicit gates plus every applicable layer's checks would exceed the
    // core's twenty-gate ceiling: publishing refuses before it signs.
    const overflowing = await request("POST", "/v1/admin/policy", admin, {
      procedures,
      gates: Array.from({ length: 18 }, (_, at) => ({ title: `g${at}`, command: "true" })),
      checks: [{ title: "c", command: "true" }],
      projects: { "acme/app": { checks: [{ title: "p", command: "true" }] } },
      departments: { eng: { checks: [{ title: "d", command: "true" }] } },
      basedOn: latest,
    });
    expect(overflowing.statusCode).toBe(400);

    const gates = [{ title: "unit tests", command: "npm test" }];
    const checks = [{ title: "no env files", command: "scripts/check-env" }];
    const published = await request("POST", "/v1/admin/policy", admin, {
      procedures,
      gates,
      checks,
      departments: { eng: { checks: [{ title: "dept lint", command: "npm run lint" }] } },
      projects: { "acme/app": { checks: [{ title: "repo scan", command: "make scan" }] } },
      basedOn: latest,
    });
    expect(published.statusCode).toBeLessThan(300);
    const versions = (await request("GET", "/v1/admin/policy/versions", admin)).json() as {
      checks?: unknown;
    }[];
    expect(versions[0]?.checks).toEqual(checks);

    const members = (await request("GET", "/v1/admin/members", admin)).json() as {
      members: { id: string; login: string }[];
    };
    const devId = members.members.find((person) => person.login === "dev")?.id ?? "";
    expect(
      (await request("POST", `/v1/admin/members/${devId}`, admin, { department: "eng" }))
        .statusCode,
    ).toBe(204);

    const bundleFor = async (token: string, repo?: string) =>
      JSON.parse(
        (
          (
            await request(
              "GET",
              repo === undefined ? "/v1/policy/bundle" : `/v1/policy/bundle?repo=${repo}`,
              token,
            )
          ).json() as SignedBundle
        ).bundle,
      ) as PolicyBundle;

    // All three layers compile into the member's gates for that repository,
    // behind the explicit one, and `checks` itself never enters the bundle.
    const scoped = await bundleFor(member, "acme/app");
    expect(scoped.gates).toEqual([
      { title: "unit tests", command: "npm test" },
      { title: "no env files", command: "scripts/check-env" },
      { title: "dept lint", command: "npm run lint" },
      { title: "repo scan", command: "make scan" },
    ]);
    expect(scoped).not.toHaveProperty("checks");
    // Elsewhere: the organization's checks follow its explicit gates; the
    // department layer still applies to the member, the project's does not.
    expect((await bundleFor(member, "acme/other")).gates).toEqual([
      { title: "unit tests", command: "npm test" },
      { title: "no env files", command: "scripts/check-env" },
      { title: "dept lint", command: "npm run lint" },
    ]);
    // The undepartmented admin misses the department layer.
    expect((await bundleFor(admin, "acme/app")).gates).toEqual([
      { title: "unit tests", command: "npm test" },
      { title: "no env files", command: "scripts/check-env" },
      { title: "repo scan", command: "make scan" },
    ]);
    // Reset so later tests keep seeing the undepartmented member.
    expect(
      (await request("POST", `/v1/admin/members/${devId}`, admin, { department: "" })).statusCode,
    ).toBe(204);
  });

  it("issues each person a bundle for the repository they are in, saying what they may do there", async () => {
    const admin = await tokenOf(boss);
    const member = await tokenOf(dev);
    const scope = async (token: string, repo?: string) => {
      const url =
        repo === undefined
          ? "/v1/policy/bundle"
          : `/v1/policy/bundle?repo=${encodeURIComponent(repo)}`;
      const bundle = JSON.parse(
        ((await request("GET", url, token)).json() as SignedBundle).bundle,
      ) as PolicyBundle;
      return { repository: bundle.repository, project: bundle.project };
    };
    // A repository nobody registered: the bundle names it and restricts nothing.
    expect(await scope(member, "Acme/App.git")).toEqual({
      repository: "acme/app",
      project: undefined,
    });
    expect(await scope(member)).toEqual({ repository: undefined, project: undefined });

    const created = await request("POST", "/v1/admin/projects", admin, {
      key: "Acme/App",
      name: "The app",
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json() as { id: string };
    expect(
      (await request("POST", "/v1/admin/projects", admin, { key: "acme/app" })).json(),
    ).toMatchObject({ code: "exists" });
    expect(
      (await request("POST", "/v1/admin/projects", admin, { key: "not a repo" })).statusCode,
    ).toBe(409);
    expect((await request("POST", "/v1/admin/projects", member, { key: "x/y" })).statusCode).toBe(
      403,
    );

    // Registered, and the member is not in it; the administrator maintains every project.
    expect((await scope(member, "acme/app")).project).toEqual({
      key: "acme/app",
      name: "The app",
      role: "none",
    });
    expect((await scope(admin, "acme/app")).project).toMatchObject({ role: "maintainer" });

    const me = (await request("GET", "/v1/auth/me", member)).json() as { id: string };
    const setRole = (role: string | null) =>
      request("POST", `/v1/admin/projects/${id}/members`, admin, { userId: me.id, role });
    expect((await setRole("reader")).statusCode).toBe(204);
    expect((await scope(member, "acme/app")).project).toMatchObject({ role: "reader" });
    expect((await setRole("owner")).statusCode).toBe(409);
    expect((await setRole("developer")).statusCode).toBe(204);

    // A changed role is a different bundle: the desktop's cached tag no longer matches.
    const before = await request("GET", "/v1/policy/bundle?repo=acme/app", member);
    await setRole("reader");
    const after = await request("GET", "/v1/policy/bundle?repo=acme/app", member, undefined, {
      "if-none-match": before.headers.etag,
    });
    expect(after.statusCode).toBe(200);

    const listed = (await request("GET", "/v1/admin/projects", admin)).json() as {
      key: string;
      members: { login: string; role: string }[];
    }[];
    expect(listed).toEqual([
      expect.objectContaining({
        key: "acme/app",
        members: [expect.objectContaining({ login: "dev", role: "reader" })],
      }),
    ]);

    await setRole(null);
    expect((await scope(member, "acme/app")).project).toMatchObject({ role: "none" });
    expect((await request("DELETE", `/v1/admin/projects/${id}`, admin)).statusCode).toBe(204);
    expect((await scope(member, "acme/app")).project).toBeUndefined();
  });

  it("keeps only the hash of a session token", async () => {
    const token = await tokenOf(boss);
    const db = app.get(Database);
    const stored = await db.within(db.defaultOrg, (scoped) => scoped.select().from(sessions));
    expect(stored.length).toBeGreaterThan(0);
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  it("always treats people the configuration names as administrators, and leaves everyone else to the directory", async () => {
    const db = app.get(Database);
    const as = async (who: Identity, names: { admins: string[]; members: string[] }) => {
      const auth = new AuthService(db, provider, { ...names, sessionDays: 30 });
      const started = await auth.start(Date.now());
      provider.answer(who);
      return auth.poll(started?.handle ?? "", Date.now());
    };
    // dev is an ordinary member in the directory; naming them in the configuration makes them an administrator.
    expect(await as(dev, { admins: ["dev"], members: [] })).toMatchObject({
      status: "ok",
      user: { role: "admin" },
    });
    // Someone already in the directory keeps signing in even when no list names them any more.
    expect(await as(boss, { admins: [], members: [] })).toMatchObject({ status: "ok" });
  });

  it("counts a bucket's failures even when strangers crowd the failure table", () => {
    const db = app.get(Database);
    const auth = new AuthService(db, provider, { admins: [], members: [], sessionDays: 30 });
    const now = Date.now();
    // Two thousand live stranger buckets fill the table to its cap.
    for (let index = 0; index < 2000; index += 1) {
      auth.recordFailure(`pwd:stranger-${index}`, now);
    }
    // The victim's own failures are still counted: after the maximum, the
    // bucket is cooled down rather than waved through.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      auth.recordFailure("pwd:victim", now);
    }
    expect(() => auth.checkRateLimit("pwd:victim", now)).toThrowError(/Too many failed/);
    expect(() => auth.checkRateLimit("pwd:never-failed", now)).not.toThrow();
  });

  it("refuses unbound devices once the organization requires them, except configured admins", async () => {
    const admin = await tokenOf(boss);
    const published = await request("POST", "/v1/admin/policy", admin, {
      procedures: [],
      requireBoundDevices: true,
    });
    expect(published.statusCode).toBe(201);

    // a proven key still signs in
    const identity = createDeviceIdentity();
    const started = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(dev);
    const proven = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: started.handle,
      device: {
        key: identity.key,
        name: "Proven (win32)",
        publicKey: identity.publicKey,
        proof: signDeviceChallenge(identity, started.handle),
      },
    });
    expect((proven.json() as DeviceSignInResult).status).toBe("ok");

    // a device that shows no proof gets no session
    const second = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(dev);
    const unproven = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: second.handle,
      device: { key: "machine-legacy-01", name: "Legacy (win32)" },
    });
    expect(unproven.json()).toEqual({ status: "failed", reason: "device_unbound" });

    // nor does a client that reports no device at all
    const third = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(dev);
    const none = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: third.handle,
    });
    expect(none.json()).toEqual({ status: "failed", reason: "device_unbound" });

    // the administrator the configuration names is the recovery path
    const fourth = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(boss);
    const recovered = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: fourth.handle,
    });
    expect((recovered.json() as DeviceSignInResult).status).toBe("ok");

    // and lifting the requirement opens the door again
    const lifted = await request("POST", "/v1/admin/policy", admin, {
      procedures: [],
      requireBoundDevices: false,
    });
    expect(lifted.statusCode).toBe(201);
    const fifth = (await request("POST", "/v1/auth/device/start")).json() as DeviceSignIn;
    provider.answer(dev);
    const open = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: fifth.handle,
    });
    expect((open.json() as DeviceSignInResult).status).toBe("ok");
  });
  it("carries recordSessions into the signed bundle only when the organization asks", async () => {
    const admin = await tokenOf(boss);
    const member = await tokenOf(dev);
    // Default and explicit-off stay out of the bundle: absence is the privacy-preserving reading.
    const before = await request("GET", "/v1/policy/bundle", member);
    expect(JSON.parse((before.json() as SignedBundle).bundle).recordSessions).toBeUndefined();

    const published = await request("POST", "/v1/admin/policy", admin, {
      procedures: [],
      recordSessions: true,
    });
    expect(published.statusCode).toBe(201);
    const after = await request("GET", "/v1/policy/bundle", member);
    expect(JSON.parse((after.json() as SignedBundle).bundle).recordSessions).toBe(true);

    const invalid = await request("POST", "/v1/admin/policy", admin, {
      procedures: [],
      recordSessions: "yes",
    });
    expect(invalid.statusCode).toBe(400);
  });
  it("carries the masking rule into the signed bundle and refuses malformed ones", async () => {
    const admin = await tokenOf(boss);
    const member = await tokenOf(dev);
    const dlp = {
      scope: "secrets",
      restore: true,
      rules: {
        combine: "merge",
        disabled: ["token:generic"],
        domains: ["*.corp.example"],
        custom: [{ name: "ticket", pattern: "TCK-d+", insensitive: true }],
      },
    };
    const published = await request("POST", "/v1/admin/policy", admin, {
      procedures: [],
      dlp,
      projects: { "acme/app": { recordSessions: true, dlp: { scope: "off", restore: false } } },
    });
    expect(published.statusCode).toBe(201);
    const bundle = await request("GET", "/v1/policy/bundle", member);
    expect(JSON.parse((bundle.json() as SignedBundle).bundle).dlp).toEqual(dlp);

    for (const bad of [
      { scope: "everything", restore: false },
      { scope: "full", restore: false, rules: { custom: [{ name: "x", pattern: "(" }] } },
      { scope: "full", restore: false, rules: { domains: ["not a host"] } },
      { scope: "full", restore: false, rules: { disabled: ["no-such-rule"] } },
    ]) {
      const refused = await request("POST", "/v1/admin/policy", admin, {
        procedures: [],
        dlp: bad,
      });
      expect(refused.statusCode).toBe(400);
    }
    const project = await request("POST", "/v1/admin/policy", admin, {
      procedures: [],
      projects: { "acme/app": { dlp: { scope: "loud" } } },
    });
    expect(project.statusCode).toBe(400);
  });
  it("carries the browser network pins into the signed bundle and refuses malformed ones", async () => {
    const admin = await tokenOf(boss);
    const member = await tokenOf(dev);
    const bundle = async () =>
      JSON.parse(
        ((await request("GET", "/v1/policy/bundle", member)).json() as SignedBundle).bundle,
      ) as { browserNetwork?: unknown };
    // Silence is what a desktop reads as enforced on both dimensions.
    expect((await bundle()).browserNetwork).toBeUndefined();

    const published = await request("POST", "/v1/admin/policy", admin, {
      procedures: [],
      browserNetwork: { agent: "enforced", human: "member" },
      projects: { "acme/app": { browserNetwork: { human: "open" } } },
    });
    expect(published.statusCode).toBe(201);
    expect((await bundle()).browserNetwork).toEqual({ agent: "enforced", human: "member" });
    const versions = (await request("GET", "/v1/admin/policy/versions", admin)).json() as {
      browserNetwork?: unknown;
    }[];
    expect(versions[0]?.browserNetwork).toEqual({ agent: "enforced", human: "member" });

    for (const browserNetwork of [
      "open",
      { agent: "sometimes" },
      { agent: "open", pages: "open" },
    ]) {
      const refused = await request("POST", "/v1/admin/policy", admin, {
        procedures: [],
        browserNetwork,
      });
      expect(refused.statusCode).toBe(400);
    }
    const badProject = await request("POST", "/v1/admin/policy", admin, {
      procedures: [],
      projects: { "acme/app": { browserNetwork: { human: "yes" } } },
    });
    expect(badProject.statusCode).toBe(400);
  });
});

describe("audit chain", () => {
  const record = (n: number, target: string) => ({
    n,
    device: "d",
    log: "l",
    seq: n,
    ts: n,
    tool: "file_write",
    target,
    decision: "allowed",
    detail: "ok",
    project: "p",
    actor: "a",
    uploadedBy: "a",
  });
  const chain = (targets: string[]) => {
    let previous = "";
    return targets.map((target, index) => {
      const body = record(index + 1, target);
      const hash = chainHash(previous, body);
      const linked = { ...body, prevHash: previous, hash };
      previous = hash;
      return linked;
    });
  };

  it("accepts an untouched chain", () => {
    expect(firstBreak(chain(["a", "b", "c"]))).toBeUndefined();
    expect(firstBreak([])).toBeUndefined();
  });

  it("points at the first record that was altered, removed or reordered", () => {
    const altered = chain(["a", "b", "c"]);
    altered[1] = { ...altered[1], target: "something else" } as (typeof altered)[number];
    expect(firstBreak(altered)).toBe(2);

    const [first, , third] = chain(["a", "b", "c"]);
    expect(firstBreak([first, third] as never)).toBe(2);

    const [one, two, three] = chain(["a", "b", "c"]);
    expect(firstBreak([two, one, three] as never)).toBe(1);
  });
});

describe("sign-in with GitHub", () => {
  const replies: Record<string, unknown> = {};
  const seen: { url: string; body: string; authorization: string | null }[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({
      url,
      body: String(init?.body ?? ""),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return new Response(JSON.stringify(replies[url]), { status: 200 });
  }) as typeof fetch;
  const github = new GitHubIdentity({
    clientId: "client-1",
    webUrl: "https://git.example",
    apiUrl: "https://git.example/api/v3",
    fetch: fake,
  });

  it("starts the device flow for this application and reads the answer", async () => {
    replies["https://git.example/login/device/code"] = {
      device_code: "secret",
      user_code: "ABCD-1234",
      verification_uri: "https://git.example/login/device",
      interval: 5,
      expires_in: 900,
    };
    expect(await github.start()).toEqual({
      deviceCode: "secret",
      userCode: "ABCD-1234",
      verificationUri: "https://git.example/login/device",
      interval: 5,
      expiresIn: 900,
    });
    expect(seen.at(-1)?.body).toContain("client_id=client-1");
  });

  it("reports waiting, refusal, and finally who signed in", async () => {
    const tokenUrl = "https://git.example/login/oauth/access_token";
    replies[tokenUrl] = { error: "authorization_pending" };
    expect(await github.poll("secret")).toEqual({ status: "pending" });
    replies[tokenUrl] = { error: "slow_down" };
    expect(await github.poll("secret")).toEqual({ status: "slow_down" });
    replies[tokenUrl] = { error: "access_denied" };
    expect(await github.poll("secret")).toEqual({ status: "failed", reason: "access_denied" });

    replies[tokenUrl] = { access_token: "gho_x" };
    replies["https://git.example/api/v3/user"] = { id: 42, login: "octo", name: null };
    expect(await github.poll("secret")).toEqual({
      status: "ok",
      identity: { externalId: "42", login: "octo", name: "octo" },
    });
    expect(seen.at(-1)).toMatchObject({
      url: "https://git.example/api/v3/user",
      authorization: "Bearer gho_x",
    });
  });
});

describe("administrator console", () => {
  it("is served under /admin/ with headers that keep the browser from loading anything foreign", async () => {
    const adminDir = mkdtempSync(join(tmpdir(), "kaelvik-admin-"));
    writeFileSync(join(adminDir, "index.html"), "<!doctype html><title>console</title>");
    writeFileSync(join(adminDir, "..", "secret.txt"), "outside");
    const app = await createApp({ ...config, adminDir }, { quiet: true });
    const fastify = app.getHttpAdapter().getInstance() as {
      ready(): Promise<void>;
      inject(options: object): Promise<Injected & { body: string }>;
    };
    await fastify.ready();

    const page = await fastify.inject({ method: "GET", url: "/admin/" });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("console");
    expect(page.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'none'");

    expect((await fastify.inject({ method: "GET", url: "/admin" })).statusCode).toBe(302);
    for (const url of [
      "/admin/../secret.txt",
      "/admin/%2e%2e/secret.txt",
      "/admin/..%2fsecret.txt",
    ]) {
      const outside = await fastify.inject({ method: "GET", url });
      expect(outside.body).not.toContain("outside");
    }
    // The API is untouched by the console's headers.
    expect(
      (await fastify.inject({ method: "GET", url: "/healthz" })).headers["content-security-policy"],
    ).toBeUndefined();
    await app.close();
  });
});

describe("persistence", () => {
  it("starts in a data directory that does not exist yet and keeps its key and policy across restarts", {
    timeout: 30_000,
  }, async () => {
    const dataDir = join(mkdtempSync(join(tmpdir(), "kaelvik-server-")), "nested", "data");
    const first = await createApp({ ...config, dataDir }, { quiet: true });
    await first
      .get(PolicyService)
      .publish(first.get(Database).defaultOrg, { procedures: procedures as never }, "test");
    const key = first.get(Signer).publicKey;
    await first.close();

    const second = await createApp({ ...config, dataDir }, { quiet: true });
    expect(second.get(Signer).publicKey).toBe(key);
    const current = await second
      .get(PolicyService)
      .current(second.get(Database).defaultOrg, Date.now());
    expect(current?.tag).toMatch(/^"v1-/);
    await second.close();
  });
});

describe("organization isolation", () => {
  let db: Database;
  let other: string;
  beforeAll(async () => {
    db = await Database.open({ databaseUrl: undefined, dataDir: undefined });
    other = await db.createOrganization("other", "Other");
    const policy = new PolicyService(db, await Signer.open(undefined), { bundleValidityDays: 7 });
    await policy.publish(db.defaultOrg, { procedures: procedures as never }, "test");
    await policy.publish(other, { procedures: procedures as never }, "test");
  });
  afterAll(() => db.close());

  it("shows a query with no organization filter only its own organization's rows", async () => {
    const mine = await db.within(db.defaultOrg, (scoped) => scoped.select().from(policyVersions));
    expect(mine.map((row) => row.orgId)).toEqual([db.defaultOrg]);
    const theirs = await db.within(other, (scoped) => scoped.select().from(policyVersions));
    expect(theirs.map((row) => row.orgId)).toEqual([other]);
  });

  it("refuses to write a row into another organization", async () => {
    const write = db.within(db.defaultOrg, (scoped) =>
      scoped
        .insert(policyVersions)
        .values({ orgId: other, version: 99, content: "[]", publishedBy: "x" }),
    );
    await expect(write).rejects.toThrow();
  });

  it("refuses to change or delete a published version", async () => {
    await expect(
      db.within(other, (scoped) => scoped.execute(sql`update policy_versions set content = '[]'`)),
    ).rejects.toThrow();
    await expect(
      db.within(other, (scoped) => scoped.execute(sql`delete from policy_versions`)),
    ).rejects.toThrow();
  });
});
