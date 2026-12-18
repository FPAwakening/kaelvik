import type { INestApplication } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { ApprovalsService } from "./approvals.service.js";
import { AuthService } from "./auth.service.js";
import type { Config } from "./config.js";
import { Database } from "./database.js";
import { DingTalkService } from "./dingtalk.service.js";
import { dingtalkCardSignature, dingtalkRobotSignature } from "./dingtalk-signing.js";
import type { DevicePoll, DeviceStart, IdentityProvider } from "./identity.js";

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
  wecom: undefined,
  dingtalk: {
    clientId: "ding-client",
    clientSecret: "ding-secret",
    cardTemplateId: "template-1",
    cardCallbackUrl: "https://control.example/v1/im/dingtalk/card-callback",
    cardSecret: "card-secret",
    cardRouteKey: "route-test",
    robotCode: "robot-1",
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

describe("interactive dingtalk approvals and commands", () => {
  let app: INestApplication;
  const provider = new Instant();
  const apiCalls: { url: string; body: Record<string, unknown> }[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body =
      init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
    apiCalls.push({ url, body });
    if (url.includes("/v1.0/oauth2/accessToken")) {
      return new Response(JSON.stringify({ accessToken: "d-token", expireIn: 7200 }));
    }
    return new Response(JSON.stringify({}));
  }) as typeof fetch;

  const inject = (options: object): Promise<Injected> =>
    (app.getHttpAdapter().getInstance() as { inject(options: object): Promise<Injected> }).inject(
      options,
    );
  const request = (
    method: "GET" | "POST",
    url: string,
    payload?: unknown,
    token?: string,
    headers: Record<string, string> = {},
  ) =>
    inject({
      method,
      url,
      payload,
      headers: {
        "content-type": "application/json",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...headers,
      },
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
  const waitFor = async (found: () => unknown): Promise<void> => {
    for (let spin = 0; spin < 50 && found() === undefined; spin += 1) {
      await new Promise((done) => setTimeout(done, 20));
    }
  };
  const cardPost = (payload: Record<string, unknown>, secret = "card-secret", at = Date.now()) => {
    const timestamp = String(at);
    return request("POST", "/v1/im/dingtalk/card-callback", payload, undefined, {
      "x-ddpaas-signature-timestamp": timestamp,
      "x-ddpaas-signature": dingtalkCardSignature(secret, timestamp),
    });
  };
  const click = (userId: string, approvalId: string, action: "approve" | "reject") =>
    cardPost({
      type: "actionCallback",
      outTrackId: `kaelvik-approval-${approvalId}`,
      corpId: "ding-corp",
      userId,
      content: JSON.stringify({ cardPrivateData: { actionIds: [action], params: {} } }),
    });
  const robotPost = (payload: Record<string, unknown>, secret = "ding-secret", at = Date.now()) => {
    const timestamp = String(at);
    return request("POST", "/v1/im/dingtalk/robot-callback", payload, undefined, {
      timestamp,
      sign: dingtalkRobotSignature(secret, timestamp),
    });
  };
  const say = (senderStaffId: string, content: string, msgId: string) =>
    robotPost({
      msgtype: "text",
      msgId,
      senderStaffId,
      senderNick: senderStaffId,
      sessionWebhook: `https://oapi.dingtalk.com/robot/sendBySession?session=${msgId}`,
      text: { content },
    });
  const sessionReplies = () =>
    apiCalls
      .filter((call) => call.url.includes("oapi.dingtalk.com/robot/sendBySession"))
      .map((call) => (call.body as { text: { content: string } }).text.content);

  beforeAll(async () => {
    app = await createApp(config, {
      provider,
      quiet: true,
      fetch: fake,
      dingtalkApiBase: "https://dingtalk.fake",
    });
    await app.init();
  }, 30000);
  afterAll(async () => {
    await app?.close();
  });

  it("registers its card route and sends a templated approval card to registered administrators", async () => {
    const bossToken = await signIn("boss");
    const members = (await request("GET", "/v1/admin/members", undefined, bossToken)).json() as {
      members: { id: string; login: string }[];
    };
    const bossId = members.members.find((m) => m.login === "boss")?.id ?? "";
    expect(
      (
        await request(
          "POST",
          `/v1/admin/members/${bossId}`,
          { dingtalkUserId: "BossStaff" },
          bossToken,
        )
      ).statusCode,
    ).toBe(204);

    apiCalls.length = 0;
    await signIn("dev");
    const approval = await ask("acme/app");
    await waitFor(() => apiCalls.find((call) => call.url.includes("createAndDeliver")));
    const registration = apiCalls.find((call) => call.url.includes("card/callbacks/register"));
    expect(registration?.body).toMatchObject({
      apiSecret: "card-secret",
      callbackUrl: "https://control.example/v1/im/dingtalk/card-callback",
      callbackRouteKey: "route-test",
    });
    const send = apiCalls.find((call) => call.url.includes("createAndDeliver"));
    expect(send).toBeDefined();
    if (send === undefined) throw new Error("card was never sent");
    expect(send.body.cardTemplateId).toBe("template-1");
    expect(send.body.outTrackId).toBe(`kaelvik-approval-${approval.id}`);
    expect(send.body.callbackType).toBe("HTTP");
    expect(send.body.callbackRouteKey).toBe("route-test");
    expect(String(send.body.openSpaceId)).toContain("dtv1.card//IM_ROBOT.BossStaff");
    const params = (send.body.cardData as { cardParamMap: Record<string, string> }).cardParamMap;
    expect(params).toMatchObject({
      kind: "submit",
      requester: "dev",
      summary: "提交 acme/app 供评审",
      target: "acme/app",
      state: "待审批",
    });
  });

  it("an assigned request goes only to the assignee's registered DingTalk user", async () => {
    const bossToken = await signIn("boss");
    await signIn("dev");
    const members = (await request("GET", "/v1/admin/members", undefined, bossToken)).json() as {
      members: { id: string; login: string }[];
    };
    const devId = members.members.find((m) => m.login === "dev")?.id ?? "";
    const bossId = members.members.find((m) => m.login === "boss")?.id ?? "";
    expect(
      (
        await request(
          "POST",
          `/v1/admin/members/${devId}`,
          { dingtalkUserId: "DevStaff" },
          bossToken,
        )
      ).statusCode,
    ).toBe(204);

    apiCalls.length = 0;
    await app
      .get(ApprovalsService)
      .ask(
        app.get(Database).defaultOrg,
        { id: bossId, login: "boss" },
        "runner-submit",
        "acme/assigned dingtalk-task",
        "assigned review",
        devId,
      );
    await waitFor(() => apiCalls.find((call) => call.url.includes("createAndDeliver")));
    const send = apiCalls.find((call) => call.url.includes("createAndDeliver"));
    expect(String(send?.body.openSpaceId)).toContain("dtv1.card//IM_ROBOT.DevStaff");
    expect(String(send?.body.openSpaceId)).not.toContain("BossStaff");
  });

  it("decides through a registered administrator and refreshes the card in the callback response", async () => {
    const approvals = app.get(ApprovalsService);
    const database = app.get(Database);
    const devRows = await database.within(database.defaultOrg, async (db) => {
      const result = await db.execute(sql`select id from users where login = 'dev'`);
      return (Array.isArray(result) ? result : (result as unknown as { rows: unknown[] }).rows) as {
        id: string;
      }[];
    });
    const devId = devRows[0]?.id ?? "";

    const first = await ask("acme/one");
    const stranger = await click("Nobody", first.id, "approve");
    expect(stranger.statusCode).toBe(200);
    expect((await approvals.get(database.defaultOrg, first.id, devId)).status).toBe("pending");
    const strangerBody = stranger.json() as {
      userPrivateData?: { cardParamMap?: Record<string, string> };
    };
    expect(strangerBody.userPrivateData?.cardParamMap?.state).toBe("无法处理");

    const decided = await click("BossStaff", first.id, "approve");
    expect(decided.statusCode).toBe(200);
    expect((await approvals.get(database.defaultOrg, first.id, devId)).status).toBe("approved");
    const body = decided.json() as {
      outTrackId: string;
      cardData?: { cardParamMap?: Record<string, string> };
    };
    expect(body.outTrackId).toBe(`kaelvik-approval-${first.id}`);
    expect(body.cardData?.cardParamMap?.state).toBe("已批准");
    expect(body.cardData?.cardParamMap?.result).toContain("boss");

    const replay = await click("BossStaff", first.id, "approve");
    expect((replay.json() as { cardData?: unknown }).cardData).toBeUndefined();

    const bad = await request("POST", "/v1/im/dingtalk/card-callback", {}, undefined, {
      "x-ddpaas-signature-timestamp": String(Date.now()),
      "x-ddpaas-signature": "forged",
    });
    expect(bad.statusCode).toBe(400);
  });

  it("runs runner commands from robot messages in the sender's name", async () => {
    const bossToken = await signIn("boss");
    const members = (await request("GET", "/v1/admin/members", undefined, bossToken)).json() as {
      members: { id: string; login: string }[];
    };
    const devId = members.members.find((m) => m.login === "dev")?.id ?? "";
    await request("POST", `/v1/admin/members/${devId}`, { dingtalkUserId: "DevStaff" }, bossToken);

    await say("Stranger", "run acme/widgets 测试", "m-1");
    await waitFor(() => sessionReplies().find((text) => text.includes("尚未在 Kaelvik 登记")));
    expect(sessionReplies().at(-1)).toContain("尚未在 Kaelvik 登记");

    await say("DevStaff", "run acme/widgets 跑测试", "m-2");
    await waitFor(() => sessionReplies().find((text) => text.includes("创建失败")));
    expect(sessionReplies().at(-1)).toContain("创建失败");
    // A chat command is held to what the console requires of the same person.
    expect(sessionReplies().at(-1)).toContain("runner.manage");

    const before = sessionReplies().length;
    await say("DevStaff", "run acme/widgets 跑测试", "m-2");
    await new Promise((done) => setTimeout(done, 100));
    expect(sessionReplies().length).toBe(before);

    await say("DevStaff", "早上好", "m-3");
    await new Promise((done) => setTimeout(done, 100));
    expect(sessionReplies().length).toBe(before);

    const forged = await robotPost({ msgtype: "text" }, "wrong-secret");
    expect(forged.statusCode).toBe(400);
    const stale = await robotPost(
      { msgtype: "text" },
      "ding-secret",
      Date.now() - 2 * 60 * 60 * 1000,
    );
    expect(stale.statusCode).toBe(400);
  });

  it("reaches a user proactively through the robot's one-to-one message", async () => {
    const service = app.get(DingTalkService);
    apiCalls.length = 0;
    await service.notifyUser("staff-7", "评审已开好：http://x/pull/1");
    const sent = apiCalls.find((call) => call.url.includes("oToMessages/batchSend"));
    expect(sent).toBeDefined();
    expect(sent?.body.robotCode).toBe("robot-1");
    expect(sent?.body.userIds).toEqual(["staff-7"]);
    expect(JSON.parse(String(sent?.body.msgParam)).content).toContain("/pull/1");
  });
});
