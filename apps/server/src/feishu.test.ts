import { createCipheriv, createHash, randomBytes } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { ApprovalsService } from "./approvals.service.js";
import { AuthService } from "./auth.service.js";
import type { Config } from "./config.js";
import { Database } from "./database.js";
import { FeishuService } from "./feishu.service.js";
import type { DevicePoll, DeviceStart, IdentityProvider } from "./identity.js";
import { ProjectsService } from "./projects.service.js";

const config: Config = {
  host: "127.0.0.1",
  port: 0,
  databaseUrl: undefined,
  dataDir: undefined,
  adminToken: "admin-token-for-tests-0123456789",
  github: undefined,
  githubApp: undefined,
  notify: undefined,
  feishu: {
    appId: "cli_test",
    appSecret: "secret",
    verificationToken: "verify-me",
    chatId: "oc_chat",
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

interface Injected {
  statusCode: number;
  body: string;
  json(): unknown;
}

describe("interactive feishu approvals", () => {
  let app: INestApplication;
  const provider = new Instant();
  const feishuCalls: { url: string; body: Record<string, unknown> }[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body =
      init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
    feishuCalls.push({ url, body });
    if (url.includes("tenant_access_token")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "t-token", expire: 7200 }),
      );
    }
    return new Response(JSON.stringify({ code: 0 }));
  }) as typeof fetch;

  const request = (method: "GET" | "POST", url: string, payload?: unknown, token?: string) =>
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
    app = await createApp(config, {
      provider,
      quiet: true,
      fetch: fake,
      feishuApiBase: "https://feishu.fake",
    });
    await app.init();
  }, 30000);
  afterAll(async () => {
    await app?.close();
  });

  it("a fresh request sends an interactive card to the configured chat", async () => {
    await signIn("dev");
    const approvals = app.get(ApprovalsService);
    const me = await approvalsAsk(approvals);
    // the card send is fire-and-forget; give it a few turns of the loop
    let cardCall: { url: string; body: Record<string, unknown> } | undefined;
    for (let spin = 0; spin < 50 && cardCall === undefined; spin += 1) {
      await new Promise((done) => setTimeout(done, 20));
      cardCall = feishuCalls.find((call) => call.url.includes("/im/v1/messages"));
    }
    if (cardCall === undefined) throw new Error("no card was sent to the chat");
    const content = JSON.parse(String((cardCall.body as { content: string }).content)) as {
      body: { elements: { actions?: { behaviors: { value?: { a: string; d: string } }[] }[] }[] };
    };
    const actions = content.body.elements.flatMap((el) => el.actions ?? []);
    expect(actions.map((a) => a.behaviors[0]?.value?.d).sort()).toEqual(["approved", "denied"]);
    expect(actions[0]?.behaviors[0]?.value?.a).toBe(me.id);
  });

  it("an assigned request goes only to the assignee's direct Feishu conversation", async () => {
    await signIn("boss");
    await signIn("dev");
    const database = app.get(Database);
    await database.within(database.defaultOrg, async (db) => {
      await db.execute(sql`update users set feishu_open_id = 'ou_dev' where login = 'dev'`);
    });
    const ids = await database.within(database.defaultOrg, async (db) => {
      const result = await db.execute(
        sql`select id, login from users where login in ('boss', 'dev')`,
      );
      return (Array.isArray(result) ? result : (result as unknown as { rows: unknown[] }).rows) as {
        id: string;
        login: string;
      }[];
    });
    const boss = ids.find((row) => row.login === "boss");
    const dev = ids.find((row) => row.login === "dev");
    const before = feishuCalls.length;
    await app
      .get(ApprovalsService)
      .ask(
        database.defaultOrg,
        { id: boss?.id ?? "", login: "boss" },
        "runner-submit",
        "acme/app task-assigned",
        "assigned review",
        dev?.id,
      );
    let direct: { url: string; body: Record<string, unknown> } | undefined;
    for (let spin = 0; spin < 50 && direct === undefined; spin += 1) {
      await new Promise((done) => setTimeout(done, 20));
      direct = feishuCalls
        .slice(before)
        .find(
          (call) =>
            call.url.includes("receive_id_type=open_id") && call.body.receive_id === "ou_dev",
        );
    }
    expect(direct).toBeDefined();
    expect(
      feishuCalls.slice(before).some((call) => call.url.includes("receive_id_type=chat_id")),
    ).toBe(false);
  });

  async function approvalsAsk(approvals: ApprovalsService, target = "acme/app") {
    const database = app.get(Database);
    const rows = await database.within(database.defaultOrg, async (db) => {
      const result = await db.execute(sql`select id, login from users where login = 'dev'`);
      return (Array.isArray(result) ? result : (result as unknown as { rows: unknown[] }).rows) as {
        id: string;
        login: string;
      }[];
    });
    return approvals.ask(
      database.defaultOrg,
      { id: rows[0]?.id ?? "", login: "dev" },
      "submit",
      target,
      `提交 ${target} 供评审`,
    );
  }

  const callback = (openId: string, approvalId: string, decision: string, token = "verify-me") =>
    request("POST", "/v1/im/feishu/callback", {
      schema: "2.0",
      header: { event_type: "card.action.trigger", token },
      event: { operator: { open_id: openId }, action: { value: { a: approvalId, d: decision } } },
    });

  const message = (openId: string, text: string, messageId = "om_first", token = "verify-me") =>
    request("POST", "/v1/im/feishu/callback", {
      schema: "2.0",
      header: { event_type: "im.message.receive_v1", token },
      event: {
        sender: { sender_id: { open_id: openId } },
        message: { message_id: messageId, message_type: "text", content: JSON.stringify({ text }) },
      },
    });

  it("verifies the endpoint handshake only for the right token", async () => {
    expect(
      (
        await request("POST", "/v1/im/feishu/callback", {
          type: "url_verification",
          token: "verify-me",
          challenge: "ch",
        })
      ).json(),
    ).toEqual({ challenge: "ch" });
    expect(
      (
        await request("POST", "/v1/im/feishu/callback", {
          type: "url_verification",
          token: "wrong",
          challenge: "ch",
        })
      ).statusCode,
    ).toBe(400);
  });

  it("decides through a registered administrator, and refuses everyone else", async () => {
    const approvals = app.get(ApprovalsService);
    const database = app.get(Database);

    // register boss's open_id through the members API, as an admin would
    const bossToken = await signIn("boss");
    const members = (await request("GET", "/v1/admin/members", undefined, bossToken)).json() as {
      members: { id: string; login: string }[];
    };
    const bossId = members.members.find((m) => m.login === "boss")?.id ?? "";
    const devId = members.members.find((m) => m.login === "dev")?.id ?? "";
    expect(
      (await request("POST", `/v1/admin/members/${bossId}`, { feishuOpenId: "ou_boss" }, bossToken))
        .statusCode,
    ).toBe(204);

    // an unregistered operator is refused and cannot decide
    const first = await approvalsAsk(approvals);
    expect((await callback("ou_stranger", first.id, "approved")).json()).toMatchObject({
      toast: { content: expect.stringContaining("尚未在 Kaelvik 登记") },
    });
    expect((await approvals.get(database.defaultOrg, first.id, devId)).status).toBe("pending");

    // a registered non-administrator is refused
    await request("POST", `/v1/admin/members/${devId}`, { feishuOpenId: "ou_dev" }, bossToken);
    expect((await callback("ou_dev", first.id, "approved")).json()).toMatchObject({
      toast: { content: expect.stringContaining("不能由你决定") },
    });
    const other = await approvals.ask(
      database.defaultOrg,
      { id: bossId, login: "boss" },
      "submit",
      "acme/other",
      "another member's review",
    );
    expect((await callback("ou_dev", other.id, "approved")).json()).toMatchObject({
      toast: { content: expect.stringContaining("不能由你决定") },
    });
    const refusedRows = await database.within(database.defaultOrg, async (db) => {
      const result = await db.execute(
        sql`select detail from audit_events
            where actor = 'feishu:dev' and tool = 'approval' and target = ${other.id} and decision = 'refused'`,
      );
      return (Array.isArray(result) ? result : (result as unknown as { rows: unknown[] }).rows) as {
        detail: string;
      }[];
    });
    expect(refusedRows.some((row) => row.detail.includes("administrator"))).toBe(true);

    // the administrator's click decides, exactly like the console
    const decidedResponse = (await callback("ou_boss", first.id, "approved")).json() as {
      toast: { content: string };
      card?: {
        type: string;
        data: { header: { template: string }; body: { elements: unknown[] } };
      };
    };
    expect(decidedResponse.toast.content).toBe("已批准。");
    // the card is replaced in place: green header, decision recorded, buttons gone
    expect(decidedResponse.card?.type).toBe("raw");
    expect(decidedResponse.card?.data.header.template).toBe("green");
    expect(JSON.stringify(decidedResponse.card?.data)).toContain("boss");
    expect(JSON.stringify(decidedResponse.card?.data)).not.toContain('"button"');
    expect((await approvals.get(database.defaultOrg, first.id, devId)).status).toBe("approved");

    // a wrong verification token is dropped before anything is read
    const second = await approvalsAsk(approvals, "acme/second");
    expect((await callback("ou_boss", second.id, "approved", "wrong-token")).statusCode).toBe(400);
    expect((await approvals.get(database.defaultOrg, second.id, devId)).status).toBe("pending");

    // asking for a different act and deciding your own is refused in IM too
    const bossRows = await database.within(database.defaultOrg, async (db) => {
      const result = await db.execute(sql`select id from users where login = 'boss'`);
      return (Array.isArray(result) ? result : (result as unknown as { rows: unknown[] }).rows) as {
        id: string;
      }[];
    });
    // ask() opens its own scoped transaction — never nest it inside another within()
    const own = await approvals.ask(
      database.defaultOrg,
      { id: bossRows[0]?.id ?? "", login: "boss" },
      "submit",
      "acme/other",
      "boss 的提交",
    );
    expect((await callback("ou_boss", own.id, "approved")).json()).toMatchObject({
      toast: { content: expect.stringContaining("待决") },
    });
  });

  it("lets an assigned project maintainer decide from a direct card", async () => {
    await signIn("boss");
    await signIn("dev");
    const database = app.get(Database);
    const projects = app.get(ProjectsService);
    const approvals = app.get(ApprovalsService);
    await database.within(database.defaultOrg, async (db) => {
      await db.execute(sql`update users set feishu_open_id = 'ou_dev' where login = 'dev'`);
    });
    const rows = await database.within(database.defaultOrg, async (db) => {
      const result = await db.execute(
        sql`select id, login from users where login in ('boss', 'dev')`,
      );
      return (Array.isArray(result) ? result : (result as unknown as { rows: unknown[] }).rows) as {
        id: string;
        login: string;
      }[];
    });
    const boss = rows.find((row) => row.login === "boss");
    const dev = rows.find((row) => row.login === "dev");
    const projectId = await projects.create(database.defaultOrg, "acme/im-assign", "IM assign");
    await projects.setMember(database.defaultOrg, projectId, dev?.id ?? "", "maintainer");
    try {
      const assigned = await approvals.ask(
        database.defaultOrg,
        { id: boss?.id ?? "", login: "boss" },
        "runner-submit",
        "acme/im-assign task-card",
        "assigned maintainer review",
        dev?.id,
      );
      const response = (await callback("ou_dev", assigned.id, "approved")).json() as {
        toast: { content: string };
      };
      expect(response.toast.content).toBe("已批准。");
      expect((await approvals.get(database.defaultOrg, assigned.id, boss?.id ?? "")).status).toBe(
        "approved",
      );
    } finally {
      await projects.remove(database.defaultOrg, projectId);
    }
  });

  it("spawns runner tasks from chat commands, once per message, in the sender's name", async () => {
    // dev is a registered member with a feishu id from the previous test
    const replies = () =>
      feishuCalls
        .filter((call) => call.url.includes("/reply"))
        .map(
          (call) =>
            JSON.parse(String((call.body as { content: string }).content)) as { text: string },
        );

    // not a command: silence, no reply, no task
    expect((await message("ou_dev", "hello bot", "om_smalltalk")).statusCode).toBe(200);
    expect(replies().length).toBe(0);

    // unregistered operator is told to register; nothing is created
    expect((await message("ou_nobody", "run acme/widgets test it", "om_stranger")).statusCode).toBe(
      200,
    );
    expect(replies().at(-1)?.text).toContain("尚未在 Kaelvik 登记");

    // a registered member's command reaches the runner in the sender's name, and
    // the runner holds a chat command to what the console requires: an ordinary
    // member without runner.manage is refused; the success path is covered below.
    expect((await message("ou_dev", "run acme/widgets 跑一遍测试", "om_task")).statusCode).toBe(
      200,
    );
    const confirmation = replies().at(-1)?.text ?? "";
    expect(confirmation).toContain("创建失败");
    expect(confirmation).toContain("runner.manage");

    // the platform retrying the same message does not create a second task
    const tasksBefore = replies().length;
    expect((await message("ou_dev", "run acme/widgets 跑一遍测试", "om_task")).statusCode).toBe(
      200,
    );
    expect(replies().length).toBe(tasksBefore);

    // an unregistered repository is refused through the ordinary runner rules
    expect((await message("ou_dev", "run acme/unknown 做点什么", "om_badrepo")).statusCode).toBe(
      200,
    );
    expect(replies().at(-1)?.text).toContain("创建失败");

    // a wrong verification token never reaches the handler at all
    feishuCalls.length = 0;
    expect((await message("ou_dev", "run acme/widgets x", "om_evil", "wrong")).statusCode).toBe(
      400,
    );
    expect(feishuCalls.length).toBe(0);
  });

  it("the successful command path reaches the runner in the sender's identity", async () => {
    const database = app.get(Database);
    const approvals = app.get(ApprovalsService);
    const audit = app.get((await import("./audit.service.js")).AuditService);
    const service = new FeishuService(
      {
        appId: "x",
        appSecret: "x",
        verificationToken: "verify-me",
        chatId: "oc",
        fetch: fake,
        apiBase: "https://feishu.fake",
      },
      database,
      approvals,
      audit,
    );
    const spawned: { org: string; userId: string; repo: string; prompt: string }[] = [];
    service.bindRunner({
      createFromChat: async (org: string, userId: string, repo: string, prompt: string) => {
        spawned.push({ org, userId, repo, prompt });
        return { id: "task-1" };
      },
    });
    const devId = await database.within(database.defaultOrg, async (db) => {
      const result = (await db.execute(
        sql`select id from users where login = 'dev'`,
      )) as unknown as {
        rows: { id: string }[];
      };
      return result.rows[0]?.id ?? "";
    });
    const answer = await service.callback({
      schema: "2.0",
      header: { event_type: "im.message.receive_v1", token: "verify-me" },
      event: {
        sender: { sender_id: { open_id: "ou_dev" } },
        message: {
          message_id: "om_gluelvl",
          message_type: "text",
          content: JSON.stringify({ text: "@_user_1 run acme/widgets 总结最近的失败测试" }),
        },
      },
    });
    expect(answer?.status).toBe(200);
    expect(spawned.length).toBe(1);
    // The channel hands over only who asked; what they may do is the runner's to decide.
    expect(devId).not.toBe("");
    expect(spawned[0]?.userId).toBe(devId);
    expect(spawned[0]?.repo).toBe("acme/widgets");
    expect(spawned[0]?.prompt).toBe("总结最近的失败测试");
    // the reply confirms with the task id
    const reply = feishuCalls.find((call) => call.url.includes("om_gluelvl/reply"));
    expect(reply).toBeDefined();
  });
});

describe("encrypted and signed feishu callbacks", () => {
  const encryptKey = "test-encrypt-key";
  let app: INestApplication;
  const provider = new Instant();
  const fake = (async (input: string | URL | Request) => {
    if (String(input).includes("tenant_access_token")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "t-token", expire: 7200 }),
      );
    }
    return new Response(JSON.stringify({ code: 0 }));
  }) as typeof fetch;

  /** The push as the platform builds it: the payload encrypted, the wrapper signed. */
  const frame = (payload: Record<string, unknown>, skew = 0) => {
    const key = createHash("sha256").update(encryptKey, "utf8").digest();
    const iv = randomBytes(16);
    const cipher = createCipheriv("aes-256-cbc", key, iv);
    const packed = Buffer.concat([
      iv,
      cipher.update(JSON.stringify(payload), "utf8"),
      cipher.final(),
    ]);
    const body = JSON.stringify({ encrypt: packed.toString("base64") });
    const timestamp = String(Date.now() + skew);
    const nonce = "nonce";
    const signature = createHash("sha256")
      .update(
        Buffer.concat([
          Buffer.from(`${timestamp}${nonce}${encryptKey}`, "utf8"),
          Buffer.from(body, "utf8"),
        ]),
      )
      .digest("hex");
    return { body, timestamp, nonce, signature };
  };

  const post = (
    body: string,
    headers: Record<string, string> = {},
    contentType = "application/json",
  ) =>
    (app.getHttpAdapter().getInstance() as { inject(options: object): Promise<Injected> }).inject({
      method: "POST",
      url: "/v1/im/feishu/callback",
      payload: body,
      headers: { "content-type": contentType, ...headers },
    });

  const signedHeaders = ({ timestamp, nonce, signature }: ReturnType<typeof frame>) => ({
    "x-lark-request-timestamp": timestamp,
    "x-lark-request-nonce": nonce,
    "x-lark-signature": signature,
  });

  beforeAll(async () => {
    app = await createApp(
      {
        ...config,
        feishu: {
          appId: "cli_test",
          appSecret: "secret",
          verificationToken: "verify-me",
          chatId: "oc_chat",
          encryptKey,
        },
      },
      { provider, quiet: true, fetch: fake, feishuApiBase: "https://feishu.fake" },
    );
    await app.init();
  }, 30000);
  afterAll(async () => {
    await app?.close();
  });

  const cardAction = {
    schema: "2.0",
    header: { event_type: "card.action.trigger", token: "verify-me" },
    event: { operator: { open_id: "ou_stranger" }, action: { value: { a: "x", d: "approved" } } },
  };

  it("answers an encrypted handshake and an encrypted signed callback", async () => {
    const handshake = frame({ type: "url_verification", token: "verify-me", challenge: "ch" });
    expect((await post(handshake.body)).json()).toEqual({ challenge: "ch" });
    expect((await post(handshake.body, signedHeaders(handshake))).json()).toEqual({
      challenge: "ch",
    });

    const push = frame(cardAction);
    const answer = await post(push.body, signedHeaders(push));
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toMatchObject({
      toast: { content: expect.stringContaining("尚未在 Kaelvik 登记") },
    });
  });

  it("refuses a forged signature, a replayed one, and plaintext", async () => {
    const push = frame(cardAction);
    expect(
      (
        await post(push.body, {
          ...signedHeaders(push),
          "x-lark-signature": "0".repeat(64),
        })
      ).statusCode,
    ).toBe(400);
    // Two hours old, correctly signed: a replay, not a delivery.
    const stale = frame(cardAction, -2 * 60 * 60 * 1000);
    expect((await post(stale.body, signedHeaders(stale))).statusCode).toBe(400);
    // Signed headers missing entirely: a card action may not pass.
    expect((await post(push.body)).statusCode).toBe(400);
    // No encryption at all: a signed strategy never takes plaintext.
    expect((await post(JSON.stringify(cardAction))).statusCode).toBe(400);
    // Encrypted for another key never parses.
    const alien = frame(cardAction);
    const wrong = alien.body.replace(alien.body.slice(20, 30), "XXXXXXXXXX");
    expect((await post(wrong, signedHeaders(alien))).statusCode).toBe(400);
  });
});
