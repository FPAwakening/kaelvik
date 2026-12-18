import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { ApprovalsService } from "./approvals.service.js";
import { AuthService } from "./auth.service.js";
import { ALL_CAPABILITIES } from "./capabilities.js";
import type { Config } from "./config.js";
import { Database } from "./database.js";
import type { DevicePoll, DeviceStart, IdentityProvider } from "./identity.js";
import { ProjectsService } from "./projects.service.js";
import { RunnerService } from "./runner.service.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;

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
  notify: { webhookUrl: "https://chat.example/hook", kind: "generic" },
  oidc: undefined,
  authProvider: undefined,
  admins: ["boss", "boss2"],
  members: ["dev", "peer"],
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

interface Seen {
  method: string;
  url: string;
  authorization: string;
  body: Record<string, unknown> | undefined;
}

interface Injected {
  statusCode: number;
  body: string;
  json(): unknown;
}

describe("submitting through the code host", () => {
  let app: INestApplication;
  const provider = new Instant();
  const seen: Seen[] = [];
  /** How the code host answers, by method and path; anything else is 404. */
  let answers: Record<string, { status: number; body: unknown }> = {};
  const host = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input).replace("https://api.git.example", "");
    const method = init?.method ?? "GET";
    seen.push({
      method,
      url,
      authorization: new Headers(init?.headers).get("authorization") ?? "",
      body:
        init?.body === undefined
          ? undefined
          : (JSON.parse(String(init.body)) as Record<string, unknown>),
    });
    const answer = answers[`${method} ${url}`] ?? { status: 404, body: { message: "Not Found" } };
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;

  const request = (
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
  const installed = {
    "GET /repos/acme/app/installation": { status: 200, body: { id: 77 } },
    "POST /app/installations/77/access_tokens": {
      status: 201,
      body: { token: "ghs_short_lived", expires_at: "2030-01-01T00:00:00Z" },
    },
  };

  beforeAll(async () => {
    app = await createApp(config, { quiet: true, provider, fetch: host });
    await app.getHttpAdapter().getInstance().ready();
  }, 30000);
  afterAll(() => app.close());

  it("says whether submissions are possible, to people who are signed in", async () => {
    expect((await request("GET", "/v1/git/info")).statusCode).toBe(401);
    expect((await request("GET", "/v1/git/info", await signIn("dev"))).json()).toEqual({
      enabled: true,
      host: "git.example",
    });
  });

  it("issues a credential for one repository, proving itself with the app's key, and records who got it", async () => {
    answers = installed;
    const token = await signIn("dev");
    const issued = await request("POST", "/v1/git/credentials", token, { repo: "acme/app" });
    expect(issued.json()).toEqual({
      token: "ghs_short_lived",
      expiresAt: Date.parse("2030-01-01T00:00:00Z"),
    });

    const [lookup, mint] = seen.slice(-2);
    // The server identifies itself as the app with a signature only the app's key can make.
    const [header, payload, signature] = (lookup?.authorization.replace("Bearer ", "") ?? "").split(
      ".",
    );
    expect(JSON.parse(Buffer.from(payload ?? "", "base64url").toString())).toMatchObject({
      iss: "4242",
    });
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        createPublicKey(privateKey),
        Buffer.from(signature ?? "", "base64url"),
      ),
    ).toBe(true);
    // The credential is narrowed to the one repository and to what a submission needs.
    expect(mint?.body).toEqual({
      repositories: ["app"],
      permissions: { contents: "write" },
    });

    const audit = (
      await request("GET", "/v1/admin/audit/events?limit=5", await signIn("boss"))
    ).json() as {
      events: { tool: string; target: string; decision: string; actor: string; detail: string }[];
    };
    expect(audit.events[0]).toMatchObject({
      tool: "git",
      target: "acme/app",
      decision: "credential",
      actor: "dev",
    });
    expect(JSON.stringify(audit)).not.toContain("ghs_short_lived");
    expect(issued.body).not.toContain("BEGIN");
  });

  it("refuses a repository the app is not installed on, or that is not a repository name, with a reason", async () => {
    answers = {};
    const token = await signIn("dev");
    const missing = await request("POST", "/v1/git/credentials", token, { repo: "acme/other" });
    expect(missing.statusCode).toBe(403);
    expect((missing.json() as { message: string }).message).toContain(
      "not installed on acme/other",
    );

    const before = seen.length;
    for (const repo of ["../etc", "acme", "acme/app/extra", "acme/app?x=1"]) {
      expect((await request("POST", "/v1/git/credentials", token, { repo })).statusCode).toBe(400);
    }
    expect(seen.length).toBe(before);
    expect(
      (await request("POST", "/v1/git/credentials", undefined, { repo: "acme/app" })).statusCode,
    ).toBe(401);
  });

  it("opens the pull request into the default branch, saying who asked, and records it", async () => {
    answers = {
      ...installed,
      "GET /repos/acme/app": { status: 200, body: { default_branch: "trunk" } },
      "POST /repos/acme/app/pulls": {
        status: 201,
        body: {
          number: 9,
          html_url: "https://git.example/acme/app/pull/9",
          title: "Add x",
          state: "open",
          head: { sha: "a".repeat(40), ref: "feature/x" },
          base: { ref: "main", sha: "9".repeat(40) },
          user: { login: "kaelvik[bot]" },
        },
      },
    };
    const opened = await request("POST", "/v1/git/pull-requests", await signIn("dev"), {
      repo: "acme/app",
      branch: "feature/x",
      base: "",
      title: "Add x",
      body: "Why.",
    });
    expect(opened.json()).toEqual({ url: "https://git.example/acme/app/pull/9" });
    const create = seen.at(-1);
    expect(create?.authorization).toBe("Bearer ghs_short_lived");
    expect(create?.body).toMatchObject({ title: "Add x", head: "feature/x", base: "trunk" });
    expect(String(create?.body?.body)).toMatch(
      /^Why\.\n\n---\nSubmitted by @dev through Kaelvik\.$/,
    );

    const audit = (
      await request("GET", "/v1/admin/audit/events?limit=5", await signIn("boss"))
    ).json() as { events: { decision: string; target: string; detail: string }[] };
    expect(audit.events[0]).toMatchObject({
      decision: "pull_request",
      target: "acme/app feature/x",
      detail: "https://git.example/acme/app/pull/9",
    });
  });

  it("returns the pull request already open for the branch instead of failing", async () => {
    answers = {
      ...installed,
      "POST /repos/acme/app/pulls": { status: 422, body: { message: "Validation Failed" } },
      "GET /app": { status: 200, body: { slug: "kaelvik" } },
      "GET /repos/acme/app/pulls?state=open&head=acme%3Afeature%2Fx": {
        status: 200,
        body: [
          {
            number: 9,
            html_url: "https://git.example/acme/app/pull/9",
            title: "Add x",
            state: "open",
            head: { sha: "a".repeat(40), ref: "feature/x" },
            base: { ref: "main", sha: "9".repeat(40) },
            user: { login: "kaelvik[bot]" },
          },
        ],
      },
    };
    const payload = {
      repo: "acme/app",
      branch: "feature/x",
      base: "main",
      title: "Add x",
      body: "",
    };
    const again = await request("POST", "/v1/git/pull-requests", await signIn("dev"), payload);
    expect(again.json()).toEqual({ url: "https://git.example/acme/app/pull/9" });

    // Refused for another reason: the reason is passed on.
    answers = {
      ...installed,
      "POST /repos/acme/app/pulls": {
        status: 422,
        body: { message: "No commits between main and feature/x" },
      },
    };
    const empty = await request("POST", "/v1/git/pull-requests", await signIn("dev"), payload);
    expect(empty.statusCode).toBe(422);
    expect((empty.json() as { message: string }).message).toContain("No commits between");
  });

  it("gives no credential for a project to someone who may not change it", async () => {
    answers = installed;
    const admin = await signIn("boss");
    // Without a published policy there is nothing to carry roles to desktops, so no project can be registered.
    const early = await request("POST", "/v1/admin/projects", admin, { key: "acme/app" });
    expect(early.json()).toMatchObject({ code: "no_policy" });
    await request("POST", "/v1/admin/policy", admin, { procedures: [] });
    const created = await request("POST", "/v1/admin/projects", admin, { key: "acme/app" });
    const { id } = created.json() as { id: string };
    const token = await signIn("dev");
    const me = (await request("GET", "/v1/auth/me", token)).json() as { id: string };
    const ask = (repo = "acme/app") => request("POST", "/v1/git/credentials", token, { repo });

    const before = seen.length;
    // However the repository is spelled, it is the same project.
    expect((await ask("Acme/App.git")).json()).toMatchObject({ code: "not_a_developer" });
    await request("POST", `/v1/admin/projects/${id}/members`, admin, {
      userId: me.id,
      role: "reader",
    });
    expect((await ask()).statusCode).toBe(403);
    const pull = await request("POST", "/v1/git/pull-requests", token, {
      repo: "acme/app",
      branch: "b",
      title: "t",
    });
    expect(pull.statusCode).toBe(403);
    // The code host was never asked.
    expect(seen.length).toBe(before);

    await request("POST", `/v1/admin/projects/${id}/members`, admin, {
      userId: me.id,
      role: "developer",
    });
    expect((await ask()).statusCode).toBe(200);
    expect(
      (await request("POST", "/v1/git/credentials", admin, { repo: "acme/app" })).statusCode,
    ).toBe(200);
    await request("DELETE", `/v1/admin/projects/${id}`, admin);
  });

  it("asks an administrator for repositories nobody registered once any project exists", async () => {
    answers = {
      ...installed,
      "GET /repos/acme/elsewhere/installation": { status: 200, body: { id: 77 } },
    };
    const dev = await signIn("dev");
    // With nothing registered at all, submitting an unregistered repository answers directly.
    const open = await request("POST", "/v1/git/credentials", dev, { repo: "acme/elsewhere" });
    expect(open.statusCode).toBe(200);
    expect((open.json() as { token?: string }).token).toBeDefined();

    const admin = await signIn("boss");
    await request("POST", "/v1/admin/policy", admin, { procedures: [] });
    const created = await request("POST", "/v1/admin/projects", admin, { key: "acme/app" });
    expect(created.statusCode).toBe(201);

    // Now the same ask for an unregistered repository waits for an administrator.
    const before = seen.length;
    const asked = await request("POST", "/v1/git/credentials", dev, { repo: "acme/elsewhere" });
    expect(asked.statusCode).toBe(200);
    const { approval } = asked.json() as { approval: { id: string; status: string } | undefined };
    expect(approval?.status).toBe("pending");
    expect(seen.filter((call) => call.url !== "https://chat.example/hook").length).toBe(before);

    expect(
      (
        await request("POST", `/v1/admin/approvals/${approval?.id}/decide`, admin, {
          decision: "approved",
        })
      ).statusCode,
    ).toBe(204);
    const spent = await request("POST", "/v1/git/credentials", dev, { repo: "acme/elsewhere" });
    expect((spent.json() as { token?: string }).token).toBeDefined();

    // The registered project itself keeps its own role check, unchanged.
    expect(
      (await request("POST", "/v1/git/credentials", dev, { repo: "acme/app" })).json(),
    ).toMatchObject({ code: "not_a_developer" });
    await request("DELETE", `/v1/admin/projects/${(created.json() as { id: string }).id}`, admin);
  });

  it("makes a flagged project's submissions wait for another member's go-ahead", async () => {
    answers = installed;
    const admin = await signIn("boss");
    const created = await request("POST", "/v1/admin/projects", admin, {
      key: "acme/app",
      submitApproval: true,
    });
    const { id } = created.json() as { id: string };
    const dev = await signIn("dev");
    const me = (await request("GET", "/v1/auth/me", dev)).json() as { id: string };
    await request("POST", `/v1/admin/projects/${id}/members`, admin, {
      userId: me.id,
      role: "developer",
    });
    try {
      // Submitting asks instead of pushing; the code host is never reached.
      const before = seen.filter((call) => call.url !== "https://chat.example/hook").length;
      const asked = await request("POST", "/v1/git/credentials", dev, { repo: "acme/app" });
      expect(asked.statusCode).toBe(200);
      const { approval } = asked.json() as { approval: { id: string; status: string } };
      expect(approval.status).toBe("pending");
      expect(seen.filter((call) => call.url !== "https://chat.example/hook").length).toBe(before);
      const notice = seen.find(
        (call) =>
          call.url === "https://chat.example/hook" &&
          (call.body as { approval?: { target?: string } } | undefined)?.approval?.target ===
            "acme/app",
      );
      expect(notice?.body).toMatchObject({
        event: "approval.requested",
        approval: { target: "acme/app", requester: "dev", status: "pending" },
      });

      // Asking again reuses the open request; the requester can watch it.
      const again = await request("POST", "/v1/git/credentials", dev, { repo: "acme/app" });
      expect((again.json() as { approval: { id: string } }).approval.id).toBe(approval.id);
      expect((await request("GET", `/v1/approvals/${approval.id}`, dev)).json()).toMatchObject({
        status: "pending",
        requester: "dev",
        target: "acme/app",
      });
      // And the administrator sees it waiting.
      const waiting = (await request("GET", "/v1/admin/approvals", admin)).json() as {
        id: string;
        status: string;
        requester: string;
      }[];
      expect(waiting.find((entry) => entry.id === approval.id)).toMatchObject({
        status: "pending",
        requester: "dev",
      });

      // Nobody decides their own request.
      expect(
        (
          await request("POST", `/v1/admin/approvals/${approval.id}/decide`, dev, {
            decision: "approved",
          })
        ).statusCode,
      ).toBe(403);

      // Approved: the next ask spends the approval and issues the credential.
      expect(
        (
          await request("POST", `/v1/admin/approvals/${approval.id}/decide`, admin, {
            decision: "approved",
          })
        ).statusCode,
      ).toBe(204);
      expect(
        seen.filter((call) => call.url === "https://chat.example/hook").at(-1)?.body,
      ).toMatchObject({
        event: "approval.decided",
        approval: { status: "approved", decidedBy: "boss" },
      });
      const issued = await request("POST", "/v1/git/credentials", dev, { repo: "acme/app" });
      expect(issued.json()).toMatchObject({ token: "ghs_short_lived" });
      expect((await request("GET", `/v1/approvals/${approval.id}`, dev)).json()).toMatchObject({
        status: "used",
        decidedBy: "boss",
      });
      // A decided request cannot be decided again.
      expect(
        (
          await request("POST", `/v1/admin/approvals/${approval.id}/decide`, admin, {
            decision: "denied",
          })
        ).statusCode,
      ).toBe(409);

      // The next submission asks again — every push waits on its own decision.
      const onceMore = await request("POST", "/v1/git/credentials", dev, { repo: "acme/app" });
      const second = (onceMore.json() as { approval: { id: string; status: string } }).approval;
      expect(second.status).toBe("pending");
      expect(second.id).not.toBe(approval.id);
      expect(
        (
          await request("POST", `/v1/admin/approvals/${second.id}/decide`, admin, {
            decision: "denied",
          })
        ).statusCode,
      ).toBe(204);
      // A refused request stays refused; asking again opens a new one.
      const refused = await request("POST", "/v1/git/credentials", dev, { repo: "acme/app" });
      expect((refused.json() as { approval: { status: string } }).approval.status).toBe("pending");
    } finally {
      await request("DELETE", `/v1/admin/projects/${id}`, admin);
    }
  });

  it("assigned approvals route authority: maintainer decides, developer only recommends", async () => {
    const admin = await signIn("boss");
    const dev = await signIn("dev");
    const peer = await signIn("peer");
    const boss2 = await signIn("boss2");
    const who = async (token: string) =>
      (await request("GET", "/v1/auth/me", token)).json() as { id: string; login: string };
    const [bossUser, boss2User, devUser, peerUser] = await Promise.all([
      who(admin),
      who(boss2),
      who(dev),
      who(peer),
    ]);
    const database = app.get(Database);
    const projects = app.get(ProjectsService);
    const approvals = app.get(ApprovalsService);
    const projectId = await projects.create(database.defaultOrg, "acme/assign", "Assign");
    await projects.setMember(database.defaultOrg, projectId, devUser.id, "maintainer");
    await projects.setMember(database.defaultOrg, projectId, peerUser.id, "developer");
    try {
      const direct = await approvals.ask(
        database.defaultOrg,
        { id: boss2User.id, login: boss2User.login },
        "runner-submit",
        "acme/assign task-1",
        "assigned maintainer review",
        devUser.id,
      );
      expect(direct.assignee).toBe("dev");
      // The assignment also controls who may watch the request.
      expect((await request("GET", `/v1/approvals/${direct.id}`, peer)).statusCode).toBe(404);
      expect((await request("GET", `/v1/approvals/${direct.id}`, dev)).statusCode).toBe(200);
      const devList = (await request("GET", "/v1/approvals", dev)).json() as { id: string }[];
      const peerList = (await request("GET", "/v1/approvals", peer)).json() as { id: string }[];
      expect(devList.some((approval) => approval.id === direct.id)).toBe(true);
      expect(peerList.some((approval) => approval.id === direct.id)).toBe(false);
      // Another project member cannot decide an approval assigned to dev.
      expect(
        (
          await request("POST", `/v1/approvals/${direct.id}/decide`, peer, {
            decision: "approved",
          })
        ).statusCode,
      ).toBe(403);
      // The assigned maintainer uses the member-facing path and may decide directly.
      expect(
        (
          await request("POST", `/v1/approvals/${direct.id}/decide`, dev, {
            decision: "approved",
          })
        ).statusCode,
      ).toBe(204);
      expect((await approvals.get(database.defaultOrg, direct.id, boss2User.id)).status).toBe(
        "approved",
      );

      const recommend = await approvals.ask(
        database.defaultOrg,
        { id: boss2User.id, login: boss2User.login },
        "runner-submit",
        "acme/assign task-2",
        "assigned developer review",
        peerUser.id,
      );
      // A developer assignee cannot turn the recommendation into a decision.
      expect(
        (
          await request("POST", `/v1/approvals/${recommend.id}/decide`, peer, {
            decision: "approved",
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (await request("POST", `/v1/approvals/${recommend.id}/suggest`, peer)).statusCode,
      ).toBe(204);
      const watching = (await request("GET", `/v1/approvals/${recommend.id}`, peer)).json() as {
        status: string;
        suggestedBy?: string;
      };
      expect(watching.status).toBe("pending");
      expect(watching.suggestedBy).toBe("peer");
      // The recommendation leaves the decision to an administrator.
      expect(
        (
          await request("POST", `/v1/admin/approvals/${recommend.id}/decide`, admin, {
            decision: "approved",
          })
        ).statusCode,
      ).toBe(204);

      // Reassigning the runner task retargets an approval already waiting for it
      // and drops a recommendation made by the previous assignee.
      const taskRows = await database.within(database.defaultOrg, async (db) => {
        const result = await db.execute(
          sql`insert into runner_tasks (org_id, repo, creator_id, creator_login)
              values (${database.defaultOrg}, 'acme/assign', ${boss2User.id}, 'boss2') returning id`,
        );
        return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) as {
          id: string;
        }[];
      });
      const taskId = taskRows[0]?.id ?? "";
      const waiting = await approvals.ask(
        database.defaultOrg,
        { id: boss2User.id, login: boss2User.login },
        "runner-submit",
        `acme/assign ${taskId}`,
        "reassigned review",
      );
      await app.get(RunnerService).assign(
        database.defaultOrg,
        taskId,
        {
          id: bossUser.id,
          login: bossUser.login,
          name: bossUser.login,
          role: "admin",
          capabilities: [...ALL_CAPABILITIES],
        },
        peerUser.id,
      );
      expect((await approvals.get(database.defaultOrg, waiting.id, boss2User.id)).assignee).toBe(
        "peer",
      );
      await approvals.suggest(database.defaultOrg, waiting.id, { id: peerUser.id });
      await app.get(RunnerService).assign(
        database.defaultOrg,
        taskId,
        {
          id: bossUser.id,
          login: bossUser.login,
          name: bossUser.login,
          role: "admin",
          capabilities: [...ALL_CAPABILITIES],
        },
        devUser.id,
      );
      const retargeted = await approvals.get(database.defaultOrg, waiting.id, boss2User.id);
      expect(retargeted.assignee).toBe("dev");
      expect(retargeted.suggestedBy).toBeUndefined();

      // Once decided, the approval is history: later task reassignment must not
      // rewrite who was responsible for the decision at the time.
      await approvals.decide(database.defaultOrg, waiting.id, { id: devUser.id }, "approved");
      await app.get(RunnerService).assign(
        database.defaultOrg,
        taskId,
        {
          id: bossUser.id,
          login: bossUser.login,
          name: bossUser.login,
          role: "admin",
          capabilities: [...ALL_CAPABILITIES],
        },
        peerUser.id,
      );
      expect((await approvals.get(database.defaultOrg, waiting.id, boss2User.id)).assignee).toBe(
        "dev",
      );

      // Exposing the member-facing route does not weaken unassigned approvals:
      // those remain an administrator-only decision.
      const plain = await approvals.ask(
        database.defaultOrg,
        { id: boss2User.id, login: boss2User.login },
        "runner-submit",
        "acme/assign task-plain",
        "unassigned review",
      );
      expect(
        (
          await request("POST", `/v1/approvals/${plain.id}/decide`, peer, {
            decision: "approved",
          })
        ).statusCode,
      ).toBe(403);
      // Re-asking the same act with routing metadata retargets the one open row.
      const rerouted = await approvals.ask(
        database.defaultOrg,
        { id: boss2User.id, login: boss2User.login },
        "runner-submit",
        "acme/assign task-plain",
        "unassigned review",
        devUser.id,
      );
      expect(rerouted.id).toBe(plain.id);
      expect(rerouted.assignee).toBe("dev");

      // The emergency administrator may still break glass; no fake member id is written.
      const emergency = await approvals.ask(
        database.defaultOrg,
        { id: boss2User.id, login: boss2User.login },
        "submit",
        "acme/assign",
        "emergency review",
      );
      expect(
        (
          await request("POST", `/v1/admin/approvals/${emergency.id}/decide`, config.adminToken, {
            decision: "approved",
          })
        ).statusCode,
      ).toBe(204);
      expect(
        (await approvals.get(database.defaultOrg, emergency.id, boss2User.id)).decidedBy,
      ).toBeUndefined();
    } finally {
      await projects.remove(database.defaultOrg, projectId);
    }
  });

  it("offers nothing when no app is configured", async () => {
    const bare = await createApp(
      { ...config, githubApp: undefined },
      { quiet: true, provider, fetch: host },
    );
    const fastify = bare.getHttpAdapter().getInstance() as {
      ready(): Promise<void>;
      inject(options: object): Promise<Injected>;
    };
    await fastify.ready();
    provider.who = "dev";
    const auth = bare.get(AuthService);
    const started = await auth.start(Date.now());
    const result = await auth.poll(started?.handle ?? "", Date.now());
    const headers = { authorization: `Bearer ${result.status === "ok" ? result.token : ""}` };
    expect((await fastify.inject({ method: "GET", url: "/v1/git/info", headers })).json()).toEqual({
      enabled: false,
    });
    const refused = await fastify.inject({
      method: "POST",
      url: "/v1/git/credentials",
      headers,
      payload: { repo: "acme/app" },
    });
    expect(refused.statusCode).toBe(404);
    await bare.close();
  });
});
