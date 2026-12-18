import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { INestApplication } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { AuditService } from "./audit.service.js";
import { AuthService } from "./auth.service.js";
import { CiService } from "./ci.service.js";
import type { Config } from "./config.js";
import { Database } from "./database.js";
import type { CiVerdict } from "./github-app.js";
import type { DevicePoll, DeviceStart, IdentityProvider } from "./identity.js";
import { ProjectsService } from "./projects.service.js";
import { RunnerService } from "./runner.service.js";
import { SubmissionService } from "./submission.service.js";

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
  ci: { fixAttempts: 1 },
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

/** A runner child that finishes instantly with a canned JSON result. */
const instantChild = (result: unknown) => {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: Writable;
    kill: () => boolean;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({ write: (_c, _e, done) => done() });
  child.kill = () => true;
  setImmediate(() => {
    child.stdout.end(`${JSON.stringify(result)}\n`);
    child.emit("close", 0);
  });
  return child;
};

/** A submission driver speaking the line protocol, scripted per mode. */
class FakeDriver {
  static spawned: { file: string; stdin: string[] }[] = [];
  static verify: Record<string, unknown> = {
    type: "verify",
    ok: true,
    commit: "a".repeat(40),
    checks: ["secrets scan", "checks"],
  };
  static push(urlOf: (answered: string) => string): FakeDriver {
    const driver = new FakeDriver("push");
    driver.onAnswer = (answer) => {
      if (typeof answer.token === "string") {
        driver.emit({ type: "pr_request", commit: FakeDriver.verify.commit });
      } else if (typeof answer.url === "string") {
        driver.emit({ type: "result", ok: true, url: urlOf(answer.url) });
        setImmediate(() => driver.child.emit("close", 0));
      }
    };
    return driver;
  }
  static verifier(): FakeDriver {
    return new FakeDriver("verify");
  }

  readonly child: EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: Writable;
    kill: () => boolean;
  };
  onAnswer: (answer: Record<string, unknown>) => void = () => undefined;

  constructor(readonly mode: "verify" | "push") {
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      stdin: Writable;
      kill: () => boolean;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const stdin: string[] = [];
    const driver = this;
    child.stdin = new Writable({
      write(chunk, _e, done) {
        const text = String(chunk);
        stdin.push(text);
        try {
          driver.onAnswer(JSON.parse(text.trim()) as Record<string, unknown>);
        } catch {
          // partial line; ignore
        }
        done();
      },
    });
    child.kill = () => true;
    this.child = child;
    FakeDriver.spawned.push({ file: mode, stdin });
    if (mode === "verify") {
      setImmediate(() => {
        this.emit(FakeDriver.verify);
        child.emit("close", 0);
      });
    } else {
      setImmediate(() =>
        this.emit({ type: "credential_request", commit: FakeDriver.verify.commit }),
      );
    }
  }

  emit(line: Record<string, unknown>): void {
    this.child.stdout.write(`${JSON.stringify(line)}\n`);
  }
}

describe("CI watching and repair (FR-GIT-05)", () => {
  let app: INestApplication;
  let work: string;
  const provider = new Instant();
  let org: string;
  let devId = "";
  const verdicts: CiVerdict[] = [];
  const calls: { repo: string; commit: string }[] = [];
  let pulls = 0;
  const fakeHost = {
    token: async () => ({ token: "push-token", expiresAt: Date.now() + 3_600_000 }),
    cloneCredential: async (repo: string) => ({
      url: `https://git.example/${repo}.git`,
      header: "basic ignored",
      expiresAt: Date.now() + 3_600_000,
    }),
    openPullRequest: async () => {
      pulls += 1;
      throw new Error("a fix push must reuse the pull request, not open one");
    },
    pullRequestSnapshot: async () => undefined,
    hasPullRequestComment: async () => true,
    commentOnPullRequest: async () => undefined,
    ciStatus: async (repo: string, commit: string): Promise<CiVerdict> => {
      calls.push({ repo, commit });
      return verdicts.shift() ?? { state: "unknown", summary: "no more scripted verdicts" };
    },
  };
  const services = async () => {
    const database = await app.resolve(Database);
    return {
      db: database,
      org: database.defaultOrg,
      ci: await app.resolve(CiService),
      submissions: await app.resolve(SubmissionService),
    };
  };
  /** Seeds a finished task and its opened submission, all control-plane written. */
  const seedSubmission = async (branch: string, commit: string, url: string) => {
    const { db } = await services();
    return db.within(org, async (d) => {
      const task = (await d.execute(
        sql`insert into runner_tasks (org_id, repo, creator_id, creator_login, status, submit_mode, submit_base, submit_base_commit, submit_title, finished_at)
            values (${org}, 'acme/widgets', ${devId}, 'dev', 'done', 'deferred', 'main', ${"b".repeat(40)}, 'add widgets', now())
            returning id`,
      )) as unknown as { rows: { id: string }[] };
      const taskId = task.rows[0]?.id;
      if (!taskId) throw new Error("task was not created");
      const submission = (await d.execute(
        sql`insert into runner_submissions (org_id, task_id, repo, branch, base, base_commit, commit, title, status, url, finished_at)
            values (${org}, ${taskId}, 'acme/widgets', ${branch}, 'main', ${"b".repeat(40)}, ${commit}, 'add widgets', 'opened', ${url}, now())
            returning id`,
      )) as unknown as { rows: { id: string }[] };
      const submissionId = submission.rows[0]?.id;
      if (!submissionId) throw new Error("submission was not created");
      return { taskId, submissionId };
    });
  };
  const ciRow = async (id: string) => {
    const { db } = await services();
    const rows = (await db.within(org, (d) =>
      d.execute(sql`select * from runner_submissions where id = ${id}`),
    )) as unknown as { rows: Record<string, unknown>[] };
    return rows.rows[0];
  };

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "kaelvik-ci-test-"));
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
      runner: {
        publicUrl: "http://127.0.0.1:1",
        host: fakeHost as never,
        clone: async (_credential, into) => {
          cpSync(fixture, into, { recursive: true });
        },
        spawn: ((_c: string, _a: readonly string[], _o: object) =>
          instantChild({ reason: "done", changed: [], usage: {} })) as never,
      },
      submissions: {
        host: fakeHost as never,
        spawn: ((_c: string, args: readonly string[], _o: object) => {
          const file = String(args[1] ?? "");
          const driver = file.includes("submission-push")
            ? FakeDriver.push((answered) => answered)
            : FakeDriver.verifier();
          return driver.child as never;
        }) as never,
      },
    });
    await app.getHttpAdapter().getInstance().ready();
    const database = await app.resolve(Database);
    org = database.defaultOrg;
    // Sign-in mints the member; the project and its developer role follow.
    provider.who = "dev";
    const auth = await app.resolve(AuthService);
    const started = await auth.start(Date.now());
    const result = await auth.poll(started?.handle ?? "", Date.now());
    if (result.status !== "ok") throw new Error("sign-in failed");
    const users = (await database.within(org, (d) =>
      d.execute(sql`select id from users where login = 'dev'`),
    )) as { rows: { id: string }[] };
    const developer = users.rows[0];
    if (!developer) throw new Error("developer was not found");
    devId = developer.id;
    const projects = await app.resolve(ProjectsService);
    const projectId = await projects.create(org, "acme/widgets", "Widgets");
    await projects.setMember(org, projectId, devId, "developer");
    // The submission worker verifies against a signed bundle — publish one.
    const published = await (
      app.getHttpAdapter().getInstance() as {
        inject(options: object): Promise<{ statusCode: number; body: string }>;
      }
    ).inject({
      method: "POST",
      url: "/v1/admin/policy",
      payload: { procedures: [] },
      headers: { authorization: `Bearer ${config.adminToken}` },
    });
    expect(published.statusCode).toBe(201);
  }, 90000);
  afterAll(async () => {
    await app.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 4 });
  });

  it("records pending and passing verdicts and respects the cooldown", async () => {
    const seeded = await seedSubmission(
      "kaelvik/orig-1",
      "c".repeat(40),
      "https://git.example/pr/1",
    );
    const { ci } = await services();
    verdicts.push({ state: "pending", summary: "2 of 5 checks still running" });
    await ci.tick(org);
    expect((await ciRow(seeded.submissionId))?.ci_state).toBe("pending");
    verdicts.push({ state: "passing", summary: "5 checks passed" });
    await ci.tick(org);
    // The cooldown keeps the second tick from polling at all.
    expect(calls.length).toBe(1);
    const { db } = await services();
    await db.within(org, (d) =>
      d.execute(
        sql`update runner_submissions set ci_checked_at = now() - interval '10 minutes' where id = ${seeded.submissionId}`,
      ),
    );
    await ci.tick(org);
    expect((await ciRow(seeded.submissionId))?.ci_state).toBe("passing");
    expect(calls.length).toBe(2);
  });

  it("queues a repair on failing CI, and the fix submission reuses the pull request", async () => {
    const branch = "kaelvik/orig-2";
    const url = "https://git.example/acme/widgets/pull/2";
    const seeded = await seedSubmission(branch, "d".repeat(40), url);
    const { ci, submissions, db } = await services();
    verdicts.push({ state: "failing", summary: "build: failure — compile error" });
    await ci.tick(org);
    expect((await ciRow(seeded.submissionId))?.ci_state).toBe("fixing");

    // The repair is an ordinary deferred task pinned to the review's head branch.
    const fixRows = (await db.within(org, (d) =>
      d.execute(
        sql`select id, repo, submit_head, submit_base, submit_base_commit, fix_of from runner_tasks
            where fix_of = ${seeded.submissionId}`,
      ),
    )) as unknown as { rows: Record<string, unknown>[] };
    const fix = fixRows.rows[0];
    expect(fix).toBeDefined();
    expect(fix?.submit_head).toBe(branch);
    expect(fix?.submit_base).toBe("main");
    expect(fix?.submit_base_commit).toBe("b".repeat(40));
    const prompt = readFileSync(join(work, "data-runner", String(fix?.id), "prompt.txt"), "utf8");
    expect(prompt).toContain(url);
    expect(prompt).not.toContain("undefined");

    // The instant child finishes it; the submission worker verifies then asks.
    const fixTaskId = String(fix?.id);
    for (let waited = 0; waited < 200; waited += 1) {
      const status = (await db.within(org, (d) =>
        d.execute(sql`select status from runner_tasks where id = ${fixTaskId}`),
      )) as { rows: { status: string }[] };
      if (status.rows[0]?.status === "done") break;
      await new Promise((done) => setTimeout(done, 100));
    }
    FakeDriver.verify = {
      ...FakeDriver.verify,
      commit: "e".repeat(40),
    };
    await submissions.tick(org);
    // Verification is a background driver run; wait for the row to move on.
    let fixSubmission: Record<string, unknown> | undefined;
    for (let waited = 0; waited < 100; waited += 1) {
      const row = (await db.within(org, (d) =>
        d.execute(sql`select * from runner_submissions where task_id = ${fixTaskId}`),
      )) as unknown as { rows: Record<string, unknown>[] };
      fixSubmission = row.rows[0];
      if (fixSubmission === undefined || fixSubmission.status === "checking") {
        await new Promise((done) => setTimeout(done, 100));
        continue;
      }
      break;
    }
    expect(fixSubmission?.branch).toBe(branch);
    expect(fixSubmission?.url).toBe(url);
    expect(fixSubmission?.status).toBe("awaiting_approval");

    // A person approves; the push answers the broker with the existing pull
    // request — the host is never asked to open another one.
    await db.within(org, (d) =>
      d.execute(
        sql`update approvals set status = 'approved' where id = ${String(fixSubmission?.approval_id)}`,
      ),
    );
    await submissions.tick(org);
    for (let waited = 0; waited < 100; waited += 1) {
      const status = ((await ciRow(String(fixSubmission?.id)))?.status ?? "") as string;
      if (status === "opened") break;
      await new Promise((done) => setTimeout(done, 100));
    }
    const pushed = await ciRow(String(fixSubmission?.id));
    expect(pushed?.status).toBe("opened");
    expect(pushed?.url).toBe(url);
    expect(pulls).toBe(0);
    // The broker was answered with the stored pull request's address.
    const pushDriver = FakeDriver.spawned.find((item) => item.file === "push");
    expect(pushDriver?.stdin.join("")).toContain(`"url":"${url}"`);
  });

  it("reports given-up past the repair budget and supersedes older rows on a branch", async () => {
    const { ci, db } = await services();
    // The fix for orig-2 already used the one allowed attempt; a fresh failure
    // verdict on the newest row of that branch is reported, not repaired.
    verdicts.push({ state: "failing", summary: "build: still red" });
    await db.within(org, (d) =>
      d.execute(
        sql`update runner_submissions set ci_checked_at = now() - interval '10 minutes'
            where repo = 'acme/widgets' and branch = 'kaelvik/orig-2'`,
      ),
    );
    await ci.tick(org);
    const rows = (await db.within(org, (d) =>
      d.execute(
        sql`select ci_state from runner_submissions where branch = 'kaelvik/orig-2' order by created_at`,
      ),
    )) as unknown as { rows: { ci_state: string }[] };
    expect(rows.rows.map((r) => r.ci_state)).toEqual(["superseded", "given_up"]);

    // A second opened row on the same branch supersedes the first. The older
    // row is backdated so ordering is deterministic even at equal timestamps.
    const first = await seedSubmission(
      "kaelvik/orig-3",
      "1".repeat(40),
      "https://git.example/pr/3a",
    );
    await seedSubmission("kaelvik/orig-3", "2".repeat(40), "https://git.example/pr/3a");
    await db.within(org, (d) =>
      d.execute(
        sql`update runner_submissions set created_at = now() - interval '5 minutes' where id = ${first.submissionId}`,
      ),
    );
    verdicts.push({ state: "passing", summary: "ok" });
    await ci.tick(org);
    expect((await ciRow(first.submissionId))?.ci_state).toBe("superseded");
  });

  it.each([0, 1])("fences late CI failures and side effects with budget %i", async (budget) => {
    const { db } = await services();
    const { submissionId } = await seedSubmission(
      `kaelvik/race-${budget}`,
      "f".repeat(40),
      "https://git.example/pr/race",
    );
    let deliver!: (value: CiVerdict) => void;
    const late = new Promise<CiVerdict>((resolve) => {
      deliver = resolve;
    });
    const poll = vi
      .fn()
      .mockReturnValueOnce(late)
      .mockResolvedValue({ state: "passing", summary: "current" });
    const audit = app.get(AuditService);
    const ci = new CiService(
      db,
      { ...fakeHost, ciStatus: poll } as never,
      app.get(RunnerService),
      audit,
      { fixAttempts: budget },
    );
    const notice = vi.fn(async () => {});
    ci.bindNotifier(notice);
    const old = ci.tick(org);
    try {
      await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(1));
      await ci.tick(org);
      expect(poll).toHaveBeenCalledTimes(1);
      await db.within(org, (d) =>
        d.execute(sql`update runner_submissions
        set ci_claimed_at = now() - interval '10 minutes' where id = ${submissionId}`),
      );
      await ci.tick(org);
      expect(poll).toHaveBeenCalledTimes(2);
    } finally {
      deliver({ state: "failing", summary: "obsolete" });
      await old;
    }
    expect(await ciRow(submissionId)).toMatchObject({ ci_state: "passing", ci_detail: "current" });
    expect(notice).toHaveBeenCalledTimes(1);
    const repairs = await db.within(org, (d) =>
      d.execute(sql`select id from runner_tasks where fix_of = ${submissionId}`),
    );
    expect(repairs).toMatchObject({ rows: [] });
  });

  it("does not repair an older head if a newer one opens during the host request", async () => {
    const { db } = await services();
    const branch = "kaelvik/moved";
    const url = "https://git.example/pr/moved";
    const { submissionId } = await seedSubmission(branch, "6".repeat(40), url);
    const poll = vi.fn(async () => {
      await seedSubmission(branch, "7".repeat(40), url);
      return { state: "failing", summary: "old head" };
    });
    const ci = new CiService(
      db,
      { ...fakeHost, ciStatus: poll } as never,
      app.get(RunnerService),
      app.get(AuditService),
      { fixAttempts: 1 },
    );
    const notice = vi.fn(async () => {});
    ci.bindNotifier(notice);
    await ci.tick(org);
    expect(poll).toHaveBeenCalledOnce();
    expect(notice).not.toHaveBeenCalled();
    expect(
      await db.within(org, (d) =>
        d.execute(sql`select id from runner_tasks where fix_of = ${submissionId}`),
      ),
    ).toMatchObject({ rows: [] });
  });

  it("does not replay an interrupted push after the credential boundary", async () => {
    const { db, submissions } = await services();
    const previous = FakeDriver.spawned.length;
    const { submissionId } = await seedSubmission(
      "kaelvik/interrupted",
      "1".repeat(40),
      "https://git.example/pr/42",
    );
    await db.within(org, (d) =>
      d.execute(sql`update runner_submissions set status = 'pushing',
      broker_started_at = now() - interval '16 minutes', updated_at = now() - interval '16 minutes'
      where id = ${submissionId}`),
    );
    await submissions.tick(org);
    await submissions.tick(org);
    expect(await ciRow(submissionId)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("reconcile"),
    });
    expect(FakeDriver.spawned).toHaveLength(previous);
  });

  it("rejects a different commit even when the referenced approval was granted", async () => {
    const { db, submissions } = await services();
    const previous = FakeDriver.spawned.length;
    const { submissionId, taskId } = await seedSubmission(
      "kaelvik/drift",
      "1".repeat(40),
      "https://git.example/pr/43",
    );
    await db.within(org, (d) =>
      d.execute(sql`with a as (
      insert into approvals (org_id, requester_id, kind, target, status, summary, submission_commit, expires_at)
      values (${org}, ${devId}, 'runner-submit', ${`acme/widgets ${taskId}`}, 'approved', 'test', ${"2".repeat(40)}, now() + interval '1 hour') returning id)
      update runner_submissions set status = 'awaiting_approval', approval_id = (select id from a)
      where id = ${submissionId}`),
    );
    await submissions.tick(org);
    expect(await ciRow(submissionId)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("approval"),
    });
    expect(FakeDriver.spawned).toHaveLength(previous);
  });
});
