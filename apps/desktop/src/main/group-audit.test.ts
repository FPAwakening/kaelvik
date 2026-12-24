import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Group } from "../groups.js";

const injected = vi.hoisted(() => ({
  path: "",
  available: true,
  failure: undefined as "event" | "snapshot" | undefined,
  encode: undefined as ((value: string) => Buffer) | undefined,
  decode: undefined as ((value: Buffer) => string) | undefined,
}));
vi.mock("electron", () => ({
  app: { getPath: () => injected.path },
  safeStorage: {
    encryptString: (text: string) => injected.encode?.(text),
    decryptString: (data: Buffer) => injected.decode?.(data),
  },
}));
vi.mock("./group-storage-guard.js", () => ({
  sealingAvailable: () => injected.available,
}));
vi.mock("./sealing.js", () => ({ sealDurable: () => Promise.resolve() }));
vi.mock("./i18n.js", () => ({ t: (key: string) => key }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      const target = basename(to);
      const isEvent = /^\d{16}\.bin$/.test(target);
      const isSnapshot = basename(from).endsWith(".pending") && target.endsWith(".bin");
      if (
        (injected.failure === "event" && isEvent) ||
        (injected.failure === "snapshot" && isSnapshot)
      ) {
        injected.failure = undefined;
        throw new Error("Injected publication interruption");
      }
      return actual.rename(from, to);
    },
  };
});

import { GroupRecords } from "./group-records.js";

function fakeCodec() {
  // Independent authenticated-encryption fixture; production uses safeStorage.
  const key = randomBytes(32);
  injected.encode = (text) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  };
  injected.decode = (raw) => {
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  };
}

function group(): Group {
  const topic = randomUUID();
  return {
    id: randomUUID(),
    title: "top secret title",
    scene: "private project context",
    leader: "coordinator",
    members: [
      {
        id: "coordinator",
        name: "Not public",
        duty: "secret role prompt",
        model: "private-account-name",
        capability: "write",
        binding: "fixture-credential-digest",
      },
      {
        id: "reviewer",
        name: "Not public 2",
        duty: "",
        model: "private-account-name",
        capability: "read",
      },
    ],
    revision: 0,
    updated: Date.now(),
    mode: "manual",
    paused: false,
    archived: false,
    topic,
    topics: [{ id: topic, title: "private topic", budget: 60000, tokens: 0, automatic: 0 }],
    messages: [],
    tasks: [],
    decisions: [],
  };
}
function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected value");
  return value;
}
async function create(store: GroupRecords) {
  return must(await store.update("", () => group(), "create"));
}
function file(store: GroupRecords, id: string, sequence: number) {
  return join(store.directory, `${id}.audit`, `${String(sequence).padStart(16, "0")}.bin`);
}
function snapshot(store: GroupRecords, id: string) {
  return join(store.directory, `${id}.bin`);
}
function pending(store: GroupRecords, id: string) {
  return join(store.directory, `${id}.pending`);
}
async function update(store: GroupRecords, id: string, title: string) {
  return must(
    await store.update(
      id,
      (g) => {
        must(g).title = title;
        return g;
      },
      "edit",
    ),
  );
}
async function addTask(store: GroupRecords, id: string, taskId: string) {
  return must(
    await store.update(
      id,
      (g) => {
        const value = must(g);
        value.tasks.push({
          id: taskId,
          topic: value.topic,
          member: "coordinator",
          mode: "write",
          title: "secret task",
          text: "secret content",
          acceptance: "secret criteria",
          evidence: "secret evidence",
          dependsOn: [],
          status: "draft",
        });
        return g;
      },
      "task",
    ),
  );
}

async function expectUnavailable(store: GroupRecords, id: string) {
  expect((await store.list()).some((g) => g.id === id)).toBe(false);
  expect(store.failedGroups()).toContainEqual({ id });
  await expect(store.audit(id)).rejects.toThrow("meeting.storage");
  await expect(store.update(id, () => group(), "edit")).rejects.toThrow("meeting.storage");
}
async function seedHistory(store: GroupRecords, g: Group, total: number) {
  const dir = dirname(file(store, g.id, 1));
  await mkdir(dir, { recursive: true });
  const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
  let previous: string | null = null;
  for (let offset = 0; offset < total; offset += 32) {
    const writes = [];
    for (let n = offset + 1; n <= offset + 32; n++) {
      g.revision = n;
      const event = {
        sequence: n,
        revision: n,
        at: n,
        kind: n === 1 ? "create" : "edit",
        topic: g.topic,
        messages: [],
        tasks: [],
      };
      const record = must(injected.encode)(
        JSON.stringify({
          scope: sha(store.scope),
          group: g.id,
          previous,
          state: sha(JSON.stringify(g)),
          event,
        }),
      );
      previous = sha(record);
      writes.push(writeFile(file(store, g.id, n), record, { flag: "wx" }));
    }
    await Promise.all(writes);
  }
  await writeFile(
    snapshot(store, g.id),
    must(injected.encode)(
      JSON.stringify({
        scope: store.scope,
        group: g,
        audit: { sequence: total, digest: previous },
      }),
    ),
  );
}

describe("durable group audit", () => {
  beforeEach(async () => {
    injected.path = await mkdtemp(join(tmpdir(), "kaelvik-audit-test-"));
    injected.available = true;
    injected.failure = undefined;
    fakeCodec();
  });
  afterEach(async () => {
    await rm(injected.path, { recursive: true, force: true });
  });

  it("seals metadata-only ordered events with strict durable task and message correlation", async () => {
    const store = new GroupRecords("scope-sensitive-account");
    const created = await create(store);
    const messageId = randomUUID();
    await store.update(
      created.id,
      (value) => {
        const g = must(value);
        g.messages.push({
          id: messageId,
          topic: g.topic,
          sender: "user",
          name: "SECRET_NAME",
          model: "SECRET_MODEL",
          binding: "SECRET_BINDING",
          text: "SECRET_PASSWORD",
          at: Date.now(),
          targets: [],
          depth: 0,
          state: "done",
        });
        return g;
      },
      "send",
    );
    const taskId = randomUUID();
    await addTask(store, created.id, taskId);
    await store.update(
      created.id,
      (value) => {
        must(must(value).tasks[0]).status = "running";
        return value;
      },
      "approve",
      taskId,
    );
    await store.update(
      created.id,
      (value) => {
        must(must(value).tasks[0]).status = "done";
        return value;
      },
      "task.update",
      taskId,
    );
    await store.update(created.id, () => undefined, "task.update", taskId);
    await expect(store.audit(created.id, 0)).rejects.toThrow();
    const page = await store.audit(created.id, undefined, 2);
    expect(page.events.map((e) => e.kind)).toEqual(["task.update", "approve"]);
    expect(page.events[0]?.tasks).toEqual([{ id: taskId, from: "running", to: "done" }]);
    expect(page.events[1]?.subject).toBe(taskId);
    expect(page.nextBefore).toBe(4);
    const older = await store.audit(created.id, page.nextBefore);
    expect(older.events.map((e) => e.sequence)).toEqual([3, 2, 1]);
    expect(older.events[1]?.messages).toEqual([{ id: messageId, to: "done" }]);
    expect(older.nextBefore).toBeUndefined();
    for (let n = 1; n <= 5; n++) {
      const raw = await readFile(file(store, created.id, n));
      expect(raw.toString()).not.toContain("SECRET_PASSWORD");
      const plain = must(injected.decode)(raw);
      expect(plain).not.toMatch(/secret|private|credential|SECRET|scope-sensitive-account/);
    }
    const restarted = new GroupRecords(store.scope);
    expect(await restarted.audit(created.id)).toEqual(await store.audit(created.id));
    expect((await new GroupRecords("different-account").list()).length).toBe(0);
    await expect(new GroupRecords("different-account").audit(created.id)).rejects.toThrow();
  });

  it("migrates a legacy snapshot at its existing revision without fabricating history", async () => {
    const store = new GroupRecords("legacy");
    const old = group();
    old.revision = 42;
    await mkdir(store.directory, { recursive: true });
    await writeFile(
      snapshot(store, old.id),
      must(injected.encode)(JSON.stringify({ scope: store.scope, group: old })),
    );
    expect(await store.list()).toEqual([old]);
    const first = await store.audit(old.id);
    expect(first.events).toEqual([
      expect.objectContaining({
        sequence: 1,
        revision: 42,
        kind: "migration",
        messages: [],
        tasks: [],
      }),
    ]);
    await update(store, old.id, "New title");
    expect((await store.audit(old.id)).events.map((e) => [e.sequence, e.revision])).toEqual([
      [2, 43],
      [1, 42],
    ]);
  });

  it("discards only an unpublished preparation and resumes without phantom event", async () => {
    const store = new GroupRecords("before-publish");
    const created = await create(store);
    injected.failure = "event";
    await expect(update(store, created.id, "never committed")).rejects.toThrow("meeting.storage");
    await expectUnavailable(store, created.id);
    expect(await readFile(pending(store, created.id))).toBeInstanceOf(Buffer);
    const restarted = new GroupRecords(store.scope);
    expect((await restarted.list())[0]?.revision).toBe(1);
    expect((await restarted.audit(created.id)).events).toHaveLength(1);
    await expect(readFile(pending(store, created.id))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await update(restarted, created.id, "new request")).revision).toBe(2);
    expect((await restarted.audit(created.id)).events.map((e) => e.kind)).toEqual([
      "edit",
      "create",
    ]);
  });

  it("finishes an evidenced prepared approval then marks uncertain work unknown after restart", async () => {
    const store = new GroupRecords("after-publish");
    const created = await create(store);
    const task = randomUUID();
    await addTask(store, created.id, task);
    injected.failure = "snapshot";
    await expect(
      store.update(
        created.id,
        (value) => {
          const g = must(value);
          must(g.tasks[0]).status = "running";
          must(g.tasks[0]).sessionId = randomUUID();
          return g;
        },
        "approve",
        task,
      ),
    ).rejects.toThrow("meeting.storage");
    await expectUnavailable(store, created.id);
    const restarted = new GroupRecords(store.scope);
    const restored = must((await restarted.list())[0]);
    expect(restored.revision).toBe(4);
    expect(restored.paused).toBe(true);
    expect(restored.tasks[0]?.status).toBe("unknown");
    expect((await restarted.audit(created.id)).events.map((e) => e.kind)).toEqual([
      "recovery",
      "approve",
      "task",
      "create",
    ]);
    expect((await restarted.audit(created.id)).events[0]?.tasks).toEqual([
      { id: task, from: "running", to: "unknown" },
    ]);
    const again = new GroupRecords(store.scope);
    expect((await again.audit(created.id)).events).toHaveLength(4);
  });

  it("recovers a first creation even if publication precedes the first snapshot", async () => {
    const store = new GroupRecords("creation");
    const g = group();
    injected.failure = "snapshot";
    await expect(store.update("", () => g, "create")).rejects.toThrow();
    const next = new GroupRecords(store.scope);
    expect((await next.list())[0]?.id).toBe(g.id);
    expect((await next.audit(g.id)).events.map((e) => e.kind)).toEqual(["create"]);
  });

  it("never fabricates a lost prepared snapshot from the audit event alone", async () => {
    const store = new GroupRecords("missing-prepared");
    const created = await create(store);
    injected.failure = "snapshot";
    await expect(update(store, created.id, "prepared")).rejects.toThrow();
    await rm(pending(store, created.id));
    const evidence = await readFile(file(store, created.id, 2));
    await expectUnavailable(new GroupRecords(store.scope), created.id);
    expect(await readFile(file(store, created.id, 2))).toEqual(evidence);
  });

  it("refuses a corrupt earlier record on an in-process append and preserves the previous snapshot", async () => {
    const store = new GroupRecords("tamper-runtime");
    const created = await create(store);
    await update(store, created.id, "next");
    const sealed = await readFile(snapshot(store, created.id));
    const first = await readFile(file(store, created.id, 1));
    first[0] = (first[0] ?? 0) ^ 1;
    await writeFile(file(store, created.id, 1), first);
    await expect(update(store, created.id, "must not persist")).rejects.toThrow("meeting.storage");
    expect(await readFile(snapshot(store, created.id))).toEqual(sealed);
    expect(await readdir(dirname(file(store, created.id, 1)))).toHaveLength(2);
    await expectUnavailable(new GroupRecords(store.scope), created.id);
  });

  it("refuses a truncated suffix during in-process pagination without recreating it", async () => {
    const store = new GroupRecords("missing-tail");
    const created = await create(store);
    await update(store, created.id, "next");
    await rm(file(store, created.id, 2));
    await expect(store.audit(created.id)).rejects.toThrow("meeting.storage");
    await expect(update(store, created.id, "blocked")).rejects.toThrow();
    await expectUnavailable(new GroupRecords(store.scope), created.id);
  });

  it("refuses a rolled-back or removed snapshot while the ledger still exists", async () => {
    const store = new GroupRecords("rollback-snapshot");
    const created = await create(store);
    const old = await readFile(snapshot(store, created.id));
    await update(store, created.id, "next");
    await writeFile(snapshot(store, created.id), old);
    await expectUnavailable(new GroupRecords(store.scope), created.id);
    await rm(snapshot(store, created.id));
    await expectUnavailable(new GroupRecords(store.scope), created.id);
  });

  it("rejects records copied to different groups or scopes before showing or using them", async () => {
    const store = new GroupRecords("account-a");
    const one = await create(store);
    const two = await create(store);
    const second = new GroupRecords("account-b");
    await mkdir(second.directory, { recursive: true });
    await cp(snapshot(store, one.id), snapshot(second, one.id));
    await cp(dirname(file(store, one.id, 1)), dirname(file(second, one.id, 1)), {
      recursive: true,
    });
    await expectUnavailable(second, one.id);
    await writeFile(file(store, two.id, 1), await readFile(file(store, one.id, 1)));
    await expect(store.audit(two.id)).rejects.toThrow();
    await expectUnavailable(new GroupRecords(store.scope), two.id);
  });

  it("associates asynchronous task status and returned material with their original topic", async () => {
    const store = new GroupRecords("topics");
    const created = await create(store);
    const task = randomUUID();
    await addTask(store, created.id, task);
    const otherTopic = randomUUID();
    await store.update(
      created.id,
      (value) => {
        const g = must(value);
        g.topic = otherTopic;
        g.topics.push({ id: otherTopic, title: "New", budget: 60000, tokens: 0, automatic: 0 });
        return value;
      },
      "topic",
    );
    await store.update(
      created.id,
      (value) => {
        must(must(value).tasks[0]).status = "failed";
        return value;
      },
      "task.update",
      task,
    );
    await store.update(
      created.id,
      (value) => value,
      "meeting.minutes",
      randomUUID(),
      created.topic,
    );
    const events = (await new GroupRecords(store.scope).audit(created.id)).events;
    expect(events.slice(0, 3).map((event) => [event.kind, event.topic])).toEqual([
      ["meeting.minutes", created.topic],
      ["task.update", created.topic],
      ["topic", otherTopic],
    ]);
  });

  it("isolates an unavailable group and keeps healthy groups independently editable", async () => {
    const store = new GroupRecords("isolation");
    const damaged = await create(store);
    const healthy = await create(store);
    await rm(file(store, damaged.id, 1));
    await expect(store.audit(damaged.id)).rejects.toThrow();
    await expectUnavailable(store, damaged.id);
    expect((await update(store, healthy.id, "Still editable")).revision).toBe(2);
    const restarted = new GroupRecords(store.scope);
    expect((await restarted.list()).map((g) => g.id)).toEqual([healthy.id]);
    await expectUnavailable(restarted, damaged.id);
    expect((await restarted.audit(healthy.id)).events).toHaveLength(2);
  });

  it("opens, paginates and appends a seeded 1024-record sealed history", async () => {
    const store = new GroupRecords("long-history");
    const g = group();
    const total = 1024;
    await seedHistory(store, g, total);
    const start = performance.now();
    expect((await store.list())[0]?.revision).toBe(total);
    const loaded = performance.now();
    const first = await store.audit(g.id, undefined, 50);
    const paged = performance.now();
    expect(first.events).toHaveLength(50);
    expect(first.events[0]?.sequence).toBe(total);
    expect(first.nextBefore).toBe(975);
    expect((await update(store, g.id, "after long history")).revision).toBe(total + 1);
    const appended = performance.now();
    const old = await store.audit(g.id, first.nextBefore, 50);
    expect(old.events[0]?.sequence).toBe(974);
    // A content change outside the recent page isn't a missing directory entry.
    // Verification of the affected page must reject it before returning that event.
    const changed = await readFile(file(store, g.id, 500));
    changed[0] = (changed[0] ?? 0) ^ 1;
    await writeFile(file(store, g.id, 500), changed);
    expect((await store.audit(g.id, undefined, 1)).events[0]?.sequence).toBe(1025);
    await expect(store.audit(g.id, 501, 1)).rejects.toThrow("meeting.storage");
    await expectUnavailable(store, g.id);
    await expectUnavailable(new GroupRecords(store.scope), g.id);
    if (process.env.KAELVIK_AUDIT_SAMPLE === "1") {
      console.info(
        JSON.stringify({
          records: total,
          restoreMs: Math.round(loaded - start),
          pageMs: Math.round(paged - loaded),
          appendMs: Math.round(appended - paged),
          codec: "authenticated fixture",
        }),
      );
    }
  });
  it("rotating append verification detects altered old content within the bounded sweep", async () => {
    const store = new GroupRecords("rotating-verification");
    const g = group();
    await seedHistory(store, g, 96);
    expect((await store.list())[0]?.revision).toBe(96);
    await writeFile(file(store, g.id, 70), Buffer.from("truncated contents"));
    expect((await update(store, g.id, "first bounded check")).revision).toBe(97);
    expect((await update(store, g.id, "second bounded check")).revision).toBe(98);
    // The third 32-record sweep reaches the old record. It must reject the
    // proposed next revision; no event or snapshot may be silently repaired.
    const sealed = await readFile(snapshot(store, g.id));
    await expect(update(store, g.id, "must fail")).rejects.toThrow("meeting.storage");
    expect(await readFile(snapshot(store, g.id))).toEqual(sealed);
    await expect(readFile(file(store, g.id, 99))).rejects.toMatchObject({ code: "ENOENT" });
    await expectUnavailable(store, g.id);
    await expectUnavailable(new GroupRecords(store.scope), g.id);
  });
  it("denies new writes when OS sealing is unavailable rather than exposing plaintext", async () => {
    const store = new GroupRecords("no-seal");
    await create(store);
    injected.available = false;
    await expect(store.update("", () => group())).rejects.toThrow("meeting.storage");
    await expect(store.list()).rejects.toThrow("meeting.storage");
  });
});
