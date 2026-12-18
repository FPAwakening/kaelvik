import type { INestApplication } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { AuthService } from "./auth.service.js";
import type { Config } from "./config.js";
import { GitLabHost } from "./gitlab-app.js";
import type { DevicePoll, DeviceStart, IdentityProvider } from "./identity.js";

const config: Config = {
  host: "127.0.0.1",
  port: 0,
  databaseUrl: undefined,
  dataDir: undefined,
  adminToken: "admin-token-for-tests-0123456789",
  github: undefined,
  githubApp: undefined,
  gitlab: {
    serverToken: "server-secret-token",
    apiUrl: "https://gitlab.example/api/v4",
    host: "gitlab.example",
  },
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
  readonly name = "oidc";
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

const MR_HEAD = "f".repeat(40);
const MR_BASE = "9".repeat(40);
const mr = (author = "kaelvik-service") => ({
  iid: 7,
  web_url: "https://gitlab.example/acme/app/-/merge_requests/7",
  title: "Add x",
  state: "opened",
  sha: MR_HEAD,
  source_branch: "feature/x",
  target_branch: "main",
  diff_refs: { head_sha: MR_HEAD, base_sha: MR_BASE },
  author: { username: author },
});
const gitlabAnswers = () => ({
  "GET /user": { status: 200, body: { username: "kaelvik-service" } },
  "GET /projects/acme%2Fapp/merge_requests/7": { status: 200, body: mr() },
});

interface Injected {
  statusCode: number;
  body: string;
  json(): unknown;
}

describe("submitting through GitLab", () => {
  let app: INestApplication;
  const provider = new Instant();
  const seen: {
    method: string;
    url: string;
    token: string;
    body: Record<string, unknown> | undefined;
  }[] = [];
  let answers: Record<string, { status: number; body: unknown }> = {};
  const host = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input).replace("https://gitlab.example/api/v4", "");
    const method = init?.method ?? "GET";
    seen.push({
      method,
      url,
      token: new Headers(init?.headers).get("private-token") ?? "",
      body:
        init?.body === undefined
          ? undefined
          : (JSON.parse(String(init.body)) as Record<string, unknown>),
    });
    const answer = answers[`${method} ${url}`] ?? { status: 404, body: { message: "not found" } };
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;

  const request = (method: "GET" | "POST", url: string, token?: string, payload?: unknown) =>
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
    app = await createApp(config, { quiet: true, provider, fetch: host });
    await app.getHttpAdapter().getInstance().ready();
  }, 30000);
  afterAll(() => app.close());

  it("reports the configured host to signed-in desktops", async () => {
    expect((await request("GET", "/v1/git/info", await signIn("dev"))).json()).toEqual({
      enabled: true,
      host: "gitlab.example",
    });
  });

  it("mints a project access token without ever handing the service token to a desktop", async () => {
    answers = {
      "POST /projects/acme%2Fapp/access_tokens": {
        status: 201,
        body: { id: 58, token: "glpat-project-token", expires_at: "2030-01-02" },
      },
    };
    const issued = await request("POST", "/v1/git/credentials", await signIn("dev"), {
      repo: "acme/app",
    });
    expect(issued.statusCode).toBe(200);
    expect(issued.json()).toEqual({
      token: "glpat-project-token",
      expiresAt: Date.parse("2030-01-02"),
    });
    const mint = seen.at(-1);
    expect(mint?.token).toBe("server-secret-token");
    expect(mint?.body).toMatchObject({
      scopes: ["write_repository"],
      access_level: 30,
    });
    expect(issued.body).not.toContain("server-secret-token");
  });

  it("opens a merge request into the default branch through the service account", async () => {
    answers = {
      "GET /projects/acme%2Fapp": { status: 200, body: { default_branch: "trunk" } },
      ...gitlabAnswers(),
      "GET /projects/acme%2Fapp/merge_requests/7": {
        status: 200,
        body: { ...mr(), target_branch: "trunk" },
      },
      "POST /projects/acme%2Fapp/merge_requests": {
        status: 201,
        body: { iid: 7, web_url: "https://gitlab.example/acme/app/-/merge_requests/7" },
      },
    };
    const opened = await request("POST", "/v1/git/pull-requests", await signIn("dev"), {
      repo: "acme/app",
      branch: "feature/x",
      base: "",
      title: "Add x",
      body: "Why.",
    });
    expect(opened.json()).toEqual({
      url: "https://gitlab.example/acme/app/-/merge_requests/7",
    });
    const create = seen.find(
      (call) => call.method === "POST" && call.url.endsWith("/merge_requests"),
    );
    expect(create?.token).toBe("server-secret-token");
    expect(create?.body).toMatchObject({
      source_branch: "feature/x",
      target_branch: "trunk",
      title: "Add x",
    });
    expect(String(create?.body?.description)).toContain("Submitted by @dev through Kaelvik.");
  });

  it("returns the merge request already open for the branch", async () => {
    answers = {
      "POST /projects/acme%2Fapp/merge_requests": {
        status: 409,
        body: { message: "already exists" },
      },
      "GET /projects/acme%2Fapp/merge_requests?state=opened&source_branch=feature%2Fx": {
        status: 200,
        body: [{ iid: 7, target_branch: "main", author: { username: "kaelvik-service" } }],
      },
      ...gitlabAnswers(),
    };
    const opened = await request("POST", "/v1/git/pull-requests", await signIn("dev"), {
      repo: "acme/app",
      branch: "feature/x",
      base: "main",
      title: "Add x",
    });
    expect(opened.json()).toEqual({
      url: "https://gitlab.example/acme/app/-/merge_requests/7",
    });
  });

  it("revokes the project token after the submission lifetime", async () => {
    const calls: string[] = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input).replace("https://gitlab.example/api/v4", "");
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/projects/acme%2Fapp/access_tokens") {
        return new Response(
          JSON.stringify({ id: 58, token: "glpat-project-token", expires_at: "2030-01-02" }),
          { status: 201 },
        );
      }
      return new Response("{}", { status: 204 });
    }) as typeof fetch;
    const gitlab = new GitLabHost({
      serverToken: "server-secret-token",
      apiUrl: "https://gitlab.example/api/v4",
      fetch: fake,
      tokenLifetimeMs: 10,
    });
    await gitlab.token("acme/app", Date.now());
    await new Promise((done) => setTimeout(done, 40));
    expect(calls).toContain("DELETE /projects/acme%2Fapp/access_tokens/58");
  });

  it("reads a merge request diff and posts a note without widening desktop credentials", async () => {
    const calls: { path: string; method: string; token: string; body: unknown }[] = [];
    const head = "f".repeat(40);
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input).replace("https://gitlab.example/api/v4", "");
      const method = init?.method ?? "GET";
      const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
      calls.push({
        path,
        method,
        token: new Headers(init?.headers).get("private-token") ?? "",
        body,
      });
      if (path === "/user") {
        return new Response(JSON.stringify({ username: "kaelvik-service" }), { status: 200 });
      }
      if (path === "/projects/acme%2Fapp/merge_requests/7") {
        return new Response(JSON.stringify(mr()), { status: 200 });
      }
      if (
        path === `/projects/acme%2Fapp/repository/compare?from=${MR_BASE}&to=${head}&straight=false`
      ) {
        return new Response(
          JSON.stringify({
            diffs: [
              { old_path: "src/a.ts", new_path: "src/a.ts", diff: "@@ -1 +1 @@\n-old\n+new\n" },
            ],
          }),
          { status: 200 },
        );
      }
      if (path === "/projects/acme%2Fapp/merge_requests/7/notes?per_page=100") {
        return new Response("[]", { status: 200 });
      }
      if (path === "/projects/acme%2Fapp/merge_requests/7/notes") {
        return new Response(JSON.stringify({ id: 1 }), { status: 201 });
      }
      return new Response("[]", { status: 200 });
    }) as typeof fetch;
    const gitlab = new GitLabHost({
      serverToken: "server-secret-token",
      apiUrl: "https://gitlab.example/api/v4",
      fetch: fake,
    });

    const snapshot = await gitlab.pullRequestSnapshot("acme/app", "7", Date.now());
    expect(snapshot).toMatchObject({ commit: head, target: "7" });
    expect(snapshot?.diff).toContain("--- a/src/a.ts");
    expect(snapshot?.diff).toContain("+new");
    await gitlab.commentOnPullRequest("acme/app", "7", "review body", Date.now(), head);
    expect(calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/projects/acme%2Fapp/merge_requests/7/notes",
      token: "server-secret-token",
      body: { body: "review body" },
    });
  });

  it("rejects malformed repositories before asking the host", async () => {
    const before = seen.length;
    const refused = await request("POST", "/v1/git/credentials", await signIn("dev"), {
      repo: "../etc",
    });
    expect(refused.statusCode).toBe(400);
    expect(seen.length).toBe(before);
  });
});
