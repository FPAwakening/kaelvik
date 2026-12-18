import { execFileSync, spawn as realSpawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { INestApplication } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { ApprovalsService } from "./approvals.service.js";
import { AuditService } from "./audit.service.js";
import { AuthService } from "./auth.service.js";
import type { Config } from "./config.js";
import { Database, Database as Db } from "./database.js";
import type { DevicePoll, DeviceStart, IdentityProvider } from "./identity.js";
import { ProjectsService } from "./projects.service.js";
import { ReplayService } from "./replay.service.js";
import { RolesService } from "./roles.service.js";
import { RunnerService } from "./runner.service.js";
import { SchedulerService } from "./scheduler.service.js";
import { SubmissionService } from "./submission.service.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;

class Instant implements IdentityProvider {
  readonly name = "github";
  who = "boss";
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

/** An OpenAI-shaped stream answering with one plain text reply and its usage. */
const sse = (...events: unknown[]) =>
  `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
const answer = (text: string) =>
  new Response(
    sse(
      { choices: [{ delta: { content: text } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 42, completion_tokens: 7 } },
    ),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
const rowsOf = (result: unknown): unknown[] =>
  Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? []);

describe("unattended runner tasks", () => {
  let app: INestApplication;
  let base: string;
  let fixture: string;
  let work: string;
  const provider = new Instant();
  const config: Config = {
    host: "127.0.0.1",
    port: 0,
    databaseUrl: undefined,
    dataDir: undefined,
    adminToken: "admin-token-for-tests-0123456789",
    github: undefined,
    githubApp: {
      appId: "4242",
      privateKey: pem,
      apiUrl: "https://api.git.example",
      host: "git.example",
    },
    oidc: undefined,
    authProvider: undefined,
    feishu: {
      appId: "fs-app",
      appSecret: "fs-secret",
      verificationToken: "fs-verify",
      chatId: "oc_chat",
    },
    admins: ["boss", "boss2"],
    members: ["dev", "peer", "rookie"],
    sessionDays: 30,
    auditRetentionDays: 0,
    replayRetentionDays: 0,
    adminDir: undefined,
    model: {
      baseUrl: "https://model.example/v1",
      name: "fake-model",
      apiKey: "server-side-key",
      contextTokens: 128_000,
      dailyTokens: 0,
      internal: false,
    },
    bundleValidityDays: 7,
    runner: { concurrency: 2, timeoutMinutes: 5 },
  };

  /** One fetch for both the code host's API and the model upstream, told apart by host. */
  const feishuNotices: { receiveId: string; text: string }[] = [];
  const upstream = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://model.example/")) return answer("TASK-ANSWER");
    if (url.includes("tenant_access_token")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "t-token", expire: 7200 }),
      );
    }
    if (url.includes("/open-apis/im/v1/messages")) {
      const body =
        init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
      const content =
        typeof body.content === "string" ? (JSON.parse(body.content) as { text?: string }) : {};
      feishuNotices.push({
        receiveId: String(body.receive_id ?? ""),
        text: String(content.text ?? ""),
      });
      return new Response(JSON.stringify({ code: 0 }));
    }
    const path = url.replace("https://api.git.example", "");
    if (path === "/repos/acme/widgets/installation") {
      return new Response(JSON.stringify({ id: 77 }), { status: 200 });
    }
    if (path === "/app/installations/77/access_tokens") {
      return new Response(
        JSON.stringify({
          token: "clone-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
        { status: 201 },
      );
    }
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  }) as typeof fetch;

  const request = (method: "GET" | "POST", url: string, token?: string, payload?: unknown) =>
    (
      app.getHttpAdapter().getInstance() as {
        inject(options: object): Promise<{ statusCode: number; body: string; json(): unknown }>;
      }
    ).inject({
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

  const hostCalls: { tokens: string[]; pulls: Record<string, unknown>[] } = {
    tokens: [],
    pulls: [],
  };
  /** The scrubbed environment of every runner child, in spawn order. */
  const childEnvs: Record<string, string>[] = [];
  const fakeHost = {
    token: async (repo: string) => {
      hostCalls.tokens.push(repo);
      return { token: "write-token", expiresAt: Date.now() + 3_600_000 };
    },
    openPullRequest: async (repo: string, spec: Record<string, unknown>) => {
      hostCalls.pulls.push({ repo, ...spec });
      return {
        url: `https://git.example/${repo}/pull/7`,
        target: "7",
        commit: execFileSync(
          "git",
          [
            "-C",
            join(work, "data-runner", String(spec.branch).split("/")[1] ?? "", "workspace"),
            "rev-parse",
            "HEAD",
          ],
          { encoding: "utf8" },
        ).trim(),
        branch: String(spec.branch),
        base: String(spec.base),
        baseCommit: "e".repeat(40),
        ours: false,
      };
    },
    cloneCredential: async () => {
      throw new Error("not used in these tests");
    },
    pullRequestSnapshot: async () => {
      throw new Error("not used in these tests");
    },
    hasPullRequestComment: async () => false,
    commentOnPullRequest: async () => {
      throw new Error("not used in these tests");
    },
    ciStatus: async () => {
      throw new Error("not used in these tests");
    },
  };

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "kaelvik-runner-test-"));
    config.dataDir = join(work, "data");
    // A repository the clone seam copies, with the remote the registered project keys on.
    fixture = join(work, "fixture");
    mkdirSync(fixture, { recursive: true });
    execFileSync("git", ["init", "-b", "main", fixture]);
    execFileSync("git", ["-C", fixture, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", fixture, "config", "user.name", "Test"]);
    execFileSync("git", [
      "-C",
      fixture,
      "remote",
      "add",
      "origin",
      "https://git.example/acme/widgets.git",
    ]);
    writeFileSync(join(fixture, "README.md"), "fixture\n");
    execFileSync("git", ["-C", fixture, "add", "."]);
    execFileSync("git", ["-C", fixture, "commit", "-m", "start"]);

    // The runner child calls back over real TCP, so the app must really listen.
    const net = await import("node:net");
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const chosen = (probe.address() as { port: number }).port;
        probe.close(() => resolve(chosen));
      });
    });
    base = `http://127.0.0.1:${port}`;
    app = await createApp(config, {
      quiet: true,
      provider,
      fetch: upstream,
      feishuApiBase: "https://feishu.fake",
      runner: {
        publicUrl: base,
        clone: async (_credential, into) => {
          cpSync(fixture, into, { recursive: true });
        },
        spawn: ((command: string, args: readonly string[], options: object) => {
          // Real children still run; the environment is only recorded, so the
          // deferred-submission boundary the runner hands the CLI is testable.
          childEnvs.push((options as { env: Record<string, string> }).env);
          return realSpawn(command, args, options as never);
        }) as typeof realSpawn,
      },
      submissions: {
        host: fakeHost,
        spawn: ((command: string, args: readonly string[], options: object) => {
          // Verify-mode drivers stay real; push-mode drivers are the shim.
          const file = Array.isArray(args) ? String(args[1] ?? "") : "";
          const shim = join(__dirname, "..", "testlib", "push-shim.mjs");
          const rest = Array.isArray(args) ? args.slice(1) : [];
          return realSpawn(
            command,
            [file.includes("submission-push") ? shim : String(args[0] ?? ""), ...rest],
            options as never,
          );
        }) as typeof realSpawn,
      },
    });
    await app.listen(port, "127.0.0.1");
    const database = await app.resolve(Database);
    const projects = await app.resolve(ProjectsService);
    await projects.create(database.defaultOrg, "acme/widgets", "Widgets");
  }, 60000);

  afterAll(async () => {
    await app.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 4 });
  });

  it("runs a task end to end: cloned, answered, recorded, session revoked", {
    timeout: 120000,
  }, async () => {
    const boss = await signIn("boss");
    const published = await request("POST", "/v1/admin/policy", boss, {
      procedures: [],
      recordSessions: true,
      permissions: { protectedPaths: [{ pattern: "custom.secret", mode: "hidden" }] },
    });
    expect(published.statusCode).toBe(201);
    const created = await request("POST", "/v1/admin/runner/tasks", boss, {
      repo: "acme/widgets",
      prompt: "say hello",
    });
    if (created.statusCode !== 201)
      throw new Error(`create failed: ${created.statusCode} ${created.body}`);
    const { id } = created.json() as { id: string };

    let task: { status: string; error: string } = { status: "", error: "" };
    for (let waited = 0; waited < 600; waited += 1) {
      const got = await request("GET", `/v1/admin/runner/tasks/${id}`, boss);
      if (got.statusCode !== 200) throw new Error(`get failed: ${got.statusCode} ${got.body}`);
      task = got.json() as { status: string; error: string };
      if (task.status !== "pending" && task.status !== "cloning" && task.status !== "running")
        break;
      await new Promise((done) => setTimeout(done, 250));
    }
    expect(task.status).toBe("done");

    expect((await request("POST", `/v1/admin/runner/tasks/${id}/cancel`, boss)).statusCode).toBe(
      409,
    );

    const result = await request("GET", `/v1/admin/runner/tasks/${id}/result`, boss);
    expect((result.json() as { result: string }).result).toContain("TASK-ANSWER");

    // ADR 0027: because the signed policy recorded sessions, the CLI child's
    // encrypted core stream reached the control plane before the task token died.
    // The control plane only records; the stream is checked through the storage service.
    const replays = app.get(ReplayService);
    const org = app.get(Database).defaultOrg;
    const conversations = await replays.list(org);
    const recorded = conversations.find(
      (conversation) => conversation.project === "acme/widgets" && conversation.owner === "boss",
    );
    expect(recorded).toBeDefined();
    if (recorded === undefined) throw new Error("runner session replay missing");
    const frames = await replays.read(org, recorded.conversation);
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.map((frame) => frame.seq)).toEqual(
      Array.from({ length: frames.length }, (_, index) => index),
    );
    expect(recorded.conversation).toBe(id);
    const transcript = JSON.stringify(frames.map((frame) => frame.body));
    expect(transcript).toContain("say hello");
    expect(transcript).toContain("TASK-ANSWER");

    // ADR 0068: the frozen workspace can be handed to the responsible member as
    // an ordinary handoff package. The test adds an uncommitted change after the
    // child has exited, as a frozen task workspace would contain it.
    const workspace = join(work, "data-runner", id, "workspace");
    writeFileSync(join(workspace, "runner-output.txt"), "unfinished work\n");
    writeFileSync(join(workspace, "custom.secret"), "must stay behind\n");
    const mine = await request("GET", "/v1/runner/tasks", boss);
    expect(mine.statusCode).toBe(200);
    expect((mine.json() as { id: string }[]).some((task) => task.id === id)).toBe(true);
    const takeover = await request("POST", `/v1/runner/tasks/${id}/takeover`, boss);
    expect(takeover.statusCode).toBe(200);
    const handoff = takeover.json() as {
      format: string;
      repository?: string;
      git?: { base: string; bundle: string; snapshot: boolean; withheld: string[] };
      messages: { role: string; content: unknown }[];
    };
    expect(handoff.format).toBe("kaelvik.handoff");
    expect(handoff.repository).toBe("acme/widgets");
    expect(handoff.git?.snapshot).toBe(true);
    expect(handoff.git?.bundle.length).toBeGreaterThan(0);
    expect(handoff.git?.withheld).toEqual(["custom.secret"]);
    const fixtureHead = execFileSync("git", ["-C", fixture, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    expect(handoff.git?.base).toBe(fixtureHead);
    expect(handoff.messages.length).toBeGreaterThan(0);
    expect(JSON.stringify(handoff.messages[0])).toContain("machine-generated context");
    // The stream uploaded by the task's creator for this repository is rebuilt
    // into the continuation context.
    expect(JSON.stringify(handoff.messages)).toContain("say hello");
    // Provenance is tested without races or bypassing row-level security: run
    // two tasks with session recording off, then insert only the key/frame rows
    // the application role is allowed to insert. The ciphertext need not be
    // valid because provenance must be decided before decryption.
    expect(
      (
        await request("POST", "/v1/admin/policy", boss, {
          procedures: [],
          recordSessions: false,
          permissions: { protectedPaths: [{ pattern: "custom.secret", mode: "hidden" }] },
        })
      ).statusCode,
    ).toBe(201);
    const finish = async (taskId: string): Promise<void> => {
      let state = "";
      for (let waited = 0; waited < 600; waited += 1) {
        const got = await request("GET", `/v1/admin/runner/tasks/${taskId}`, boss);
        state = (got.json() as { status: string }).status;
        if (state !== "pending" && state !== "cloning" && state !== "running") break;
        await new Promise((done) => setTimeout(done, 250));
      }
      expect(state).toBe("done");
    };
    const seedReplay = async (
      taskId: string,
      project: string,
      uploaders: string[],
    ): Promise<void> => {
      await app.get(Database).within(org, async (db) => {
        await db.execute(
          sql`insert into replay_keys (org_id, conversation, wrapped_dek, created_by, project)
              values (${org}, ${taskId}, 'AAAA.AAAA', 'boss', ${project})`,
        );
        for (const [seq, uploader] of uploaders.entries()) {
          await db.execute(
            sql`insert into replay_frames (org_id, conversation, seq, kind, digest, nonce, ciphertext, uploaded_by)
                values (${org}, ${taskId}, ${seq}, 'user', ${`digest-${seq}`}, 'AAAA', 'AAAA', ${uploader})`,
          );
        }
      });
    };

    const wrongProjectCreated = await request("POST", "/v1/admin/runner/tasks", boss, {
      repo: "acme/widgets",
      prompt: "wrong project provenance",
    });
    const wrongProjectId = (wrongProjectCreated.json() as { id: string }).id;
    await finish(wrongProjectId);
    await seedReplay(wrongProjectId, "acme/elsewhere", ["boss"]);
    const wrongProject = await request("POST", `/v1/runner/tasks/${wrongProjectId}/takeover`, boss);
    expect(wrongProject.statusCode).toBe(200);
    expect((wrongProject.json() as typeof handoff).messages.length).toBe(1);

    // Streams written before the one-writer rule (or through a future hole in
    // it) are not trusted either: one frame uploaded by anyone but the task
    // creator keeps the whole replay out of the handoff.
    const mixedCreated = await request("POST", "/v1/admin/runner/tasks", boss, {
      repo: "acme/widgets",
      prompt: "mixed uploader provenance",
    });
    const mixedId = (mixedCreated.json() as { id: string }).id;
    await finish(mixedId);
    await seedReplay(mixedId, "acme/widgets", ["boss", "peer"]);
    const mixed = await request("POST", `/v1/runner/tasks/${mixedId}/takeover`, boss);
    expect(mixed.statusCode).toBe(200);
    expect((mixed.json() as typeof handoff).messages.length).toBe(1);
    expect(
      (
        await request("POST", "/v1/admin/policy", boss, {
          procedures: [],
          recordSessions: true,
          permissions: { protectedPaths: [{ pattern: "custom.secret", mode: "hidden" }] },
        })
      ).statusCode,
    ).toBe(201);
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const rows = (await app.get(Database).within(app.get(Database).defaultOrg, async (db) => {
        const result = await db.execute(
          sql`select decision, detail from audit_events where tool = 'runner' and decision = 'taken-over' and target = ${`acme/widgets ${id}`}`,
        );
        return rowsOf(result) as { detail: string }[];
      })) as { detail: string }[];
      if (rows.length > 0) {
        expect(rows[0]?.detail).toContain("takeover package built");
        return;
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error("takeover audit missing");
  });

  it("only one cancel wins while a session is being minted; no CLI starts", async () => {
    const boss = await signIn("boss");
    const auth = app.get(AuthService);
    const mint = auth.mintTaskSession.bind(auth);
    const revoked = vi.spyOn(auth, "signOut");
    let issued = "";
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const paused = vi.spyOn(auth, "mintTaskSession").mockImplementationOnce(async (...args) => {
      const session = await mint(...args);
      issued = session.token;
      await barrier;
      return session;
    });
    try {
      const path = "/v1/admin/runner/tasks";
      const created = await request("POST", path, boss, {
        repo: "acme/widgets",
        prompt: "cancel me",
      });
      expect(created.statusCode).toBe(201);
      const { id } = created.json() as { id: string };
      await vi.waitFor(() => expect(issued).not.toBe(""), { timeout: 10000 });
      expect(await auth.authenticate(issued)).toBeDefined();
      const cancel = () => request("POST", `${path}/${id}/cancel`, boss);
      const results = await Promise.all([cancel(), cancel()]);
      // Cancellation must revoke the task session even before the runner resumes.
      expect(await auth.authenticate(issued)).toBeUndefined();
      release();
      await vi.waitFor(() => expect(revoked).toHaveBeenCalled(), { timeout: 15000 });
      expect(results.map((r) => r.statusCode).sort()).toEqual([204, 409]);
      expect(childEnvs.some((env) => env.KAELVIK_RUNNER_SESSION_ID === id)).toBe(false);
      expect((await request("GET", `${path}/${id}`, boss)).json()).toMatchObject({
        status: "cancelled",
        reason: "",
      });
    } finally {
      release();
      paused.mockRestore();
      revoked.mockRestore();
    }
  });

  it("refuses unregistered repositories and bad input before anything runs", async () => {
    const boss = await signIn("boss");
    expect(
      (
        await request("POST", "/v1/admin/runner/tasks", boss, {
          repo: "acme/unknown",
          prompt: "hi",
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await request("POST", "/v1/admin/runner/tasks", boss, { repo: "acme/widgets", prompt: "" }))
        .statusCode,
    ).toBe(400);
    expect(
      (await request("POST", "/v1/admin/runner/tasks", boss, { repo: "bad", prompt: "hi" }))
        .statusCode,
    ).toBe(400);
  });

  it("a due schedule spawns an ordinary runner task", { timeout: 90000 }, async () => {
    const boss = await signIn("boss");
    const created = await request("POST", "/v1/admin/runner/tasks/schedules", boss, {
      repo: "acme/widgets",
      prompt: "nightly check",
      cron: "* * * * *",
    });
    if (created.statusCode !== 201)
      throw new Error(`schedule failed: ${created.statusCode} ${created.body}`);
    const schedule = created.json() as { id: string; nextRunAt: number | null };
    expect(schedule.nextRunAt).not.toBeNull();

    const database = await app.resolve(Db);
    const runner = app.get(RunnerService);
    const resumeAt = (schedule.nextRunAt ?? Date.now()) + 1000;
    const restarted = new SchedulerService(database, runner, app.get(AuditService), () => resumeAt);
    await restarted.tick(database.defaultOrg);
    const [resumed] = await restarted.list(database.defaultOrg);
    expect(resumed?.nextRunAt).toBeGreaterThan(resumeAt);

    // Force the schedule due and interrupt a live tick after staging.
    await database.within(database.defaultOrg, (db) =>
      db.execute(sql`update runner_schedules set next_run_at = now() - interval '1 minute'`),
    );
    const scheduler = await app.resolve(SchedulerService);
    const stage = runner.stage.bind(runner);
    const interrupted = vi.spyOn(runner, "stage").mockImplementationOnce(async (...args) => {
      await stage(...args);
      throw new Error("interrupted before the cursor advances");
    });
    await scheduler.tick(database.defaultOrg);
    interrupted.mockRestore();
    const occurrences = () =>
      database.within(
        database.defaultOrg,
        async (db) =>
          rowsOf(
            await db.execute(sql`select id, scheduled_for from runner_tasks
               where schedule_id = ${schedule.id}`),
          ) as { id: string; scheduled_for: Date }[],
      );
    expect(await occurrences()).toEqual([]);
    await Promise.all([scheduler.tick(database.defaultOrg), scheduler.tick(database.defaultOrg)]);
    const queued = await occurrences();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.scheduled_for).toBeTruthy();
    expect(
      readFileSync(join(work, "data-runner", String(queued[0]?.id), "prompt.txt"), "utf8"),
    ).toBe("nightly check");

    const tasks = await request("GET", "/v1/admin/runner/tasks", boss);
    const spawned = (tasks.json() as { id: string; repo: string; status: string }[]).find(
      (task) => task.id === queued[0]?.id,
    );
    expect(spawned).toBeDefined();

    // Validation: impossible cron never enters the table.
    expect(
      (
        await request("POST", "/v1/admin/runner/tasks/schedules", boss, {
          repo: "acme/widgets",
          prompt: "never",
          cron: "0 0 30 2 *",
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await request("POST", "/v1/admin/runner/tasks/schedules", boss, {
          repo: "acme/widgets",
          prompt: "bad",
          cron: "not cron",
        })
      ).statusCode,
    ).toBe(400);

    // Pause and remove work through the API.
    expect(
      (await request("POST", `/v1/admin/runner/tasks/schedules/${schedule.id}/pause`, boss))
        .statusCode,
    ).toBe(204);
    expect(
      (await request("POST", `/v1/admin/runner/tasks/schedules/${schedule.id}/resume`, boss))
        .statusCode,
    ).toBe(204);
    expect(
      (await request("POST", `/v1/admin/runner/tasks/schedules/${schedule.id}/remove`, boss))
        .statusCode,
    ).toBe(204);
  });

  it("is not open to members or strangers", async () => {
    const dev = await signIn("dev");
    expect(
      (await request("POST", "/v1/admin/runner/tasks", dev, { repo: "acme/widgets", prompt: "hi" }))
        .statusCode,
    ).toBe(403);
    expect((await request("GET", "/v1/admin/runner/tasks")).statusCode).toBe(401);
  });

  it("assigns tasks only to project members, without opening assignment to outsiders", async () => {
    const boss = await signIn("boss");
    const dev = await signIn("dev");
    const database = await app.resolve(Db);
    const projects = await app.resolve(ProjectsService);
    const ids = await database.within(database.defaultOrg, async (db) => {
      const projectRows = rowsOf(
        await db.execute(sql`select id from projects where key = 'acme/widgets'`),
      ) as { id: string }[];
      const userRows = rowsOf(
        await db.execute(sql`select id, login from users where login = 'dev'`),
      ) as { id: string; login: string }[];
      return {
        project: projectRows[0]?.id ?? "",
        dev: userRows[0]?.id ?? "",
      };
    });

    // A member of the organization who has no role in this repository cannot be assigned.
    expect(
      (
        await request("POST", "/v1/admin/runner/tasks", boss, {
          repo: "acme/widgets",
          prompt: "assignment validation",
          assignee: "dev",
        })
      ).statusCode,
    ).toBe(400);
    await projects.setMember(database.defaultOrg, ids.project, ids.dev, "developer");

    // Creation accepts the login, reassignment accepts the id, and the API answers with the login snapshot.
    const created = await request("POST", "/v1/admin/runner/tasks", boss, {
      repo: "acme/widgets",
      prompt: "assigned work",
      assignee: "dev",
    });
    expect(created.statusCode).toBe(201);
    const createdTask = created.json() as { id: string; assignee?: string };
    expect(createdTask.assignee).toBe("dev");

    const cleared = await request("POST", `/v1/admin/runner/tasks/${createdTask.id}/assign`, boss, {
      assignee: null,
    });
    expect(cleared.statusCode).toBe(200);
    expect((cleared.json() as { assignee?: string }).assignee).toBeUndefined();
    const reassigned = await request(
      "POST",
      `/v1/admin/runner/tasks/${createdTask.id}/assign`,
      boss,
      { assignee: ids.dev },
    );
    expect(reassigned.statusCode).toBe(200);
    expect((reassigned.json() as { assignee?: string }).assignee).toBe("dev");
    let assignmentAudits: { detail: string }[] = [];
    for (let attempt = 0; attempt < 30; attempt += 1) {
      assignmentAudits = (await database.within(database.defaultOrg, async (db) => {
        const result = await db.execute(
          sql`select detail from audit_events
              where tool = 'runner' and decision = 'assigned' and target = ${`acme/widgets ${createdTask.id}`}`,
        );
        return rowsOf(result);
      })) as { detail: string }[];
      if (assignmentAudits.length > 0) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    expect(assignmentAudits.some((row) => row.detail.includes("dev"))).toBe(true);

    // The creator need not be an administrator: the member-facing endpoint lets
    // the creator assign their own task, while another member cannot.
    const service = await app.resolve(RunnerService);
    const own = await service.create(
      database.defaultOrg,
      { id: ids.dev, login: "dev", name: "dev", role: "member", capabilities: ["agent.use"] },
      "acme/widgets",
      "creator assignment",
    );
    expect(
      (await request("POST", `/v1/runner/tasks/${own.id}/assign`, dev, { assignee: "boss" }))
        .statusCode,
    ).toBe(200);
    await signIn("peer");
    const peerRows = await database.within(database.defaultOrg, async (db) => {
      const result = await db.execute(sql`select id from users where login = 'peer'`);
      return rowsOf(result) as { id: string }[];
    });
    await projects.setMember(database.defaultOrg, ids.project, peerRows[0]?.id ?? "", "developer");
    const peer = await signIn("peer");
    expect(
      (await request("POST", `/v1/runner/tasks/${own.id}/assign`, peer, { assignee: "peer" }))
        .statusCode,
    ).toBe(403);
    await service.cancel(database.defaultOrg, own.id, "test");
    await service.cancel(database.defaultOrg, createdTask.id, "test");
    // Takeover follows the current assignment, not creator power: this task is
    // assigned to boss, so its creator is refused before the workspace is touched.
    expect((await request("POST", `/v1/runner/tasks/${own.id}/takeover`, dev)).statusCode).toBe(
      403,
    );
    // Boss passes the responsibility check; the missing frozen workspace then
    // fails closed rather than inventing a baseline.
    expect(
      (await request("POST", `/v1/runner/tasks/${own.id}/takeover`, boss)).statusCode,
    ).not.toBe(403);
    // Administration does not bypass the responsibility boundary either: once
    // the task is assigned back to its creator, boss must assign themselves
    // first (leaving the audit trail) rather than taking it over directly.
    expect(
      (await request("POST", `/v1/runner/tasks/${own.id}/assign`, dev, { assignee: "dev" }))
        .statusCode,
    ).toBe(200);
    expect((await request("POST", `/v1/runner/tasks/${own.id}/takeover`, boss)).statusCode).toBe(
      403,
    );
    await projects.setMember(database.defaultOrg, ids.project, ids.dev, undefined);
  });

  it("submit intent is structured input: validated, stored, and gated by project role", {
    timeout: 120000,
  }, async () => {
    const boss = await signIn("boss");
    // the administrator may attach submit intent, and it rides on the task metadata
    const created = await request("POST", "/v1/admin/runner/tasks", boss, {
      repo: "acme/widgets",
      prompt: "fix the flaky test",
      submit: { base: "main", title: "Fix the flaky test" },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json() as {
      id: string;
      submit?: { baseRequested: string; title: string };
    };
    expect(body.submit).toEqual({ baseRequested: "main", title: "Fix the flaky test" });
    // nothing submits yet, so the submission endpoint answers 404 rather than inventing one
    expect(
      (await request("GET", `/v1/admin/runner/tasks/${body.id}/submission`, boss)).statusCode,
    ).toBe(404);

    // a bad branch name or an overlong title is refused at creation
    for (const base of ["main branch", "..", "x..y", "/main", "main/", ".lock", "a".repeat(300)]) {
      expect(
        (
          await request("POST", "/v1/admin/runner/tasks", boss, {
            repo: "acme/widgets",
            prompt: "hi",
            submit: { base, title: "" },
          })
        ).statusCode,
      ).toBe(400);
    }
    expect(
      (
        await request("POST", "/v1/admin/runner/tasks", boss, {
          repo: "acme/widgets",
          prompt: "hi",
          submit: { base: "", title: "t".repeat(201) },
        })
      ).statusCode,
    ).toBe(400);

    // the HTTP surface is admin-only, but IM-triggered tasks reach the service in a
    // member's name: a member with no project role may run nothing there, a reader may
    // run ordinary tasks, and only maintainers and developers may attach the power to submit
    const service = await app.resolve(RunnerService);
    const database = await app.resolve(Db);
    // A fresh member the other tests know nothing about, so the role ladder is
    // walked here from zero regardless of what ran before.
    await signIn("rookie");
    const rookieId = await database.within(database.defaultOrg, async (db) => {
      const result = await db.execute(sql`select id from users where login = 'rookie'`);
      const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) ?? [];
      return (rows[0] as { id: string }).id;
    });
    const rookieUser = {
      id: rookieId,
      login: "rookie",
      name: "rookie",
      role: "member" as const,
      capabilities: ["agent.use"],
    };
    // A member with no role in the project may not run anything there at all:
    // the organization's policy cannot govern an unattended run for a stranger.
    await expect(
      service.create(database.defaultOrg, rookieUser, "acme/widgets", "ordinary"),
    ).rejects.toThrow(/no role in this project/);

    const projectsService = await app.resolve(ProjectsService);
    const projectId = await database.within(database.defaultOrg, async (db) => {
      const result = await db.execute(sql`select id from projects where key = 'acme/widgets'`);
      const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) ?? [];
      return (rows[0] as { id: string }).id;
    });
    await projectsService.setMember(database.defaultOrg, projectId, rookieId, "reader");
    const ordinary = await service.create(
      database.defaultOrg,
      rookieUser,
      "acme/widgets",
      "ordinary",
    );
    expect(ordinary.repo).toBe("acme/widgets");
    await expect(
      service.create(database.defaultOrg, rookieUser, "acme/widgets", "wants power", undefined, {
        base: "",
        title: "",
      }),
    ).rejects.toThrow(/maintainer or developer/);
    await projectsService.setMember(database.defaultOrg, projectId, rookieId, "developer");
    const powered = await service.create(
      database.defaultOrg,
      rookieUser,
      "acme/widgets",
      "has power",
      undefined,
      { base: "", title: "" },
    );
    expect(powered.repo).toBe("acme/widgets");

    // A chat command names only who is asking; the runner reads what they may do,
    // fresh. A project role is not enough: the console's endpoint needs
    // runner.manage, so the chat path needs it too — and a grant opens it at once.
    await expect(
      service.createFromChat(database.defaultOrg, rookieId, "acme/widgets", "from chat"),
    ).rejects.toThrow(/runner\.manage/);
    const roles = await app.resolve(RolesService);
    const operator = await roles.createRole(
      database.defaultOrg,
      { name: "chat-runner", capabilities: ["runner.manage"] },
      "boss",
    );
    const granted = await roles.grant(
      database.defaultOrg,
      { user: "rookie", roleId: operator.id },
      "boss",
    );
    const fromChat = await service.createFromChat(
      database.defaultOrg,
      rookieId,
      "acme/widgets",
      "from chat",
    );
    expect(fromChat.repo).toBe("acme/widgets");
    await roles.revoke(database.defaultOrg, granted.id);
    await expect(
      service.createFromChat(database.defaultOrg, rookieId, "acme/widgets", "from chat again"),
    ).rejects.toThrow(/runner\.manage/);
    await expect(
      service.createFromChat(
        database.defaultOrg,
        "00000000-0000-4000-8000-000000000000",
        "acme/widgets",
        "x",
      ),
    ).rejects.toThrow(/not an active member/);

    // end to end: the clone is pinned before the agent runs — base branch and commit
    // land in the row, the task branch exists in the workspace, the prompt carries instructions
    const pinned = await request("POST", "/v1/admin/runner/tasks", boss, {
      repo: "acme/widgets",
      prompt: "do the work",
      submit: { base: "", title: "" },
    });
    expect(pinned.statusCode).toBe(201);
    const pinnedId = (pinned.json() as { id: string }).id;
    for (let waited = 0; waited < 600; waited += 1) {
      const got = await request("GET", `/v1/admin/runner/tasks/${pinnedId}`, boss);
      const t = got.json() as { status: string };
      if (!["pending", "cloning", "running"].includes(t.status)) break;
      await new Promise((done) => setTimeout(done, 250));
    }
    const database2 = await app.resolve(Db);
    const rows = await database2.within(database2.defaultOrg, async (db) => {
      const result = await db.execute(
        sql`select submit_base, submit_base_commit, status, error from runner_tasks where id = ${pinnedId}`,
      );
      return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) as {
        submit_base: string;
        submit_base_commit: string;
        status: string;
        error: string;
      }[];
    });
    const row = rows[0];
    if (row === undefined) throw new Error("task row missing");
    expect(`${row.status}: ${row.error}`).toBe("done: ");
    const fixtureHead = execFileSync("git", ["-C", fixture, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    expect(row.submit_base).toBe("main");
    expect(row.submit_base_commit).toBe(fixtureHead);
    // the workspace the agent saw was already on the task branch
    const workspaceBranch = execFileSync(
      "git",
      ["-C", join(work, "data-runner", pinnedId, "workspace"), "rev-parse", "--abbrev-ref", "HEAD"],
      { encoding: "utf8" },
    ).trim();
    expect(workspaceBranch).toBe(`kaelvik/${pinnedId}`);
    const promptText = readFileSync(join(work, "data-runner", pinnedId, "prompt.txt"), "utf8");
    expect(promptText).toContain("Do not push");
    expect(promptText).toContain(`kaelvik/${pinnedId}`);

    // ADR 0018: the deferred task's child is told to harden its core; an
    // ordinary task's child is not. The env is the only channel, since the
    // scrubbed child inherits nothing else.
    const envFor = (taskId: string) =>
      childEnvs.find((env) => (env.KAELVIK_HOME ?? "").includes(taskId));
    expect(envFor(pinnedId)?.KAELVIK_DEFER_SUBMISSION).toBe("1");
    expect(envFor(ordinary.id)?.KAELVIK_DEFER_SUBMISSION).toBeUndefined();
    // ADR 0065: every task may split into writable subagents, three at once unless configured.
    expect(envFor(pinnedId)?.KAELVIK_SUBAGENTS_MAX).toBe("3");
    expect(envFor(ordinary.id)?.KAELVIK_SUBAGENTS_MAX).toBe("3");
    // The control plane's own state is denied to the task's commands: the whole data
    // directory, which the signing key and the embedded database live in, is named.
    const denied = (envFor(pinnedId)?.KAELVIK_DENY_READ ?? "").split("\n");
    expect(denied.some((path) => path.endsWith("data"))).toBe(true);
    // And the child carries none of the control plane's environment: no admin token,
    // no database location, however the server was started.
    expect(envFor(pinnedId)?.KAELVIK_SERVER_ADMIN_TOKEN).toBeUndefined();
    expect(envFor(pinnedId)?.KAELVIK_DATABASE_URL).toBeUndefined();

    // schedules accept the same shape and reject the same bad input
    expect(
      (
        await request("POST", "/v1/admin/runner/tasks/schedules", boss, {
          repo: "acme/widgets",
          prompt: "nightly",
          cron: "0 3 * * *",
          submit: { base: "release/1", title: "Nightly fix" },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await request("POST", "/v1/admin/runner/tasks/schedules", boss, {
          repo: "acme/widgets",
          prompt: "nightly",
          cron: "0 3 * * *",
          submit: { base: "bad branch", title: "" },
        })
      ).statusCode,
    ).toBe(400);
  });
  it("the submission worker verifies a finished task and opens a bound approval", async () => {
    const boss = await signIn("boss");
    await signIn("boss2");
    await signIn("boss2");
    const created = await request("POST", "/v1/admin/runner/tasks", boss, {
      repo: "acme/widgets",
      prompt: "do the work",
      submit: { base: "", title: "Worker integration" },
      assignee: "boss2",
    });
    expect(created.statusCode).toBe(201);
    const taskId = (created.json() as { id: string }).id;
    // the creator is reachable on feishu: the result notice is expected there
    const databaseEarly = await app.resolve(Db);
    await databaseEarly.within(databaseEarly.defaultOrg, async (db) => {
      await db.execute(sql`update users set feishu_open_id = 'ou_boss' where login = 'boss'`);
    });
    for (let waited = 0; waited < 600; waited += 1) {
      const got = await request("GET", `/v1/admin/runner/tasks/${taskId}`, boss);
      const t = got.json() as { status: string };
      if (!["pending", "cloning", "running"].includes(t.status)) break;
      await new Promise((done) => setTimeout(done, 250));
    }
    // the agent's work, as it would have been committed locally before exit
    const workspace = join(work, "data-runner", taskId, "workspace");
    writeFileSync(join(workspace, "change.txt"), "the agent did this\n");
    execFileSync("git", ["-C", workspace, "add", "change.txt"], { encoding: "utf8" });
    execFileSync(
      "git",
      [
        "-C",
        workspace,
        "-c",
        "user.name=kaelvik-runner",
        "-c",
        "user.email=runner@kaelvik.local",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-a",
        "-m",
        "agent work",
      ],
      { encoding: "utf8" },
    );

    // verification fails closed without a published policy, so publish a minimal one
    const published = await request("POST", "/v1/admin/policy", boss, { procedures: [] });
    expect(published.statusCode).toBe(201);
    const database3 = await app.resolve(Db);
    const submissions = await app.resolve(SubmissionService);
    await submissions.tick(database3.defaultOrg);
    let row: Record<string, unknown> | undefined;
    for (let waited = 0; waited < 240; waited += 1) {
      const rows = await database3.within(database3.defaultOrg, async (db) => {
        const result = await db.execute(
          sql`select * from runner_submissions where task_id = ${taskId}`,
        );
        return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) as Record<
          string,
          unknown
        >[];
      });
      row = rows[0];
      if (row !== undefined && !["checking"].includes(String(row.status))) break;
      await new Promise((done) => setTimeout(done, 500));
    }
    expect(
      row === undefined ? "no row" : `${String(row.status)}: ${String(row.error ?? "")}`,
    ).toMatch(/^awaiting_approval/);
    if (row === undefined) throw new Error("no submission row");
    // the approval exists, is pending, is bound to the repository and the task, and
    // names the verified commit and the checks that passed — never the diff itself
    const approvalId = String(row.approval_id);
    expect(approvalId).toMatch(/^[0-9a-f-]{36}$/);
    const approvalsRows = await database3.within(database3.defaultOrg, async (db) => {
      const result = await db.execute(
        sql`select kind, target, status, summary, assignee_id from approvals where id = ${approvalId}`,
      );
      return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) as {
        kind: string;
        target: string;
        status: string;
        summary: string;
        assignee_id: string | null;
      }[];
    });
    const approval = approvalsRows[0];
    if (approval === undefined) throw new Error("approval missing");
    expect(approval.kind).toBe("runner-submit");
    expect(approval.target).toBe(`acme/widgets ${taskId}`);
    expect(approval.status).toBe("pending");
    expect(approval.summary).toContain(String(row.commit));
    expect(approval.summary).not.toContain("the agent did this");
    const boss2Rows = await database3.within(database3.defaultOrg, async (db) => {
      const result = await db.execute(sql`select id from users where login = 'boss2'`);
      return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) as {
        id: string;
      }[];
    });
    expect(approval.assignee_id).toBe(boss2Rows[0]?.id);
    // the commit pinned in the row is the workspace head stamped with the
    // task's provenance (FR-CR-05): same tree, trailers naming the task
    const stamped = execFileSync("git", ["-C", workspace, "log", "-1", "--format=%T%n%B"], {
      encoding: "utf8",
    }).trim();
    expect(String(row.commit)).toBe(
      execFileSync("git", ["-C", workspace, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    );
    expect(stamped).toContain(`Kaelvik-Session: ${taskId}`);
    expect(stamped).toContain("AI-Generated: kaelvik");
    // the HTTP endpoint now answers the submission instead of 404
    const view = await request("GET", `/v1/admin/runner/tasks/${taskId}/submission`, boss);
    expect(view.statusCode).toBe(200);
    expect((view.json() as { status: string }).status).toBe("awaiting_approval");
  }, 120000);
  it("consuming the approval hands the push to the worker: credential, push, pull request", {
    timeout: 180000,
  }, async () => {
    const boss = await signIn("boss");
    const created = await request("POST", "/v1/admin/runner/tasks", boss, {
      repo: "acme/widgets",
      prompt: "do the work",
      submit: { base: "", title: "Push orchestration" },
    });
    expect(created.statusCode).toBe(201);
    const taskId = (created.json() as { id: string }).id;
    // the creator is reachable on feishu: the result notice is expected there
    const databaseEarly = await app.resolve(Db);
    await databaseEarly.within(databaseEarly.defaultOrg, async (db) => {
      await db.execute(sql`update users set feishu_open_id = 'ou_boss' where login = 'boss'`);
    });
    let ended = { status: "", error: "" };
    for (let waited = 0; waited < 600; waited += 1) {
      const got = await request("GET", `/v1/admin/runner/tasks/${taskId}`, boss);
      ended = got.json() as { status: string; error: string };
      if (!["pending", "cloning", "running"].includes(ended.status)) break;
      await new Promise((done) => setTimeout(done, 250));
    }
    if (ended.status !== "done") {
      throw new Error(`push orchestration task ended as ${ended.status}: ${ended.error}`);
    }
    const workspace = join(work, "data-runner", taskId, "workspace");
    // What the CLI reported about its automatic verification goes into the pull request, outcome only.
    const resultFile = join(work, "data-runner", taskId, "result.json");
    writeFileSync(
      resultFile,
      JSON.stringify({
        ...(JSON.parse(readFileSync(resultFile, "utf8")) as object),
        verification: {
          status: "passed",
          round: 2,
          maxRounds: 3,
          final: true,
          commands: [
            {
              command: "npm run test",
              kind: "test",
              status: "passed",
              ms: 1200,
              output: "SECRET-OUTPUT",
            },
          ],
        },
        subagents: [
          {
            id: "sa-0a1b2c3d",
            title: "api: add `endpoint`\n<b>x</b>",
            state: "merged",
            files: ["src/api.ts", "src/api.test.ts"],
            verification: { status: "passed", round: 1, maxRounds: 3 },
          },
          { id: "sa-11112222", title: "ui", state: "conflict", files: ["ui.tsx"] },
          { id: "not-an-id", title: "dropped", state: "merged", files: [] },
        ],
      }),
    );
    writeFileSync(join(workspace, "change.txt"), "push me\n");
    execFileSync("git", ["-C", workspace, "add", "change.txt"], { encoding: "utf8" });
    execFileSync(
      "git",
      [
        "-C",
        workspace,
        "-c",
        "user.name=kaelvik-runner",
        "-c",
        "user.email=runner@kaelvik.local",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "agent work",
      ],
      { encoding: "utf8" },
    );
    const published = await request("POST", "/v1/admin/policy", boss, { procedures: [] });
    expect(published.statusCode).toBe(201);
    const database4 = await app.resolve(Db);
    const readRow = async () => {
      const rows = await database4.within(database4.defaultOrg, async (db) => {
        const result = await db.execute(
          sql`select * from runner_submissions where task_id = ${taskId}`,
        );
        return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) as Record<
          string,
          unknown
        >[];
      });
      return rows[0];
    };
    const submissions2 = await app.resolve(SubmissionService);
    await submissions2.tick(database4.defaultOrg);
    let row: Record<string, unknown> | undefined;
    for (let waited = 0; waited < 240; waited += 1) {
      row = await readRow();
      if (row !== undefined && String(row.status) !== "checking") break;
      await new Promise((done) => setTimeout(done, 500));
    }
    expect(row === undefined ? "no row" : `${String(row.status)}: ${String(row.error ?? "")}`).toBe(
      "awaiting_approval: ",
    );
    if (row === undefined) throw new Error("no row");
    const approvalId = String(row.approval_id);
    // nothing has been handed out yet: no token, no pull request, however often ticked
    expect(hostCalls.tokens.length).toBe(0);

    // a second administrator approves; the worker consumes and pushes
    await signIn("boss2");
    const approverRows = await database4.within(database4.defaultOrg, async (db) => {
      const result = await db.execute(sql`select id from users where login = 'boss2'`);
      return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) as {
        id: string;
      }[];
    });
    const approvals2 = await app.resolve(ApprovalsService);
    const decided = await approvals2.decide(
      database4.defaultOrg,
      approvalId,
      { id: approverRows[0]?.id ?? "" },
      "approved",
    );
    expect(decided.status).toBe("approved");

    await Promise.all([
      submissions2.tick(database4.defaultOrg),
      submissions2.tick(database4.defaultOrg),
    ]);
    for (let waited = 0; waited < 120; waited += 1) {
      row = await readRow();
      if (row !== undefined && ["opened", "failed"].includes(String(row.status))) break;
      await new Promise((done) => setTimeout(done, 500));
    }
    expect(row === undefined ? "no row" : `${String(row.status)}: ${String(row.error ?? "")}`).toBe(
      "opened: ",
    );
    if (row === undefined) throw new Error("no row");
    expect(String(row.url)).toBe(`https://git.example/acme/widgets/pull/7`);
    const pushSpec = JSON.parse(
      readFileSync(join(work, "data-runner", taskId, "submission-push.json"), "utf8"),
    );
    expect(pushSpec.expectedCommit).toBe(row.commit);
    // the write credential was minted exactly once, for this repository, after consumption
    expect(hostCalls.tokens).toEqual(["acme/widgets"]);
    expect(hostCalls.pulls.length).toBe(1);
    expect(String(hostCalls.pulls[0]?.branch)).toBe(`kaelvik/${taskId}`);
    expect(String(hostCalls.pulls[0]?.base)).toBe("main");
    expect(String(hostCalls.pulls[0]?.body)).toContain("**自动验证：通过**（第 2 次检查）");
    expect(String(hostCalls.pulls[0]?.body)).toContain("`npm run test`");
    expect(String(hostCalls.pulls[0]?.body)).not.toContain("SECRET-OUTPUT");
    // The subagents it split into, each with its own outcome and check, and nothing of the agent's markup.
    const body = String(hostCalls.pulls[0]?.body);
    expect(body).toContain("**子 agent**（2 个");
    expect(body).toContain(
      "- `sa-0a1b2c3d` api: add endpoint b x /b：已合并 · 2 个文件 · 验证通过",
    );
    expect(body).toContain("- `sa-11112222` ui：有冲突，未合并 · 1 个文件");
    expect(body).not.toContain("dropped");
    expect(body).not.toContain("<b>");
    // the approval is consumed: re-ticking must never push again
    const tokensSoFar = hostCalls.tokens.length;
    await submissions2.tick(database4.defaultOrg);
    await submissions2.tick(database4.defaultOrg);
    expect(hostCalls.tokens.length).toBe(tokensSoFar);
    expect(hostCalls.pulls.length).toBe(1);
    const approvalRows = await database4.within(database4.defaultOrg, async (db) => {
      const result = await db.execute(sql`select status from approvals where id = ${approvalId}`);
      return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) as {
        status: string;
      }[];
    });
    expect(approvalRows[0]?.status).toBe("used");
    // the endpoint reports the opened submission with its url
    const view = await request("GET", `/v1/admin/runner/tasks/${taskId}/submission`, boss);
    expect((view.json() as { status: string; url: string }).status).toBe("opened");
    // and the task list carries the submission state for the console
    const listed = await request("GET", "/v1/admin/runner/tasks", boss);
    const row2 = (
      listed.json() as {
        id: string;
        submission?: { status: string; url: string | null };
      }[]
    ).find((task) => task.id === taskId);
    expect(row2?.submission?.status).toBe("opened");
    expect(row2?.submission?.url).toContain("/pull/7");
    // the creator hears the outcome where they are registered, with the pull request's url
    let notice: { receiveId: string; text: string } | undefined;
    for (let waited = 0; waited < 40 && notice === undefined; waited += 1) {
      notice = feishuNotices.find((n) => n.receiveId === "ou_boss" && n.text.includes("/pull/7"));
      if (notice === undefined) await new Promise((done) => setTimeout(done, 250));
    }
    expect(notice?.receiveId).toBe("ou_boss");
    expect(notice?.text).toContain("评审");
  });

  it("a denied approval is terminal: no credential, no push, however often ticked", {
    timeout: 180000,
  }, async () => {
    const boss = await signIn("boss");
    const created = await request("POST", "/v1/admin/runner/tasks", boss, {
      repo: "acme/widgets",
      prompt: "do the work",
      submit: { base: "", title: "Denied orchestration" },
    });
    expect(created.statusCode).toBe(201);
    const taskId = (created.json() as { id: string }).id;
    for (let waited = 0; waited < 600; waited += 1) {
      const got = await request("GET", `/v1/admin/runner/tasks/${taskId}`, boss);
      const t = got.json() as { status: string };
      if (!["pending", "cloning", "running"].includes(t.status)) break;
      await new Promise((done) => setTimeout(done, 250));
    }
    const workspace = join(work, "data-runner", taskId, "workspace");
    writeFileSync(join(workspace, "change.txt"), "never shipped\n");
    execFileSync("git", ["-C", workspace, "add", "change.txt"], { encoding: "utf8" });
    execFileSync(
      "git",
      [
        "-C",
        workspace,
        "-c",
        "user.name=kaelvik-runner",
        "-c",
        "user.email=runner@kaelvik.local",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "agent work",
      ],
      { encoding: "utf8" },
    );
    const published = await request("POST", "/v1/admin/policy", boss, { procedures: [] });
    expect(published.statusCode).toBe(201);
    const database5 = await app.resolve(Db);
    const readRow = async () => {
      const rows = await database5.within(database5.defaultOrg, async (db) => {
        const result = await db.execute(
          sql`select * from runner_submissions where task_id = ${taskId}`,
        );
        return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) as Record<
          string,
          unknown
        >[];
      });
      return rows[0];
    };
    const submissions3 = await app.resolve(SubmissionService);
    await submissions3.tick(database5.defaultOrg);
    let row: Record<string, unknown> | undefined;
    for (let waited = 0; waited < 240; waited += 1) {
      row = await readRow();
      if (row !== undefined && String(row.status) !== "checking") break;
      await new Promise((done) => setTimeout(done, 500));
    }
    expect(row === undefined ? "no row" : `${String(row.status)}: ${String(row.error ?? "")}`).toBe(
      "awaiting_approval: ",
    );
    if (row === undefined) throw new Error("no row");
    const approvalId = String(row.approval_id);
    const tokensBefore = hostCalls.tokens.length;
    const pullsBefore = hostCalls.pulls.length;

    // a second administrator denies the request
    await signIn("boss2");
    const approverRows = await database5.within(database5.defaultOrg, async (db) => {
      const result = await db.execute(sql`select id from users where login = 'boss2'`);
      return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) as {
        id: string;
      }[];
    });
    const approvals3 = await app.resolve(ApprovalsService);
    const decided = await approvals3.decide(
      database5.defaultOrg,
      approvalId,
      { id: approverRows[0]?.id ?? "" },
      "denied",
    );
    expect(decided.status).toBe("denied");

    await submissions3.tick(database5.defaultOrg);
    for (let waited = 0; waited < 120; waited += 1) {
      row = await readRow();
      if (row !== undefined && String(row.status) !== "awaiting_approval") break;
      await new Promise((done) => setTimeout(done, 500));
    }
    expect(String(row?.status)).toBe("denied");
    // denial is terminal: no credential was minted, no pull request exists,
    // and further ticks change nothing
    await submissions3.tick(database5.defaultOrg);
    await submissions3.tick(database5.defaultOrg);
    expect(hostCalls.tokens.length).toBe(tokensBefore);
    expect(hostCalls.pulls.length).toBe(pullsBefore);
    expect(String((await readRow())?.status)).toBe("denied");
  });

  it("a creator demoted before verification fails closed: no approval, no push", {
    timeout: 180000,
  }, async () => {
    await signIn("dev");
    const database6 = await app.resolve(Db);
    const ids = await database6.within(database6.defaultOrg, async (db) => {
      const users = await db.execute(sql`select id from users where login = 'dev'`);
      const userRows = (Array.isArray(users) ? users : (users as { rows?: unknown[] }).rows) as {
        id: string;
      }[];
      const projs = await db.execute(sql`select id from projects where key = 'acme/widgets'`);
      const projRows = (Array.isArray(projs) ? projs : (projs as { rows?: unknown[] }).rows) as {
        id: string;
      }[];
      return { user: userRows[0]?.id ?? "", project: projRows[0]?.id ?? "" };
    });
    const projects6 = await app.resolve(ProjectsService);
    // the creator is a developer of the project when the task is created…
    await projects6.setMember(database6.defaultOrg, ids.project, ids.user, "developer");
    const service2 = await app.resolve(RunnerService);
    const devUser = {
      id: ids.user,
      login: "dev",
      name: "dev",
      role: "member" as const,
      capabilities: ["agent.use"],
    };
    const task = await service2.create(
      database6.defaultOrg,
      devUser,
      "acme/widgets",
      "work",
      undefined,
      {
        base: "",
        title: "Demotion case",
      },
    );
    const boss = await signIn("boss");
    for (let waited = 0; waited < 600; waited += 1) {
      const got = await request("GET", `/v1/admin/runner/tasks/${task.id}`, boss);
      const t = got.json() as { status: string };
      if (!["pending", "cloning", "running"].includes(t.status)) break;
      await new Promise((done) => setTimeout(done, 250));
    }
    const workspace = join(work, "data-runner", task.id, "workspace");
    writeFileSync(join(workspace, "change.txt"), "demoted before review\n");
    execFileSync("git", ["-C", workspace, "add", "change.txt"], { encoding: "utf8" });
    execFileSync(
      "git",
      [
        "-C",
        workspace,
        "-c",
        "user.name=kaelvik-runner",
        "-c",
        "user.email=runner@kaelvik.local",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "agent work",
      ],
      { encoding: "utf8" },
    );
    // …but loses the role before the worker ever verifies the workspace
    await projects6.setMember(database6.defaultOrg, ids.project, ids.user, undefined);
    const tokensBefore = hostCalls.tokens.length;
    const submissions4 = await app.resolve(SubmissionService);
    await submissions4.tick(database6.defaultOrg);
    let row: Record<string, unknown> | undefined;
    for (let waited = 0; waited < 240; waited += 1) {
      const rows = await database6.within(database6.defaultOrg, async (db) => {
        const result = await db.execute(
          sql`select * from runner_submissions where task_id = ${task.id}`,
        );
        return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) as Record<
          string,
          unknown
        >[];
      });
      row = rows[0];
      if (row !== undefined && String(row.status) !== "checking") break;
      await new Promise((done) => setTimeout(done, 500));
    }
    // verification fails closed: a terminal failure naming the role, no approval opened
    expect(String(row?.status)).toBe("failed");
    expect(String(row?.error)).toContain("maintainer or developer");
    expect(row?.approval_id === null || row?.approval_id === undefined).toBe(true);
    expect(hostCalls.tokens.length).toBe(tokensBefore);
    expect(hostCalls.pulls.every((pull) => pull.branch !== `kaelvik/${task.id}`)).toBe(true);
  });
});
