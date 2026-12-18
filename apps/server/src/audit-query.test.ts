import type { AuditRecord, AuditSummary } from "@kaelvik/protocol";
import type { INestApplication } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { AuditService, auditQuery } from "./audit.service.js";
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
  headers: Record<string, string | undefined>;
  body: string;
  json(): unknown;
}

describe("audit queries", () => {
  it("reads filters from a query string and ignores malformed ones", () => {
    expect(
      auditQuery({ actor: " dev ", tool: "", since: "abc", until: "1700000000000", text: "rm" }),
    ).toEqual({ actor: "dev", until: 1_700_000_000_000, text: "rm" });
  });
});

describe("audit search and timeline", () => {
  let app: INestApplication;
  const call = (url: string) =>
    (app.getHttpAdapter().getInstance() as { inject(options: object): Promise<Injected> }).inject({
      method: "GET",
      url,
      headers: { authorization: `Bearer ${config.adminToken}` },
    });

  beforeAll(async () => {
    app = await createApp(config, { quiet: true });
    await app.getHttpAdapter().getInstance().ready();
    const audit = app.get(AuditService);
    const org = app.get(Database).defaultOrg;
    await audit.record(org, "alice", { tool: "member", target: "bob", decision: "invited" });
    await audit.record(org, "alice", { tool: "policy", target: "v2", decision: "published" });
    await audit.record(org, "carol", { tool: "member", target: "dave_x", decision: "invited" });
  }, 30000);
  afterAll(() => app.close());

  it("narrows the record by tool, account and text, and pages a timeline oldest first", async () => {
    const byTool = (await call("/v1/admin/audit/events?tool=member")).json() as {
      events: AuditRecord[];
    };
    expect(byTool.events.map((event) => event.target)).toEqual(["dave_x", "bob"]);
    const byText = (await call("/v1/admin/audit/events?text=DAVE")).json() as {
      events: AuditRecord[];
    };
    expect(byText.events.map((event) => event.actor)).toEqual(["carol"]);
    // "_" is matched literally, not as a wildcard.
    const literal = (await call("/v1/admin/audit/events?text=e_x")).json() as {
      events: AuditRecord[];
    };
    expect(literal.events).toHaveLength(1);
    const timeline = (
      await call("/v1/admin/audit/events?order=asc&limit=2&device=control-plane&log=admin")
    ).json() as { events: AuditRecord[]; next?: number };
    expect(timeline.events.map((event) => event.n)).toEqual([1, 2]);
    const rest = (
      await call(
        `/v1/admin/audit/events?order=asc&limit=2&device=control-plane&log=admin&after=${timeline.next}`,
      )
    ).json() as { events: AuditRecord[] };
    expect(rest.events[0]?.n).toBe(3);
  });

  it("summarizes the filtered slice by outcome, member, action and day", async () => {
    const summary = (await call("/v1/admin/audit/summary?tool=member")).json() as AuditSummary;
    expect(summary.total).toBe(2);
    expect(summary.byActor.map((row) => row.key).sort()).toEqual(["alice", "carol"]);
    expect(summary.byDecision).toEqual([{ key: "invited", count: 2 }]);
    expect(summary.byTool).toEqual([{ key: "member", count: 2 }]);
    expect(summary.byDay).toHaveLength(1);
    // Narrowing the slice narrows every part of the answer.
    const one = (await call("/v1/admin/audit/summary?actor=carol")).json() as AuditSummary;
    expect(one.total).toBe(1);
    expect(one.byActor).toEqual([{ key: "carol", count: 1 }]);
  });
});

describe("audit retention", () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createApp(config, { quiet: true });
    await app.getHttpAdapter().getInstance().ready();
  }, 30000);

  afterAll(async () => {
    await app?.close();
  });

  it("prunes expired records, marks the chain, and keeps the remainder verifiable", async () => {
    const audit = app.get(AuditService);
    const db = app.get(Database);
    const org = db.defaultOrg;
    // The first three are old enough to expire; uploads carry their own
    // timestamps, which is also how genuinely old desktop records arrive.
    const stale = Date.now() - 10 * 86_400_000;
    const user = { login: "dev", name: "dev", devices: [] } as never;
    for (const n of [1, 2, 3]) {
      await audit.append(org, user, { device: "laptop", log: "conversation" }, [
        {
          seq: n,
          ts: stale + n,
          tool: "shell_run",
          target: `command-${n}`,
          decision: "allowed",
          detail: "",
          project: "",
          actor: "dev",
        },
      ]);
    }
    await audit.record(org, "alice", { tool: "member", target: "user-4", decision: "invited" });
    await audit.record(org, "alice", { tool: "member", target: "user-5", decision: "invited" });
    const cutoff = Date.now() - 7 * 86_400_000;
    const removed = await audit.prune(org, cutoff, 7);
    expect(removed).toBe(3);

    // the pruning itself is in the chain
    const page = await audit.list(org, { limit: 10 });
    const marker = page.events.find((event) => event.decision === "pruned");
    expect(marker).toBeDefined();
    expect(marker?.detail).toContain("3 records");
    expect(marker?.detail).toContain("7-day retention");

    // what remains verifies, and the result says where the verifiable span starts
    const verdict = await audit.verify(org);
    expect(verdict.ok).toBe(true);
    expect(verdict.since).toBe(4);
    expect(verdict.count).toBe(3); // records 4 and 5 plus the pruning marker

    // a second run finds nothing to do
    expect(await audit.prune(org, cutoff, 7)).toBe(0);
  });

  it("never removes the record the chain head points to", async () => {
    // A fresh server whose only records are stale: everything is expired, and
    // the head must still survive because verification checks the tail against it.
    const isolated = await createApp(config, { quiet: true });
    await isolated.getHttpAdapter().getInstance().ready();
    try {
      const audit = isolated.get(AuditService);
      const db = isolated.get(Database);
      const org = db.defaultOrg;
      const stale = Date.now() - 30 * 86_400_000;
      const user = { login: "dev", name: "dev", devices: [] } as never;
      for (const n of [1, 2, 3]) {
        await audit.append(org, user, { device: "laptop", log: "old" }, [
          {
            seq: n,
            ts: stale + n,
            tool: "shell_run",
            target: `stale-${n}`,
            decision: "allowed",
            detail: "",
            project: "",
            actor: "dev",
          },
        ]);
      }
      const [head] = await db.within(org, async (tx) => {
        const { auditChain } = await import("./schema.js");
        const { eq } = await import("drizzle-orm");
        return tx.select().from(auditChain).where(eq(auditChain.orgId, org));
      });
      const cutoff = Date.now() - 7 * 86_400_000;
      const removed = await audit.prune(org, cutoff, 7);
      expect(removed).toBe(2);
      const verdict = await audit.verify(org);
      expect(verdict.ok).toBe(true);
      const page = await audit.list(org, { limit: 10 });
      // the head - stale-3 - survived its own expiry, plus the pruning marker
      expect(page.events.some((event) => event.target === "stale-3")).toBe(true);
      expect(page.events.some((event) => event.target === "stale-1")).toBe(false);
      // head.n was read before the marker write; the head record itself is at that position
      expect(page.events.some((event) => event.n === head?.n)).toBe(true);
    } finally {
      await isolated.close();
    }
  });
});

describe("audit listeners", () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createApp(config, { quiet: true });
    await app.getHttpAdapter().getInstance().ready();
  }, 30000);

  afterAll(async () => {
    await app?.close();
  });

  it("fires for committed admin records and desktop uploads, and swallows listener failure", async () => {
    const audit = app.get(AuditService);
    const org = app.get(Database).defaultOrg;
    const seen: { org: string; tool: string; log: string }[] = [];
    const off = audit.addListener((heardOrg, record) => {
      seen.push({ org: heardOrg, tool: record.tool, log: record.log });
    });
    audit.addListener(() => {
      throw new Error("a listener may fail without taking the chain down");
    });
    try {
      await audit.record(org, "alice", { tool: "member", target: "bob", decision: "invited" });
      await audit.append(
        org,
        { login: "dev", name: "dev", devices: [] } as never,
        { device: "laptop", log: "conversation" },
        [
          {
            seq: 1,
            ts: Date.now(),
            tool: "shell_run",
            target: "ls",
            decision: "allowed",
            detail: "",
            project: "erp",
            actor: "dev",
          },
        ],
      );
    } finally {
      off();
    }
    expect(seen.some((r) => r.tool === "member" && r.log === "admin")).toBe(true);
    expect(seen.some((r) => r.tool === "shell_run" && r.log === "conversation")).toBe(true);
    expect(seen.every((r) => r.org === org)).toBe(true);
  });

  it("stops firing once unregistered", async () => {
    const audit = app.get(AuditService);
    const org = app.get(Database).defaultOrg;
    let count = 0;
    const off = audit.addListener(() => {
      count += 1;
    });
    await audit.record(org, "alice", { tool: "a", target: "b", decision: "x" });
    off();
    const before = count;
    await audit.record(org, "alice", { tool: "a", target: "b", decision: "x" });
    expect(count).toBe(before);
  });
});
