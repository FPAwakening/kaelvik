import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { INestApplication } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { AuthService } from "./auth.service.js";
import type { Config } from "./config.js";
import { Database } from "./database.js";
import type { DevicePoll, DeviceStart, IdentityProvider } from "./identity.js";
import { ProjectsService } from "./projects.service.js";
import { RunnerService } from "./runner.service.js";
import { SubmissionService } from "./submission.service.js";
import type { Ticket, TicketSource } from "./tickets.js";
import { TicketsService } from "./tickets.service.js";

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

const ticketsOnOffer: Ticket[] = [
  {
    key: "ERP-101",
    title: "Refund endpoint loses the currency",
    status: "To Do",
    url: "https://jira.example/browse/ERP-101",
    detail: "POST /refunds silently drops `currency` when the body is form-encoded.",
    assignee: "dev",
  },
];
const reported: { key: string; text: string }[] = [];
const fakeSource: TicketSource = {
  list: async () => ticketsOnOffer,
  report: async (key, text) => {
    reported.push({ key, text });
  },
};

interface Injected {
  statusCode: number;
  body: string;
  json(): Record<string, unknown>;
}

describe("ticket integration (FR-GIT-06)", () => {
  let app: INestApplication;
  let work: string;
  const provider = new Instant();
  let org = "";
  let verification: unknown;
  const call = (
    method: "GET" | "POST" | "DELETE",
    url: string,
    token?: string,
    payload?: unknown,
  ) =>
    (app.getHttpAdapter().getInstance() as { inject(options: object): Promise<Injected> }).inject({
      method,
      url,
      payload,
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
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
    work = mkdtempSync(join(tmpdir(), "kaelvik-tickets-test-"));
    config.dataDir = join(work, "data");
    const fixture = join(work, "fixture");
    mkdirSync(fixture, { recursive: true });
    execFileSync("git", ["init", "-b", "main", fixture]);
    execFileSync("git", ["-C", fixture, "config", "user.email", "t@e.com"]);
    execFileSync("git", ["-C", fixture, "config", "user.name", "T"]);
    writeFileSync(join(fixture, "README.md"), "fixture\n");
    execFileSync("git", ["-C", fixture, "add", "."]);
    execFileSync("git", ["-C", fixture, "commit", "-m", "init"]);
    app = await createApp(config, {
      quiet: true,
      provider,
      tickets: fakeSource,
      runner: {
        publicUrl: "http://127.0.0.1:1",
        host: {
          token: async () => ({ token: "t", expiresAt: Date.now() + 3_600_000 }),
          cloneCredential: async (repo: string) => ({
            url: `https://git.example/${repo}.git`,
            header: "basic ignored",
            expiresAt: Date.now() + 3_600_000,
          }),
          openPullRequest: async () => {
            throw new Error("no pull request in this test");
          },
          pullRequestSnapshot: async () => undefined,
          hasPullRequestComment: async () => true,
          commentOnPullRequest: async () => undefined,
          ciStatus: async () => ({ state: "unknown", summary: "no checks" }),
        } as never,
        clone: async (_credential, into) => {
          cpSync(fixture, into, { recursive: true });
        },
        spawn: ((_c: string, _a: readonly string[], _o: object) => {
          // The child answers instantly and exits — the task is about the row.
          const child = new EventEmitter() as EventEmitter & {
            stdout: PassThrough;
            stderr: PassThrough;
            stdin: Writable;
            kill: () => boolean;
          };
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.stdin = new Writable({ write: (_c2, _e, done) => done() });
          child.kill = () => true;
          setImmediate(() => {
            child.stdout.end(
              `${JSON.stringify({ reason: "completed", verification, changed: [], usage: {} })}\n`,
            );
            child.emit("close", 0);
          });
          return child;
        }) as never,
      },
    });
    await app.getHttpAdapter().getInstance().ready();
    const database = await app.resolve(Database);
    org = database.defaultOrg;
    await signIn("dev");
    const [user] = (
      (await database.within(org, (d) =>
        d.execute(sql`select id from users where login = 'dev'`),
      )) as unknown as { rows: { id: string }[] }
    ).rows;
    if (user === undefined) throw new Error("dev did not sign in");
    const projects = await app.resolve(ProjectsService);
    const projectId = await projects.create(org, "acme/widgets", "Widgets");
    await projects.setMember(org, projectId, user.id, "developer");
  }, 90000);
  afterAll(async () => {
    await app.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 4 });
  });

  it("lists the source's open tickets to administrators", async () => {
    const listed = await call("GET", "/v1/admin/tickets", config.adminToken);
    expect(listed.statusCode).toBe(200);
    expect((listed.json().tickets as Ticket[])[0]?.key).toBe("ERP-101");
    // A member without the capability cannot read it.
    const dev = await signIn("dev");
    expect((await call("GET", "/v1/admin/tickets", dev)).statusCode).toBe(403);
  });

  it("queues a task seeded from a ticket and writes the outcome back once", async () => {
    const boss = await signIn("boss");
    const created = await call("POST", "/v1/admin/tickets/run", boss, {
      key: "ERP-101",
      repo: "acme/widgets",
    });
    expect(created.statusCode).toBe(200);
    const task = created.json() as { id: string; ticketRef?: string };
    expect(task.ticketRef).toBe("ERP-101");

    // An unknown key is a clean refusal.
    expect(
      (
        await call("POST", "/v1/admin/tickets/run", boss, {
          key: "ERP-999",
          repo: "acme/widgets",
        })
      ).statusCode,
    ).toBe(404);

    // Wait for the instant child to finish, then let the write-back tick run.
    const { db, tickets } = {
      db: await app.resolve(Database),
      tickets: await app.resolve(TicketsService),
    };
    for (let waited = 0; waited < 200; waited += 1) {
      const status = (await db.within(org, (d) =>
        d.execute(sql`select status from runner_tasks where id = ${task.id}`),
      )) as { rows: { status: string }[] };
      if (status.rows[0]?.status === "done") break;
      await new Promise((done) => setTimeout(done, 100));
    }
    reported.length = 0;
    const unavailable = vi
      .spyOn(fakeSource, "report")
      .mockRejectedValueOnce(new Error("unavailable"));
    await tickets.tick(org);
    expect(unavailable.mock.calls[0]?.[3]).toBe(`runner-${task.id}-outcome`);
    unavailable.mockRestore();
    const pending = (await db.within(org, (d) =>
      d.execute(sql`update runner_tasks set ticket_claimed_at = now() - interval '6 minutes'
        where id = ${task.id} and ticket_notified = false and ticket_attempts = 1 returning verification`),
    )) as { rows: { verification: string }[] };
    expect(pending.rows[0]?.verification).toBe("not_run");
    await Promise.all([tickets.tick(org), tickets.tick(org)]);
    expect(reported.length).toBe(1);
    expect(reported[0]?.key).toBe("ERP-101");
    expect(reported[0]?.text).toContain("acme/widgets");
    // Exactly once: a second tick has nothing left to say.
    await tickets.tick(org);
    expect(reported.length).toBe(1);
  });

  it.each(["passing", "given_up"])(
    "reports the PR and its eventual %s verdict separately",
    async (verdict) => {
      const boss = await signIn("boss");
      const response = await call("POST", "/v1/admin/tickets/run", boss, {
        key: "ERP-101",
        repo: "acme/widgets",
        submit: { base: "main", title: "report" },
      });
      expect(response.statusCode).toBe(200);
      const id = String(response.json().id);
      const runner = app.get(RunnerService);
      await vi.waitFor(async () => expect((await runner.get(org, id))?.status).toBe("done"), {
        timeout: 15000,
      });
      const db = app.get(Database);
      const tickets = app.get(TicketsService);
      const branch = `kaelvik/${id}`;
      const review = "https://git.example/pull/123";
      await db.within(org, (d) =>
        d.execute(sql`
      insert into runner_submissions (org_id, task_id, repo, branch, base, base_commit, commit, title, status, url)
      values (${org}, ${id}, 'acme/widgets', ${branch}, 'main', ${"a".repeat(40)}, ${"b".repeat(40)}, 'review', 'opened', ${review})`),
      );
      const report = vi.spyOn(fakeSource, "report");
      try {
        await Promise.all([tickets.tick(org), tickets.tick(org)]);
        await tickets.tick(org);
        expect(report).toHaveBeenCalledTimes(1);
        const interim = report.mock.calls[0];
        expect(interim?.[1]).toContain("CI");
        expect(interim?.[1]).not.toContain("完成");
        expect(interim?.[1]).toContain(review);
        if (verdict === "passing") {
          // The repair has no ticket of its own. Its verdict belongs to the original ticket.
          await db.within(org, async (d) => {
            await d.execute(sql`update runner_submissions set ci_state = 'superseded'
            where task_id = ${id}`);
            await d.execute(sql`with repair as (
            insert into runner_tasks (org_id, repo, creator_id, creator_login, status, fix_of)
            select t.org_id, t.repo, t.creator_id, t.creator_login, 'done', s.id
              from runner_tasks t join runner_submissions s on s.task_id = t.id where t.id = ${id}
            returning id)
            insert into runner_submissions (org_id, task_id, repo, branch, base, base_commit, commit, title, status, url, ci_state)
            select ${org}, repair.id, 'acme/widgets', ${branch}, 'main', ${"a".repeat(40)},
              ${"c".repeat(40)}, 'fix', 'opened', ${review}, 'passing' from repair`);
          });
        } else {
          await db.within(org, (d) =>
            d.execute(sql`update runner_submissions set ci_state = 'given_up'
          where task_id = ${id}`),
          );
        }
        report.mockRejectedValueOnce(new Error("unavailable"));
        await tickets.tick(org);
        await db.within(org, (d) =>
          d.execute(sql`update runner_tasks
        set ticket_claimed_at = now() - interval '6 minutes' where id = ${id}`),
        );
        await Promise.all([tickets.tick(org), tickets.tick(org)]);
        await tickets.tick(org);
        expect(report).toHaveBeenCalledTimes(3);
        const final = report.mock.calls[2];
        expect(final?.[3]).toBe(report.mock.calls[1]?.[3]);
        expect(final?.[3]).not.toBe(interim?.[3]);
        expect(final?.[1]).toContain(verdict === "passing" ? "CI 通过" : "CI 未通过");
        expect(final?.[1]).toContain((verdict === "passing" ? "c" : "b").repeat(8));
        expect(final?.[1]).toContain(review);
      } finally {
        report.mockRestore();
      }
    },
  );

  it.each(["failed", "blocked", "unknown"])(
    "keeps execution separate from %s verification",
    async (status) => {
      const boss = await signIn("boss");
      verification = { status, final: true };
      try {
        const response = await call("POST", "/v1/admin/tickets/run", boss, {
          key: "ERP-101",
          repo: "acme/widgets",
          submit: { base: "", title: "report" },
        });
        const id = String(response.json().id);
        const runner = app.get(RunnerService);
        await vi.waitFor(
          async () => {
            expect(await runner.get(org, id)).toMatchObject({
              status: "done",
              verification: status,
            });
          },
          { timeout: 15000 },
        );
        reported.length = 0;
        const tickets = app.get(TicketsService);
        await tickets.tick(org);
        expect(reported).toEqual([]);
        await app.get(SubmissionService).tick(org);
        expect(await runner.submission(org, id)).toMatchObject({
          status: "failed",
          approvalId: null,
          error: `automatic verification: ${status}`,
        });
        await tickets.tick(org);
        expect(reported).toHaveLength(1);
        expect(reported[0]?.text).toContain(`automatic verification: ${status}`);
      } finally {
        verification = undefined;
      }
    },
  );
});
