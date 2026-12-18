import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReplayUpload } from "@kaelvik/protocol";
import type { INestApplication } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import type { Config } from "./config.js";
import { Database } from "./database.js";
import type { DevicePoll, DeviceStart, Identity, IdentityProvider } from "./identity.js";
import { frameDigest, ReplayKek, ReplayService } from "./replay.service.js";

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
  members: ["dev", "peer", "user3"],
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
  readonly #answers = new Map<string, Identity>();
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
    return { status: "ok", identity: answer };
  }

  answer(identity: Identity): void {
    this.#answers.set(`device-${this.#count}`, identity);
  }
}

const dev: Identity = { externalId: "2", login: "dev", name: "A Developer" };
const peer: Identity = { externalId: "3", login: "peer", name: "A Peer" };

interface Injected {
  statusCode: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
  json(): unknown;
}

/** PGlite answers an array, the postgres driver answers { rows }: take whichever came back. */
function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

function upload(
  conversation: string,
  seqs: { seq: number; kind?: string; body?: unknown }[],
): ReplayUpload {
  return {
    conversation,
    frames: seqs.map((frame) => ({
      seq: frame.seq,
      kind: frame.kind ?? "user",
      body: frame.body ?? { text: `message ${frame.seq}`, truncated: false, images: 0 },
    })),
  };
}

describe("session replay (ADR 0027)", () => {
  let app: INestApplication;
  let db: Database;
  let token: string;
  const provider = new FakeProvider();
  const request = (method: "GET" | "POST", url: string, auth?: string, payload?: unknown) =>
    (app.getHttpAdapter().getInstance() as { inject(options: object): Promise<Injected> }).inject({
      method,
      url,
      payload,
      headers: auth === undefined ? {} : { authorization: `Bearer ${auth}` },
    });

  const signInAs = async (identity: Identity): Promise<string> => {
    const started = (await request("POST", "/v1/auth/device/start")).json() as {
      handle: string;
    };
    provider.answer(identity);
    const done = await request("POST", "/v1/auth/device/poll", undefined, {
      handle: started.handle,
    });
    return (done.json() as { token: string }).token;
  };

  beforeAll(async () => {
    app = await createApp(config, { quiet: true, provider });
    await app.getHttpAdapter().getInstance().ready();
    db = app.get(Database);
    token = await signInAs(dev);
  }, 30000);
  afterAll(() => app.close());

  it("accepts a contiguous stream, keeps only ciphertext at rest, and reads it back as plaintext", async () => {
    const first = await request(
      "POST",
      "/v1/replay/frames",
      token,
      upload("conv-a", [{ seq: 0 }, { seq: 1 }]),
    );
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ accepted: 2, duplicates: 0 });
    const second = await request(
      "POST",
      "/v1/replay/frames",
      token,
      upload("conv-a", [{ seq: 2 }]),
    );
    expect(second.json()).toEqual({ accepted: 1, duplicates: 0 });

    // At rest the database holds no plaintext: neither the words of the
    // message nor anything a database snapshot alone could open.
    const org = (db as unknown as { defaultOrg: string }).defaultOrg;
    const rows = await db.within(org, async (scoped) =>
      rowsOf<{ ciphertext: string; nonce: string }>(
        await scoped.execute(
          sql`select ciphertext, nonce from replay_frames where conversation = 'conv-a'`,
        ),
      ),
    );
    expect(rows.length).toBe(3);
    for (const row of rows) {
      expect(row.ciphertext).not.toContain("message");
    }

    const replay = app.get(ReplayService);
    const frames = await replay.read(
      (db as unknown as { defaultOrg: string }).defaultOrg,
      "conv-a",
    );
    expect(frames.length).toBe(3);
    expect(frames[0]).toMatchObject({
      seq: 0,
      kind: "user",
      body: { text: "message 0" },
    });
  });

  it("drops a batch sent again as duplicates and never stores a seq twice", async () => {
    await request("POST", "/v1/replay/frames", token, upload("conv-b", [{ seq: 0 }, { seq: 1 }]));
    // A crash after the server committed but before the answer arrived makes
    // the uploader send the same batch again: same frames, same digests.
    const again = await request(
      "POST",
      "/v1/replay/frames",
      token,
      upload("conv-b", [{ seq: 0 }, { seq: 1 }, { seq: 2 }]),
    );
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ accepted: 1, duplicates: 2 });
  });

  it("refuses a fork: the same seq carrying different content is the alarm, not a retry", async () => {
    await request("POST", "/v1/replay/frames", token, upload("conv-c", [{ seq: 0 }]));
    const fork = await request(
      "POST",
      "/v1/replay/frames",
      token,
      upload("conv-c", [
        { seq: 0, body: { text: "altered", truncated: false, images: 0 } },
        { seq: 1 },
      ]),
    );
    expect(fork.statusCode).toBe(400);
    expect(fork.body).toContain("differs");
    // And nothing of the forked batch rested.
    const frames = await app
      .get(ReplayService)
      .read((db as unknown as { defaultOrg: string }).defaultOrg, "conv-c");
    expect(frames.length).toBe(1);
    // The refusal itself is on the audit chain: the member's stream breaks
    // here, and silence would read as a healthy recording.
    const org = (db as unknown as { defaultOrg: string }).defaultOrg;
    const refusals = await db.within(org, async (scoped) =>
      rowsOf<{ target: string; detail: string }>(
        await scoped.execute(
          sql`select target, detail from audit_events where tool = 'replay' and decision = 'refused'`,
        ),
      ),
    );
    expect(refusals.length).toBeGreaterThan(0);
    expect(refusals.some((row) => row.target === "conv-c")).toBe(true);
  });

  it("refuses a gap, whether inside a batch or past the held tip, and a stream that does not begin at zero", async () => {
    const gapped = await request(
      "POST",
      "/v1/replay/frames",
      token,
      upload("conv-d", [{ seq: 0 }, { seq: 2 }]),
    );
    expect(gapped.statusCode).toBe(400);
    expect(gapped.body).toContain("skips");

    await request("POST", "/v1/replay/frames", token, upload("conv-e", [{ seq: 0 }]));
    const past = await request("POST", "/v1/replay/frames", token, upload("conv-e", [{ seq: 2 }]));
    expect(past.statusCode).toBe(400);

    const notZero = await request(
      "POST",
      "/v1/replay/frames",
      token,
      upload("conv-f", [{ seq: 5 }]),
    );
    expect(notZero.statusCode).toBe(400);
    expect(notZero.body).toContain("begins at seq 0");
  });

  it("keeps the stream atomic: one bad frame refuses the whole batch", async () => {
    const mixed = await request(
      "POST",
      "/v1/replay/frames",
      token,
      upload("conv-g", [{ seq: 0 }, { seq: 1 }, { seq: 3 }]),
    );
    expect(mixed.statusCode).toBe(400);
    const frames = await app
      .get(ReplayService)
      .read((db as unknown as { defaultOrg: string }).defaultOrg, "conv-g");
    expect(frames.length).toBe(0);
  });

  it("turns away malformed uploads and requests without a session", async () => {
    const malformed = await request("POST", "/v1/replay/frames", token, { conversation: "x" });
    expect(malformed.statusCode).toBe(400);
    const anonymous = await request(
      "POST",
      "/v1/replay/frames",
      undefined,
      upload("conv-h", [{ seq: 0 }]),
    );
    expect(anonymous.statusCode).toBe(401);
  });

  it("lets only the stream's original uploader continue it", async () => {
    expect(
      (await request("POST", "/v1/replay/frames", token, upload("conv-owner", [{ seq: 0 }])))
        .statusCode,
    ).toBe(200);
    const peerToken = await signInAs(peer);
    const continued = await request(
      "POST",
      "/v1/replay/frames",
      peerToken,
      upload("conv-owner", [{ seq: 1 }]),
    );
    expect(continued.statusCode).toBe(400);
    expect(continued.body).toContain("only its uploader");
    const frames = await app
      .get(ReplayService)
      .read((db as unknown as { defaultOrg: string }).defaultOrg, "conv-owner");
    expect(frames.map((frame) => frame.seq)).toEqual([0]);
  });

  it("digests do not depend on key order in the frame body", () => {
    const one = frameDigest({ seq: 0, kind: "user", body: { a: 1, b: { c: 2, d: 3 } } });
    const two = frameDigest({ seq: 0, kind: "user", body: { b: { d: 3, c: 2 }, a: 1 } });
    expect(one).toBe(two);
  });

  it("prunes frames by receipt age, drops orphan keys, and records the pruning in the audit chain", async () => {
    await request("POST", "/v1/replay/frames", token, upload("conv-new", [{ seq: 0 }]));
    const org = (db as unknown as { defaultOrg: string }).defaultOrg;
    // conv-old's rows arrive back-dated straight into the tables: the
    // application role cannot update or delete replay rows (that append-only
    // posture is the design), but an insert may carry an explicit receipt time.
    await db.within(org, async (scoped) => {
      await scoped.execute(
        sql`insert into replay_keys (org_id, conversation, wrapped_dek, created_by)
            values (${org}, 'conv-old', 'AAAA.AAAA', 'dev')`,
      );
      await scoped.execute(
        sql`insert into replay_frames (org_id, conversation, seq, kind, digest, nonce, ciphertext, uploaded_by, received_at)
            values (${org}, 'conv-old', 0, 'user', 'digest', 'AAAA', 'AAAA', 'dev', now() - interval '40 days')`,
      );
    });

    const replay = app.get(ReplayService);
    const removed = await replay.prune(org, new Date(Date.now() - 30 * 86_400_000), 30);
    expect(removed).toBe(1);
    expect((await replay.read(org, "conv-new")).length).toBe(1);
    // The key of a fully pruned conversation goes with it; the kept one stays.
    const keys = await db.within(org, async (scoped) =>
      rowsOf<{ conversation: string }>(
        await scoped.execute(sql`select conversation from replay_keys`),
      ),
    );
    const names = keys.map((row) => row.conversation);
    expect(names).toContain("conv-new");
    expect(names).not.toContain("conv-old");
    // And the chain carries the fact of the pruning.
    const marks = await db.within(org, async (scoped) =>
      rowsOf<{ detail: string }>(
        await scoped.execute(
          sql`select detail from audit_events where tool = 'replay' and decision = 'pruned'`,
        ),
      ),
    );
    expect(marks.length).toBeGreaterThan(0);
    expect(marks[marks.length - 1]?.detail).toContain("1 frames");
  });

  it("keeps the key-encrypting key in a file outside the database, opening it again after a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-kek-"));
    try {
      const first = await ReplayKek.open(dir);
      const wrapped = first.wrap(Buffer.alloc(32, 7));
      const again = await ReplayKek.open(dir);
      expect(again.unwrap(wrapped)).toEqual(Buffer.alloc(32, 7));
      // A different key cannot open what this one wrapped.
      const other = await ReplayKek.open(undefined);
      expect(() => other.unwrap(wrapped)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
