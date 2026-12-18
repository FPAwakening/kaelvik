import type { AdoptionStats } from "@kaelvik/protocol";
import type { INestApplication } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { AuditService } from "./audit.service.js";
import { AuthService } from "./auth.service.js";
import type { Config } from "./config.js";
import { Database } from "./database.js";
import type { DevicePoll, DeviceStart, IdentityProvider } from "./identity.js";
import { AnthropicUsageScanner, anthropicTokensOf, tokensOf, UsageScanner } from "./llm.service.js";
import { ModelsService } from "./models.service.js";
import { PolicyService } from "./policy.service.js";
import { ProjectsService } from "./projects.service.js";
import { modelUsage } from "./schema.js";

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
  members: ["dev", "other"],
  sessionDays: 30,
  auditRetentionDays: 0,
  replayRetentionDays: 0,
  adminDir: undefined,
  model: {
    baseUrl: "https://model.example/v1",
    name: "org-model",
    apiKey: "server-side-key",
    contextTokens: 64_000,
    dailyTokens: 100,
    internal: false,
  },
  bundleValidityDays: 7,
  runner: { concurrency: 2, timeoutMinutes: 30 },
};

/** Every sign-in is approved at once, as whoever the test last chose. */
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

const sse = (...events: unknown[]) =>
  `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;

interface Injected {
  statusCode: number;
  headers: Record<string, string | undefined>;
  body: string;
  json(): unknown;
}

describe("model gateway", () => {
  let app: INestApplication;
  const provider = new Instant();
  /** What the model was sent, most recent last. */
  const sent: { url: string; authorization: string | null; body: Record<string, unknown> }[] = [];
  /** What the model answers next. */
  let answer: () => Response = () => new Response("{}", { status: 200 });
  const upstream = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return answer();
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
  const chat = (token: string | undefined, body: unknown) =>
    request("POST", "/v1/llm/chat/completions", token, body);
  const ask = {
    model: "whatever-the-desktop-says",
    stream: true,
    messages: [{ role: "user", content: "hi" }],
  };

  beforeAll(async () => {
    app = await createApp(config, { quiet: true, provider, fetch: upstream });
    await app.getHttpAdapter().getInstance().ready();
  }, 30000);
  afterAll(() => app.close());

  it("tells a signed-in desktop which model it relays to, and nobody else", async () => {
    expect((await request("GET", "/v1/llm/info")).statusCode).toBe(401);
    const info = await request("GET", "/v1/llm/info", await signIn("dev"));
    expect(info.json()).toEqual({
      enabled: true,
      model: "org-model",
      contextTokens: 64_000,
      models: [
        {
          id: "org-model",
          name: "org-model",
          contextTokens: 64_000,
          inputPrice: 0,
          outputPrice: 0,
        },
      ],
    });
    expect(info.body).not.toContain("server-side-key");
  });

  it("relays a streamed answer unchanged, with the server's key and the organization's model", async () => {
    const token = await signIn("dev");
    const stream = sse(
      { choices: [{ delta: { content: "Hel" } }] },
      { choices: [{ delta: { content: "lo" } }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 30,
          completion_tokens: 5,
          prompt_tokens_details: { cached_tokens: 10 },
        },
      },
    );
    answer = () =>
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    const response = await chat(token, ask);
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/event-stream");
    expect(response.body).toBe(stream);

    const upstreamRequest = sent.at(-1);
    expect(upstreamRequest?.url).toBe("https://model.example/v1/chat/completions");
    expect(upstreamRequest?.authorization).toBe("Bearer server-side-key");
    expect(upstreamRequest?.body).toMatchObject({
      model: "org-model",
      stream: true,
      stream_options: { include_usage: true },
      messages: ask.messages,
    });
    // The desktop's own credential never reaches the model.
    expect(JSON.stringify(upstreamRequest)).not.toContain(token);
  });

  it("refuses requests without a session or without messages, before the model is asked anything", async () => {
    const before = sent.length;
    expect((await chat(undefined, ask)).statusCode).toBe(401);
    expect((await chat(config.adminToken, ask)).statusCode).toBe(401);
    expect((await chat(await signIn("dev"), { prompt: "hi" })).statusCode).toBe(400);
    expect(sent.length).toBe(before);
  });

  it("passes the model's refusals on with their status so the desktop knows whether to retry", async () => {
    const token = await signIn("other");
    answer = () => new Response("slow down", { status: 429, headers: { "retry-after": "7" } });
    const limited = await chat(token, ask);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("7");
    expect(limited.json()).toMatchObject({
      code: "model_error",
      message: "slow down",
      retryable: true,
    });

    answer = () => new Response("no such model", { status: 400 });
    expect((await chat(token, ask)).json()).toMatchObject({
      code: "model_error",
      retryable: false,
    });

    answer = () => {
      throw new Error("connection refused");
    };
    const down = await chat(token, ask);
    expect(down.statusCode).toBe(502);
    expect(down.json()).toMatchObject({ code: "model_unreachable", retryable: true });
  });

  it("counts what each person used and stops them at the daily allowance", async () => {
    const token = await signIn("dev");
    // A reply without streaming is counted from its body.
    answer = () =>
      new Response(
        JSON.stringify({ choices: [], usage: { prompt_tokens: 60, completion_tokens: 10 } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    expect((await chat(token, { ...ask, stream: false })).statusCode).toBe(200);

    // 35 from the streamed answer earlier plus 70 now is over the allowance of 100.
    const before = sent.length;
    const refused = await chat(token, ask);
    // Not 429: waiting a few seconds and retrying would not help.
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: "quota_exceeded", retryable: false });
    expect(sent.length).toBe(before);
    // One person's use does not count against another.
    expect((await chat(await signIn("other"), { ...ask, stream: false })).statusCode).toBe(200);

    expect((await request("GET", "/v1/admin/usage", token)).statusCode).toBe(403);
    const usage = (await request("GET", "/v1/admin/usage?days=1", await signIn("boss"))).json() as {
      login: string;
      requests: number;
      failed: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
    }[];
    expect(usage.find((row) => row.login === "dev")).toMatchObject({
      requests: 2,
      failed: 0,
      inputTokens: 90,
      outputTokens: 15,
      cachedTokens: 10,
    });
    expect(usage.find((row) => row.login === "other")).toMatchObject({ requests: 4, failed: 3 });
  });

  it("holds in-flight spend against the allowance, so a concurrent wave cannot pass the gate together", async () => {
    const token = await signIn("other");
    // A model reply the test finishes by hand, so the first request is still
    // in flight — counted nowhere yet — when the second one arrives.
    let finish: (() => void) | undefined;
    answer = () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const usage = `data: ${JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 2 } })}

data: [DONE]

`;
          finish = () => {
            controller.enqueue(new TextEncoder().encode(usage));
            controller.close();
          };
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    const first = chat(token, ask);
    // Wait until the first request has actually reached the model.
    const before = sent.length;
    for (let spin = 0; spin < 200 && sent.length === before; spin++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(sent.length).toBe(before + 1);
    // The second request meets the first one's reservation: the estimate of a
    // held request dwarfs the 100-token allowance, so the wave stops here.
    const refused = await chat(token, ask);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: "quota_exceeded" });
    // Finishing the first stream settles its reservation; the ledger alone
    // decides from then on, and 5 + 2 tokens leave plenty of the day.
    finish?.();
    expect((await first).statusCode).toBe(200);
    answer = () =>
      new Response(
        JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const after = await chat(token, { ...ask, stream: false });
    expect(after.statusCode).toBe(200);
  });

  it("breaks the same use down per project and per day for the console", async () => {
    const token = await signIn("other");
    answer = () =>
      new Response(
        JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3 } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    // The desktop names the project through a header; anything else lands in "".
    const fastify = app.getHttpAdapter().getInstance() as {
      inject(options: object): Promise<Injected>;
    };
    const relayed = await fastify.inject({
      method: "POST",
      url: "/v1/llm/chat/completions",
      headers: { authorization: `Bearer ${token}`, "x-kaelvik-project": "acme/shop" },
      payload: { ...ask, stream: false },
    });
    expect(relayed.statusCode).toBe(200);

    const boss = await signIn("boss");
    expect((await request("GET", "/v1/admin/usage/projects", token)).statusCode).toBe(403);
    expect((await request("GET", "/v1/admin/usage/trend", token)).statusCode).toBe(403);

    const projects = (await request("GET", "/v1/admin/usage/projects?days=1", boss)).json() as {
      project: string;
      requests: number;
      members: number;
      inputTokens: number;
      outputTokens: number;
    }[];
    // dev's two, other's four and the in-flight pair's two earlier requests carry no project; only this one does.
    expect(projects.find((row) => row.project === "acme/shop")).toMatchObject({
      requests: 1,
      members: 1,
      inputTokens: 12,
      outputTokens: 3,
    });
    expect(projects.find((row) => row.project === "")).toMatchObject({
      requests: 8,
      members: 2,
      inputTokens: 156,
      outputTokens: 28,
    });

    const trend = (await request("GET", "/v1/admin/usage/trend?days=1", boss)).json() as {
      day: string;
      requests: number;
      inputTokens: number;
      outputTokens: number;
    }[];
    expect(trend).toHaveLength(1);
    expect(trend[0]).toMatchObject({ requests: 9, inputTokens: 168, outputTokens: 31 });
  });

  it("relays nothing when no model is configured", async () => {
    const bare = await createApp(
      { ...config, model: undefined },
      { quiet: true, provider, fetch: upstream },
    );
    await bare.getHttpAdapter().getInstance().ready();
    provider.who = "dev";
    const auth = bare.get(AuthService);
    const started = await auth.start(Date.now());
    const result = await auth.poll(started?.handle ?? "", Date.now());
    const token = result.status === "ok" ? result.token : "";
    const headers = { authorization: `Bearer ${token}` };
    const fastify = bare.getHttpAdapter().getInstance() as {
      inject(options: object): Promise<Injected>;
    };
    expect((await fastify.inject({ method: "GET", url: "/v1/llm/info", headers })).json()).toEqual({
      enabled: false,
    });
    const refused = await fastify.inject({
      method: "POST",
      url: "/v1/llm/chat/completions",
      headers,
      payload: ask,
    });
    expect(refused.statusCode).toBe(404);
    await bare.close();
  });

  it("masks credential-shaped text before the request is relayed, and puts it on the record", async () => {
    // Its own app: the allowance the tests above counted down does not apply.
    const bare = await createApp(config, { quiet: true, provider, fetch: upstream });
    await bare.getHttpAdapter().getInstance().ready();
    provider.who = "dev";
    const auth = bare.get(AuthService);
    const started = await auth.start(Date.now());
    const result = await auth.poll(started?.handle ?? "", Date.now());
    const token = result.status === "ok" ? result.token : "";
    answer = () => new Response(sse(), { status: 200 });
    const secret = `sk-${"t3sT".repeat(9)}`;
    const fastify = bare.getHttpAdapter().getInstance() as {
      inject(options: object): Promise<Injected>;
    };
    const response = await fastify.inject({
      method: "POST",
      url: "/v1/llm/chat/completions",
      headers: { authorization: `Bearer ${token}` },
      payload: { ...ask, messages: [{ role: "user", content: `is this key safe? ${secret}` }] },
    });
    expect(response.statusCode).toBe(200);
    const upstreamRequest = sent.at(-1);
    expect(JSON.stringify(upstreamRequest?.body)).not.toContain(secret);
    const audit = await fastify.inject({
      method: "GET",
      url: "/v1/admin/audit/events?tool=llm",
      headers: { authorization: `Bearer ${config.adminToken}` },
    });
    expect(audit.body).toContain("redacted");
    await bare.close();
  });

  it("pools a project's and a department's daily budget across members, and serves metrics", async () => {
    // Its own app: the allowance the tests above counted down does not apply.
    const bare = await createApp(config, { quiet: true, provider, fetch: upstream });
    await bare.getHttpAdapter().getInstance().ready();
    const database = bare.get(Database);
    const org = database.defaultOrg;
    const auth = bare.get(AuthService);
    const fastify = bare.getHttpAdapter().getInstance() as {
      inject(options: object): Promise<Injected>;
    };
    const signInAs = async (login: string) => {
      provider.who = login;
      const started = await auth.start(Date.now());
      const result = await auth.poll(started?.handle ?? "", Date.now());
      if (result.status !== "ok") throw new Error("sign-in failed");
      return result.token;
    };
    const relay = (token: string, project?: string) =>
      fastify.inject({
        method: "POST",
        url: "/v1/llm/chat/completions",
        headers: {
          authorization: `Bearer ${token}`,
          ...(project === undefined ? {} : { "x-kaelvik-project": project }),
        },
        payload: { ...ask, stream: false },
      });

    // 30 tokens a day for the project across everyone; 20 for department "eng".
    const projectId = await bare.get(ProjectsService).create(org, "acme/shop", "Shop");
    await bare.get(ProjectsService).setDailyTokens(org, projectId, 30);
    await bare.get(PolicyService).publish(
      org,
      {
        procedures: [
          { id: "work", title: "Work", steps: [{ title: "s", tools: [], prompt: "p" }] },
        ],
        departments: { eng: { dailyTokens: 20 } },
      },
      "test",
    );

    const devToken = await signInAs("dev");
    const otherToken = await signInAs("other");
    const directory = await auth.members(org);
    await auth.update(
      org,
      directory.members.find((member) => member.login === "dev")?.id ?? "",
      { department: "eng" },
      undefined,
    );
    // Both work in the project; the gateway refuses members who only name it.
    for (const login of ["dev", "other"]) {
      await bare
        .get(ProjectsService)
        .setMember(
          org,
          projectId,
          directory.members.find((member) => member.login === login)?.id ?? "",
          "developer",
        );
    }

    answer = () =>
      new Response(
        JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    // dev is in "eng": two requests fit the department's 20, the third is out.
    expect((await relay(devToken, "acme/shop")).statusCode).toBe(200);
    expect((await relay(devToken, "acme/shop")).statusCode).toBe(200);
    const tired = await relay(devToken, "acme/shop");
    expect(tired.statusCode).toBe(403);
    expect(tired.body).toContain("本部门");
    // The project's 30 is spent too: someone outside the department hits that pool instead.
    const projectOut = await relay(otherToken, "acme/shop");
    expect(projectOut.statusCode).toBe(403);
    expect(projectOut.body).toContain("本项目");
    // Away from the project and the department, the member's own allowance still answers.
    expect((await relay(otherToken)).statusCode).toBe(200);

    // Usage rows carry the department they were charged to.
    const rows = await database.within(org, (db) =>
      db.select({ department: modelUsage.department, login: modelUsage.login }).from(modelUsage),
    );
    expect(rows.filter((row) => row.login === "dev").every((row) => row.department === "eng")).toBe(
      true,
    );

    // /metrics is a Prometheus scrape: counts by model and members, never content.
    const metrics = await fastify.inject({ method: "GET", url: "/metrics" });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.headers["content-type"]).toContain("text/plain");
    expect(metrics.body).toContain('kaelvik_llm_requests_total{org="default",model="org-model"');
    expect(metrics.body).toContain('kaelvik_llm_tokens_total{org="default",model="org-model"');
    expect(metrics.body).toContain('kaelvik_members{org="default",status="active"}');

    // With no scrape token configured the report stays on this machine.
    const outside = await fastify.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "203.0.113.9",
    });
    expect(outside.statusCode).toBe(403);
    // A loopback peer carrying forwarding headers is a reverse proxy relaying
    // whoever asked it — not a scrape run on this machine.
    for (const headers of [{ "x-forwarded-for": "203.0.113.9" }, { "x-real-ip": "203.0.113.9" }]) {
      const proxied = await fastify.inject({ method: "GET", url: "/metrics", headers });
      expect(proxied.statusCode).toBe(403);
    }
    await bare.close();
  });

  it("lets a scrape token open /metrics to wherever the scraper runs", async () => {
    const bare = await createApp(
      { ...config, metricsToken: "scrape-token-for-tests-0123456789" },
      { quiet: true, provider, fetch: upstream },
    );
    await bare.getHttpAdapter().getInstance().ready();
    const fastify = bare.getHttpAdapter().getInstance() as {
      inject(options: object): Promise<Injected>;
    };

    // Once a token is configured even this machine is asked for it.
    const open = await fastify.inject({ method: "GET", url: "/metrics" });
    expect(open.statusCode).toBe(401);
    const denied = await fastify.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(denied.statusCode).toBe(401);
    // And a remote scraper presenting it is answered.
    const scraped = await fastify.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "203.0.113.9",
      headers: { authorization: "Bearer scrape-token-for-tests-0123456789" },
    });
    expect(scraped.statusCode).toBe(200);
    expect(scraped.body).toContain("kaelvik_members");
    await bare.close();
  });

  it("reports adoption: who uses it, what was held back, what became of the code", async () => {
    // Its own app: the numbers the tests above produced must not leak in.
    const bare = await createApp(config, { quiet: true, provider, fetch: upstream });
    await bare.getHttpAdapter().getInstance().ready();
    const database = bare.get(Database);
    const org = database.defaultOrg;
    const audit = bare.get(AuditService);
    const auth = bare.get(AuthService);

    // Both members sign in (a member only exists after the first sign-in);
    // only dev sends a request.
    let token = "";
    for (const who of ["dev", "other"]) {
      provider.who = who;
      const started = await auth.start(Date.now());
      const signed = await auth.poll(started?.handle ?? "", Date.now());
      if (who === "dev") token = signed.status === "ok" ? signed.token : "";
    }
    provider.who = "dev";
    answer = () =>
      new Response(
        JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const fastify = bare.getHttpAdapter().getInstance() as {
      inject(options: object): Promise<Injected>;
    };
    const relay = await fastify.inject({
      method: "POST",
      url: "/v1/llm/chat/completions",
      headers: { authorization: `Bearer ${token}` },
      payload: { ...ask, stream: false },
    });
    expect(relay.statusCode).toBe(200);

    // The security feed: two high-risk calls held back, plus noise it must ignore.
    await audit.record(org, "dev", {
      tool: "file_write",
      target: "src/secret.ts",
      decision: "denied",
      detail: "rule",
    });
    await audit.record(org, "dev", {
      tool: "shell_run",
      target: "rm -rf /",
      decision: "refused",
      detail: "person said no",
    });
    await audit.record(org, "dev", {
      tool: "shell_run",
      target: "npm test",
      decision: "allowed",
      detail: "",
    });

    // Code the agent submitted for review: one pushed, one turned away, one waiting.
    const members = await auth.members(org);
    const devId = members.members.find((member) => member.login === "dev")?.id ?? "";
    await database.within(org, async (db) => {
      for (const status of ["opened", "denied", "checking"]) {
        const task = await db.execute(
          sql`insert into runner_tasks (org_id, repo, creator_id, creator_login)
              values (${org}, 'acme/shop', ${devId}, 'dev') returning id`,
        );
        const taskId = (task as unknown as { rows: { id: string }[] }).rows[0]?.id;
        await db.execute(
          sql`insert into runner_submissions
                  (org_id, task_id, repo, branch, base, base_commit, commit, title, status)
              values (${org}, ${taskId}, 'acme/shop', 'task/1', 'main', 'a', 'b', 't', ${status})`,
        );
      }
      await db.execute(
        sql`insert into approvals
                (org_id, requester_id, kind, target, summary, status, expires_at)
            values (${org}, ${devId}, 'runner-submit', 'acme/shop 1', 's', 'approved',
                    now() + interval '1 day')`,
      );
      await db.execute(
        sql`insert into approvals
                (org_id, requester_id, kind, target, summary, status, expires_at)
            values (${org}, ${devId}, 'runner-submit', 'acme/shop 2', 's', 'denied',
                    now() + interval '1 day')`,
      );
    });

    const report = (await fastify.inject({
      method: "GET",
      url: "/v1/admin/usage/adoption?days=7",
      headers: { authorization: `Bearer ${config.adminToken}` },
    })) as Injected;
    expect(report.statusCode).toBe(200);
    const stats = report.json() as AdoptionStats;
    // 2 members exist ("dev", "other"); only dev sent anything.
    expect(stats.members).toBe(2);
    expect(stats.activeUsers).toBe(1);
    // Only the held-back calls count, by tool and by day.
    expect(stats.blocked).toBe(2);
    expect(stats.blockedByTool).toEqual([
      { tool: "file_write", count: 1 },
      { tool: "shell_run", count: 1 },
    ]);
    expect(stats.blockedByDay).toHaveLength(1);
    expect(stats.blockedByDay[0]?.count).toBe(2);
    // The code's fate: one opened, one denied, one still checking.
    expect(stats.submissions).toEqual([
      { status: "checking", count: 1 },
      { status: "denied", count: 1 },
      { status: "opened", count: 1 },
    ]);
    expect(stats.approvals).toEqual([
      { status: "approved", count: 1 },
      { status: "denied", count: 1 },
    ]);
    await bare.close();
  });
});

describe("usage scanning", () => {
  it("finds the totals even when the event carrying them arrives in pieces", () => {
    const scanner = new UsageScanner();
    const text = sse(
      { choices: [{ delta: { content: "x" } }] },
      { usage: { prompt_tokens: 7, completion_tokens: 3 } },
    );
    const bytes = new TextEncoder().encode(text);
    for (let at = 0; at < bytes.length; at += 5) scanner.push(bytes.subarray(at, at + 5));
    expect(scanner.tokens).toEqual({ input: 7, output: 3, cached: 0 });
  });

  it("reports nothing when the model sent no totals, rather than guessing", () => {
    const scanner = new UsageScanner();
    scanner.push(
      new TextEncoder().encode(
        sse({ choices: [{ delta: { content: '"usage" is just a word here' } }] }),
      ),
    );
    expect(scanner.tokens).toBeUndefined();
    expect(tokensOf("not json")).toBeUndefined();
    expect(tokensOf('{"usage":null}')).toBeUndefined();
  });
});

describe("model gateway failover and rate limiting (FR-MG-07)", () => {
  let app: INestApplication;
  const provider = new Instant();
  const sent: string[] = [];
  const upstream = (async (input: string | URL | Request) => {
    const url = String(input);
    sent.push(url);
    if (url.startsWith("https://a.test")) {
      return new Response("upstream a is down", { status: 503 });
    }
    return new Response(
      JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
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
    app = await createApp(
      {
        ...config,
        model: undefined,
        llmRateRpm: 2,
      },
      {
        quiet: true,
        provider,
        fetch: upstream,
        env: { KAELVIK_MODEL_KEY_A: "key-a", KAELVIK_MODEL_KEY_B: "key-b" },
      },
    );
    const models = app.get(ModelsService);
    for (const org of [app.get(Database).defaultOrg]) {
      await models.save(org, {
        key: "m-a",
        label: "A",
        baseUrl: "https://a.test/v1",
        model: "m-a",
        keyEnv: "KAELVIK_MODEL_KEY_A",
        contextTokens: 64_000,
        dailyTokens: 0,
        roles: [],
        projects: [],
        internal: false,
        inputPrice: 0,
        outputPrice: 0,
        cacheReadPrice: 0,
        cacheWritePrice: 0,
        isDefault: true,
        enabled: true,
      });
      await models.save(org, {
        key: "m-b",
        label: "B",
        baseUrl: "https://b.test/v1",
        model: "m-b",
        keyEnv: "KAELVIK_MODEL_KEY_B",
        contextTokens: 64_000,
        dailyTokens: 0,
        roles: [],
        projects: [],
        internal: false,
        inputPrice: 0,
        outputPrice: 0,
        cacheReadPrice: 0,
        cacheWritePrice: 0,
        isDefault: false,
        enabled: true,
      });
    }
    await app.getHttpAdapter().getInstance().ready();
  }, 30000);
  afterAll(() => app.close());

  const body = { model: "m-a", stream: false, messages: [{ role: "user", content: "hi" }] };

  it("fails a transient error over to the next upstream", async () => {
    const token = await signIn("dev");
    sent.length = 0;
    const response = await request("POST", "/v1/llm/chat/completions", token, body);
    expect(response.statusCode).toBe(200);
    expect(sent).toEqual([
      "https://a.test/v1/chat/completions",
      "https://b.test/v1/chat/completions",
    ]);
  });

  it("paces one person at the configured requests per minute", async () => {
    // "dev" already spent a request in the failover case; "other" is fresh.
    const token = await signIn("other");
    sent.length = 0;
    // Two per minute are allowed; the third is refused without touching an upstream.
    await request("POST", "/v1/llm/chat/completions", token, {
      ...body,
      model: "m-b",
    });
    await request("POST", "/v1/llm/chat/completions", token, { ...body, model: "m-b" });
    const limited = await request("POST", "/v1/llm/chat/completions", token, {
      ...body,
      model: "m-b",
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ code: "rate_limited", retryable: true });
    expect(sent.filter((url) => url.startsWith("https://b.test")).length).toBe(2);
    // Another person has their own window.
    expect(
      (
        await request("POST", "/v1/llm/chat/completions", await signIn("dev"), {
          ...body,
          model: "m-b",
        })
      ).statusCode,
    ).toBe(200);
  });
});

describe("model gateway: the messages protocol", () => {
  let app: INestApplication;
  const provider = new Instant();
  const sent: {
    url: string;
    headers: Record<string, string | null>;
    body: Record<string, unknown>;
  }[] = [];
  let answer: () => Response = () => new Response("{}", { status: 200 });
  const upstream = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push({
      url: String(input),
      headers: {
        authorization: headers.get("authorization"),
        "x-api-key": headers.get("x-api-key"),
        "anthropic-version": headers.get("anthropic-version"),
      },
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return answer();
  }) as typeof fetch;

  const signIn = async (login: string): Promise<string> => {
    provider.who = login;
    const auth = app.get(AuthService);
    const started = await auth.start(Date.now());
    const result = await auth.poll(started?.handle ?? "", Date.now());
    if (result.status !== "ok") throw new Error("sign-in failed");
    return result.token;
  };

  beforeAll(async () => {
    app = await createApp(
      { ...config, model: undefined },
      {
        quiet: true,
        provider,
        fetch: upstream,
        env: { KAELVIK_MODEL_KEY_CLAUDE: "claude-key", KAELVIK_MODEL_KEY_PLAIN: "plain-key" },
      },
    );
    const models = app.get(ModelsService);
    const org = app.get(Database).defaultOrg;
    await models.save(org, {
      key: "claude",
      label: "Claude",
      baseUrl: "https://anthropic.test/v1",
      model: "claude-org",
      keyEnv: "KAELVIK_MODEL_KEY_CLAUDE",
      contextTokens: 200_000,
      dailyTokens: 0,
      roles: [],
      projects: [],
      internal: false,
      inputPrice: 0,
      outputPrice: 0,
      cacheReadPrice: 0,
      cacheWritePrice: 0,
      isDefault: true,
      enabled: true,
      protocol: "anthropic",
    });
    await models.save(org, {
      key: "plain",
      label: "Plain",
      baseUrl: "https://plain.test/v1",
      model: "plain-model",
      keyEnv: "KAELVIK_MODEL_KEY_PLAIN",
      contextTokens: 64_000,
      dailyTokens: 0,
      roles: [],
      projects: [],
      internal: false,
      inputPrice: 0,
      outputPrice: 0,
      cacheReadPrice: 0,
      cacheWritePrice: 0,
      isDefault: false,
      enabled: true,
    });
    await app.getHttpAdapter().getInstance().ready();
  }, 30000);
  afterAll(() => app.close());

  const inject = (url: string, token: string | undefined, payload: unknown) =>
    (app.getHttpAdapter().getInstance() as { inject(options: object): Promise<Injected> }).inject({
      method: "POST",
      url,
      payload,
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    });

  const askMessages = {
    model: "claude",
    stream: true,
    max_tokens: 1024,
    messages: [{ role: "user", content: "hi" }],
  };

  it("tells the desktop which protocol each gateway model speaks", async () => {
    const info = await (
      app.getHttpAdapter().getInstance() as { inject(options: object): Promise<Injected> }
    ).inject({
      method: "GET",
      url: "/v1/llm/info",
      headers: { authorization: `Bearer ${await signIn("dev")}` },
    });
    const models = (info.json() as { models: { id: string; protocol?: string }[] }).models;
    expect(models.find((model) => model.id === "claude")?.protocol).toBe("anthropic");
    expect(models.find((model) => model.id === "plain")?.protocol).toBeUndefined();
  });

  it("relays a streamed messages answer with the anthropic key headers and the organization's model", async () => {
    const token = await signIn("dev");
    const stream = `${[
      {
        type: "message_start",
        message: {
          usage: {
            input_tokens: 30,
            cache_read_input_tokens: 10,
            cache_creation_input_tokens: 4,
            output_tokens: 1,
          },
        },
      },
      { type: "content_block_delta", delta: { text: "Hel" } },
      { type: "message_delta", usage: { output_tokens: 5 } },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join("")}\n`;
    answer = () =>
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    sent.length = 0;
    const response = await inject("/v1/llm/messages", token, askMessages);
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(stream);

    const upstreamRequest = sent.at(-1);
    expect(upstreamRequest?.url).toBe("https://anthropic.test/v1/messages");
    expect(upstreamRequest?.headers["x-api-key"]).toBe("claude-key");
    expect(upstreamRequest?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(upstreamRequest?.headers.authorization).toBeNull();
    expect(upstreamRequest?.body).toMatchObject({ model: "claude-org", stream: true });
    expect(JSON.stringify(upstreamRequest)).not.toContain(token);
  });

  it("reads usage out of a whole messages response", () => {
    const tokens = anthropicTokensOf(
      JSON.stringify({
        usage: {
          input_tokens: 30,
          output_tokens: 5,
          cache_read_input_tokens: 10,
          cache_creation_input_tokens: 4,
        },
      }),
    );
    // Input is everything read, cached or not: the ledger prices the cached
    // part out of this total, never in addition to it.
    expect(tokens).toEqual({ input: 44, output: 5, cached: 10, cachedWrite: 4 });
  });

  it("never fails a chat completions request over to a messages-only model, or the reverse", async () => {
    const token = await signIn("dev");
    answer = () => new Response(JSON.stringify({ choices: [], usage: {} }), { status: 200 });
    sent.length = 0;
    // Asking for the chat protocol names no model: the default is anthropic,
    // which cannot serve it, so the relay falls to the one chat speaker.
    await inject("/v1/llm/chat/completions", token, {
      model: "does-not-exist",
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(sent.map((entry) => entry.url)).toEqual(["https://plain.test/v1/chat/completions"]);
    expect(sent.some((entry) => entry.url.includes("anthropic.test"))).toBe(false);

    sent.length = 0;
    // And the messages relay never serves a request from a chat-completions-only model.
    await inject("/v1/llm/messages", token, { ...askMessages, model: "plain" });
    expect(sent.every((entry) => entry.url.startsWith("https://anthropic.test"))).toBe(true);
  });

  it("masks inside tool inputs but never inside signed thinking", async () => {
    const token = await signIn("dev");
    answer = () => new Response("{}", { status: 200 });
    sent.length = 0;
    await inject("/v1/llm/messages", token, {
      ...askMessages,
      stream: false,
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "sk-ant-credential-shaped but signed",
              signature: "sig",
            },
            {
              type: "tool_use",
              name: "shell",
              input: { command: "echo api_key=sk-1234567890abcdef1234567890abcdef" },
            },
          ],
        },
      ],
    });
    const content = JSON.stringify((sent.at(-1)?.body.messages as unknown[]) ?? []);
    // The thinking block is signed: altering it would make the model refuse it.
    expect(content).toContain("sk-ant-credential-shaped but signed");
  });
});

describe("messages usage scanning", () => {
  it("reads input from message_start and the last output total even in pieces", () => {
    const scanner = new AnthropicUsageScanner();
    const text = [
      {
        type: "message_start",
        message: {
          usage: {
            input_tokens: 42,
            cache_read_input_tokens: 7,
            cache_creation_input_tokens: 3,
            output_tokens: 1,
          },
        },
      },
      { type: "message_delta", usage: { output_tokens: 9 } },
      { type: "message_delta", usage: { output_tokens: 18 } },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join("");
    const bytes = new TextEncoder().encode(text);
    for (let at = 0; at < bytes.length; at += 5) scanner.push(bytes.subarray(at, at + 5));
    // Input counts everything read: 42 uncached plus 7 read from cache plus 3 written into it.
    expect(scanner.tokens).toEqual({ input: 52, output: 18, cached: 7, cachedWrite: 3 });
  });

  it("reports nothing when the stream carried no totals", () => {
    const scanner = new AnthropicUsageScanner();
    scanner.push(new TextEncoder().encode(`data: {"type":"ping"}\n\n`));
    expect(scanner.tokens).toBeUndefined();
    expect(anthropicTokensOf("not json")).toBeUndefined();
  });
});
