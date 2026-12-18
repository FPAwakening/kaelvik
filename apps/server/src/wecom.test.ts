import type { INestApplication } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { ApprovalsService } from "./approvals.service.js";
import { AuthService } from "./auth.service.js";
import type { Config } from "./config.js";
import { Database } from "./database.js";
import type { DevicePoll, DeviceStart, IdentityProvider } from "./identity.js";
import { WeComCrypto } from "./wecom-crypto.js";

const AES_KEY = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
const config: Config = {
  host: "127.0.0.1",
  port: 0,
  databaseUrl: undefined,
  dataDir: undefined,
  adminToken: "admin-token-for-tests-0123456789",
  github: undefined,
  githubApp: undefined,
  notify: undefined,
  feishu: undefined,
  wecom: {
    corpId: "corp-test",
    agentId: "7",
    secret: "secret",
    token: "token-x",
    aesKey: AES_KEY,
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

const crypto = new WeComCrypto("token-x", AES_KEY, "corp-test");

/** Seals one plaintext xml into the callback shape WeCom posts, plus the query proving it. */
function seal(plain: string): { body: string; query: string } {
  const encrypt = crypto.encrypt(plain);
  const timestamp = "1700000000";
  const nonce = "n-1";
  const signature = crypto.signature(timestamp, nonce, encrypt);
  const body = `<xml><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`;
  return {
    body,
    query: `msg_signature=${signature}&timestamp=${timestamp}&nonce=${nonce}`,
  };
}

describe("interactive wecom approvals", () => {
  let app: INestApplication;
  const provider = new Instant();
  const apiCalls: { url: string; body: Record<string, unknown> }[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body =
      init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
    apiCalls.push({ url, body });
    if (url.includes("gettoken")) {
      return new Response(
        JSON.stringify({ errcode: 0, access_token: "w-token", expires_in: 7200 }),
      );
    }
    return new Response(JSON.stringify({ errcode: 0 }));
  }) as typeof fetch;

  const request = (
    method: "GET" | "POST",
    url: string,
    payload?: unknown,
    token?: string,
    xml?: string,
  ) =>
    (app.getHttpAdapter().getInstance() as { inject(options: object): Promise<Injected> }).inject({
      method,
      url,
      payload,
      headers: {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...(xml === undefined ? {} : { "content-type": "text/xml" }),
      },
      ...(xml === undefined ? {} : { payload: xml }),
    });
  const signIn = async (login: string): Promise<string> => {
    provider.who = login;
    const auth = app.get(AuthService);
    const started = await auth.start(Date.now());
    const result = await auth.poll(started?.handle ?? "", Date.now());
    if (result.status !== "ok") throw new Error("sign-in failed");
    return result.token;
  };

  const ask = async (target: string) => {
    const approvals = app.get(ApprovalsService);
    const database = app.get(Database);
    const rows = await database.within(database.defaultOrg, async (db) => {
      const result = await db.execute(sql`select id from users where login = 'dev'`);
      return (Array.isArray(result) ? result : (result as unknown as { rows: unknown[] }).rows) as {
        id: string;
      }[];
    });
    return approvals.ask(
      database.defaultOrg,
      { id: rows[0]?.id ?? "", login: "dev" },
      "submit",
      target,
      `提交 ${target} 供评审`,
    );
  };

  beforeAll(async () => {
    app = await createApp(config, {
      provider,
      quiet: true,
      fetch: fake,
      wecomApiBase: "https://wecom.fake",
    });
    await app.init();
  }, 30000);
  afterAll(async () => {
    await app?.close();
  });

  it("answers the URL-registration handshake only for a genuine echo", async () => {
    const echoPlain = "echo-123";
    const echostr = crypto.encrypt(echoPlain);
    const timestamp = "1700000001";
    const nonce = "n-2";
    const signature = crypto.signature(timestamp, nonce, echostr);
    const ok = await request(
      "GET",
      `/v1/im/wecom/callback?msg_signature=${signature}&timestamp=${timestamp}&nonce=${nonce}&echostr=${encodeURIComponent(echostr)}`,
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe(echoPlain);

    const bad = await request(
      "GET",
      `/v1/im/wecom/callback?msg_signature=wrong&timestamp=${timestamp}&nonce=${nonce}&echostr=${encodeURIComponent(echostr)}`,
    );
    expect(bad.statusCode).toBe(400);
  });

  it("sends a button card to registered administrators when a request opens", async () => {
    const bossToken = await signIn("boss");
    const members = (await request("GET", "/v1/admin/members", undefined, bossToken)).json() as {
      members: { id: string; login: string }[];
    };
    const bossId = members.members.find((m) => m.login === "boss")?.id ?? "";
    expect(
      (await request("POST", `/v1/admin/members/${bossId}`, { wecomUserId: "Boss" }, bossToken))
        .statusCode,
    ).toBe(204);

    apiCalls.length = 0;
    await signIn("dev");
    const approval = await ask("acme/app");
    let send: { url: string; body: Record<string, unknown> } | undefined;
    for (let spin = 0; spin < 50 && send === undefined; spin += 1) {
      await new Promise((done) => setTimeout(done, 20));
      send = apiCalls.find((call) => call.url.includes("message/send"));
    }
    expect(send).toBeDefined();
    if (send === undefined) throw new Error("card was never sent");
    const card = (
      send.body as { template_card: { task_id: string; button_list: { key: string }[] } }
    ).template_card;
    expect(card.task_id).toBe(approval.id);
    expect(card.button_list.map((b) => b.key)).toEqual([
      `approved:${approval.id}`,
      `denied:${approval.id}`,
    ]);
  });

  it("an assigned request goes only to the assignee's registered WeCom user", async () => {
    const bossToken = await signIn("boss");
    await signIn("dev");
    const members = (await request("GET", "/v1/admin/members", undefined, bossToken)).json() as {
      members: { id: string; login: string }[];
    };
    const devId = members.members.find((m) => m.login === "dev")?.id ?? "";
    const bossId = members.members.find((m) => m.login === "boss")?.id ?? "";
    expect(
      (await request("POST", `/v1/admin/members/${devId}`, { wecomUserId: "Dev" }, bossToken))
        .statusCode,
    ).toBe(204);

    apiCalls.length = 0;
    await app
      .get(ApprovalsService)
      .ask(
        app.get(Database).defaultOrg,
        { id: bossId, login: "boss" },
        "runner-submit",
        "acme/assigned wecom-task",
        "assigned review",
        devId,
      );
    let send: { url: string; body: Record<string, unknown> } | undefined;
    for (let spin = 0; spin < 50 && send === undefined; spin += 1) {
      await new Promise((done) => setTimeout(done, 20));
      send = apiCalls.find((call) => call.url.includes("message/send"));
    }
    expect(send?.body.touser).toBe("Dev");
    expect(String(send?.body.touser)).not.toContain("Boss");
  });

  it("decides through a registered administrator and refuses everyone else", async () => {
    const approvals = app.get(ApprovalsService);
    const database = app.get(Database);
    const devRows = await database.within(database.defaultOrg, async (db) => {
      const result = await db.execute(sql`select id from users where login = 'dev'`);
      return (Array.isArray(result) ? result : (result as unknown as { rows: unknown[] }).rows) as {
        id: string;
      }[];
    });
    const devId = devRows[0]?.id ?? "";

    const click = (userId: string, approvalId: string, decision: string, rc: string) => {
      const xml = `<xml><ToUserName><![CDATA[corp-test]]></ToUserName><FromUserName><![CDATA[${userId}]]></FromUserName><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[${decision}:${approvalId}]]></EventKey><TaskId><![CDATA[${approvalId}]]></TaskId><CardType><![CDATA[button_interaction]]></CardType><ResponseCode><![CDATA[${rc}]]></ResponseCode><AgentID>7</AgentID></xml>`;
      const { body, query } = seal(xml);
      return request("POST", `/v1/im/wecom/callback?${query}`, undefined, undefined, body);
    };

    const first = await ask("acme/one");
    // an unregistered userid cannot decide
    expect((await click("Nobody", first.id, "approved", "rc-1")).statusCode).toBeLessThan(300);
    expect((await approvals.get(database.defaultOrg, first.id, devId)).status).toBe("pending");
    // the registered administrator decides
    expect((await click("Boss", first.id, "approved", "rc-2")).statusCode).toBeLessThan(300);
    expect((await approvals.get(database.defaultOrg, first.id, devId)).status).toBe("approved");
    // the card is refreshed in place, consuming the click's one-time response code
    let update: { url: string; body: Record<string, unknown> } | undefined;
    for (let spin = 0; spin < 50 && update === undefined; spin += 1) {
      await new Promise((done) => setTimeout(done, 20));
      update = apiCalls.find((call) => call.url.includes("update_template_card"));
    }
    if (update === undefined) throw new Error("card was never updated");
    expect(update.body.response_code).toBe("rc-2");
    expect(update.body.agentid).toBe(7);
    expect((update.body.template_card as { card_type: string }).card_type).toBe("text_notice");
    // a replayed click (same ResponseCode) does not decide again
    const second = await ask("acme/two");
    await click("Boss", second.id, "approved", "rc-2");
    expect((await approvals.get(database.defaultOrg, second.id, devId)).status).toBe("pending");
    // a forged signature is dropped before anything is read
    const forged = `<xml><Encrypt><![CDATA[${crypto.encrypt("<xml></xml>")}]]></Encrypt></xml>`;
    expect(
      (
        await request(
          "POST",
          "/v1/im/wecom/callback?msg_signature=forged&timestamp=1&nonce=1",
          undefined,
          undefined,
          forged,
        )
      ).statusCode,
    ).toBe(400);
  });

  it("runs runner commands from text messages in the sender's name", async () => {
    const bossToken = await signIn("boss");
    const members = (await request("GET", "/v1/admin/members", undefined, bossToken)).json() as {
      members: { id: string; login: string }[];
    };
    const devId = members.members.find((m) => m.login === "dev")?.id ?? "";
    await request("POST", `/v1/admin/members/${devId}`, { wecomUserId: "Dev" }, bossToken);

    const say = (userId: string, text: string, msgId: string) => {
      const xml = `<xml><FromUserName><![CDATA[${userId}]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[${text}]]></Content><MsgId>${msgId}</MsgId><AgentID>7</AgentID></xml>`;
      const { body, query } = seal(xml);
      return request("POST", `/v1/im/wecom/callback?${query}`, undefined, undefined, body);
    };
    const texts = () =>
      apiCalls
        .filter(
          (call) =>
            call.url.includes("message/send") &&
            (call.body as { msgtype?: string }).msgtype === "text",
        )
        .map((call) => (call.body as { text: { content: string } }).text.content);

    // unregistered sender gets told to register
    await say("Stranger", "run acme/widgets 测试", "m-1");
    await new Promise((done) => setTimeout(done, 100));
    expect(texts().at(-1)).toContain("尚未在 Kaelvik 登记");

    // the registered member's command reaches the runner, which holds it to what
    // the console requires: an ordinary member without runner.manage is refused
    await say("Dev", "run acme/widgets 跑测试", "m-2");
    await new Promise((done) => setTimeout(done, 100));
    expect(texts().at(-1)).toContain("创建失败");
    expect(texts().at(-1)).toContain("runner.manage");

    // a retry of the same message id does nothing
    const before = texts().length;
    await say("Dev", "run acme/widgets 跑测试", "m-2");
    await new Promise((done) => setTimeout(done, 100));
    expect(texts().length).toBe(before);

    // smalltalk is silent
    await say("Dev", "早上好", "m-3");
    await new Promise((done) => setTimeout(done, 100));
    expect(texts().length).toBe(before);
  });
});
