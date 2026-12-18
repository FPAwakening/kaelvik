import type { OrgApproval } from "@kaelvik/protocol";
import { eq, sql } from "drizzle-orm";
import { ApprovalError, type ApprovalsService } from "./approvals.service.js";
import type { AuditService } from "./audit.service.js";
import type { Database } from "./database.js";
import {
  dingtalkCardSignature,
  dingtalkRobotSignature,
  freshDingTalkTimestamp,
  verifyDingTalkSignature,
} from "./dingtalk-signing.js";
import type { FeishuRunner } from "./feishu.service.js";
import { users } from "./schema.js";

export interface DingTalkConfig {
  clientId: string;
  clientSecret: string;
  cardTemplateId: string;
  cardCallbackUrl: string;
  cardSecret: string;
  cardRouteKey: string;
  robotCode?: string | undefined;
  fetch?: typeof fetch;
  apiBase?: string;
  now?: () => number;
}

const TRACK_PREFIX = "kaelvik-approval-";
const EMPTY = { status: 200, body: {} } as const;

function header(headers: Record<string, unknown>, name: string): string | undefined {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

/** Reads the button decision a card template sent back, accepting the documented ids and aliases. */
function decisionOf(content: unknown): "approved" | "denied" | undefined {
  if (typeof content !== "object" || content === null) return undefined;
  const data = (content as { cardPrivateData?: unknown }).cardPrivateData;
  if (typeof data !== "object" || data === null) return undefined;
  const normalize = (value: unknown): "approved" | "denied" | undefined => {
    if (value === "approve" || value === "approved" || value === "accept") return "approved";
    if (value === "reject" || value === "denied" || value === "deny") return "denied";
    return undefined;
  };
  const params = (data as { params?: unknown }).params;
  if (typeof params === "object" && params !== null) {
    const direct = normalize(
      (params as { decision?: unknown; action?: unknown }).decision ??
        (params as { decision?: unknown; action?: unknown }).action,
    );
    if (direct !== undefined) return direct;
  }
  const actionIds = (data as { actionIds?: unknown }).actionIds;
  if (Array.isArray(actionIds)) {
    for (const id of actionIds) {
      const decision = normalize(id);
      if (decision !== undefined) return decision;
    }
  }
  return undefined;
}

/**
 * DingTalk interactive approval and robot commands (ADR 0017). This uses the
 * card platform's HTTP callback mode rather than Stream: the control plane
 * already owns public callback endpoints, and HTTP keeps the channel inside
 * the same fastify/test/security shape as Feishu and WeCom.
 */
export class DingTalkService {
  readonly #config: DingTalkConfig;
  readonly #db: Database;
  readonly #approvals: ApprovalsService;
  readonly #audit: AuditService;
  readonly #fetch: typeof fetch;
  readonly #base: string;
  readonly #now: () => number;
  #token: { value: string; expiresAt: number } | undefined;
  #routeRegistered = false;
  #runner: FeishuRunner | undefined;

  constructor(
    config: DingTalkConfig,
    db: Database,
    approvals: ApprovalsService,
    audit: AuditService,
  ) {
    this.#config = config;
    this.#db = db;
    this.#approvals = approvals;
    this.#audit = audit;
    this.#fetch = config.fetch ?? fetch;
    this.#base = config.apiBase ?? "https://api.dingtalk.com";
    this.#now = config.now ?? Date.now;
  }

  /** Late binding: the runner is constructed after this service in createApp. */
  bindRunner(runner: FeishuRunner): void {
    this.#runner = runner;
  }

  /**
   * A proactive one-to-one message through the robot. Needs the robot code;
   * without it the channel cannot reach users outside card replies.
   */
  async notifyUser(userId: string, text: string): Promise<void> {
    if (this.#config.robotCode === undefined || this.#config.robotCode === "") return;
    const token = await this.#accessToken();
    await this.#apiPost("/v1.0/robot/oToMessages/batchSend", token, {
      robotCode: this.#config.robotCode,
      userIds: [userId],
      msgKey: "sampleText",
      msgParam: JSON.stringify({ content: text }),
    });
  }

  async #accessToken(): Promise<string> {
    if (this.#token !== undefined && this.#token.expiresAt > this.#now()) return this.#token.value;
    const response = await this.#fetch(`${this.#base}/v1.0/oauth2/accessToken`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appKey: this.#config.clientId, appSecret: this.#config.clientSecret }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await response.json()) as { accessToken?: unknown; expireIn?: unknown };
    if (!response.ok || typeof body.accessToken !== "string") {
      throw new Error("dingtalk refused the application credentials");
    }
    this.#token = {
      value: body.accessToken,
      expiresAt:
        this.#now() +
        Math.max(60, (typeof body.expireIn === "number" ? body.expireIn : 7200) - 120) * 1000,
    };
    return this.#token.value;
  }

  async #apiPost(path: string, token: string, body: Record<string, unknown>): Promise<void> {
    const response = await this.#fetch(`${this.#base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-acs-dingtalk-access-token": token,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`dingtalk api answered ${response.status}`);
    const text = await response.text();
    if (text === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "success" in parsed &&
      (parsed as { success?: unknown }).success !== true
    ) {
      throw new Error("dingtalk api refused the request");
    }
  }

  /** Registers the card callback route lazily, so a network outage at server start does not disable the channel. */
  async #ensureCardRoute(token: string): Promise<void> {
    if (this.#routeRegistered) return;
    await this.#apiPost("/v1.0/card/callbacks/register", token, {
      apiSecret: this.#config.cardSecret,
      callbackUrl: this.#config.cardCallbackUrl,
      callbackRouteKey: this.#config.cardRouteKey,
      forceUpdate: true,
    });
    this.#routeRegistered = true;
  }

  /** Sends the approval card to the assignee, or every administrator when unassigned; best effort. */
  requested(approval: OrgApproval): void {
    void (async () => {
      const org = this.#db.defaultOrg;
      const recipients = await this.#db.within(org, async (db) => {
        const rows =
          approval.assignee === undefined
            ? await db
                .select({ dingtalkUserId: users.dingtalkUserId })
                .from(users)
                .where(sql`role = 'admin' and status = 'active' and dingtalk_user_id is not null`)
            : await db
                .select({ dingtalkUserId: users.dingtalkUserId })
                .from(users)
                .where(
                  sql`login = ${approval.assignee} and status = 'active' and dingtalk_user_id is not null`,
                );
        return rows
          .map((row) => row.dingtalkUserId)
          .filter((id): id is string => typeof id === "string");
      });
      if (recipients.length === 0) return;
      const token = await this.#accessToken();
      await this.#ensureCardRoute(token);
      await this.#apiPost("/v1.0/card/instances/createAndDeliver", token, {
        cardTemplateId: this.#config.cardTemplateId,
        outTrackId: `${TRACK_PREFIX}${approval.id}`,
        callbackType: "HTTP",
        callbackRouteKey: this.#config.cardRouteKey,
        userIdType: 1,
        cardData: {
          cardParamMap: {
            kind: approval.kind,
            requester: approval.requester,
            summary: approval.summary,
            target: approval.target,
            state: "待审批",
            result: "",
          },
        },
        openSpaceId: recipients.map((id) => `dtv1.card//IM_ROBOT.${id}`).join(";"),
        imRobotOpenSpaceModel: { supportForward: false },
        imRobotOpenDeliverModel: {
          spaceType: "IM_ROBOT",
          ...(this.#config.robotCode === undefined ? {} : { robotCode: this.#config.robotCode }),
        },
      });
    })().catch(() => undefined);
  }

  /** One interactive-card callback. Undefined means the post is not genuinely DingTalk's. */
  async cardCallback(
    headers: Record<string, unknown>,
    given: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> } | undefined> {
    const timestamp = header(headers, "x-ddpaas-signature-timestamp");
    const signature = header(headers, "x-ddpaas-signature");
    if (
      timestamp === undefined ||
      !freshDingTalkTimestamp(timestamp, this.#now()) ||
      !verifyDingTalkSignature(signature, dingtalkCardSignature(this.#config.cardSecret, timestamp))
    ) {
      return undefined;
    }
    if (typeof given !== "object" || given === null) return EMPTY;
    const post = given as Record<string, unknown>;
    if (post.type !== "actionCallback") return EMPTY;
    const outTrackId = post.outTrackId;
    const userId = post.userId;
    if (typeof outTrackId !== "string") return EMPTY;
    if (!outTrackId.startsWith(TRACK_PREFIX) || typeof userId !== "string") return EMPTY;
    const approvalId = outTrackId.slice(TRACK_PREFIX.length);
    let content: unknown;
    try {
      content = JSON.parse(typeof post.content === "string" ? post.content : "");
    } catch {
      return EMPTY;
    }
    const decision = decisionOf(content);
    if (decision === undefined) return EMPTY;
    return {
      status: 200,
      body: await this.#decide(outTrackId, userId, approvalId, decision),
    };
  }

  /** Maps the clicker to a member and decides through the ordinary approval path. */
  async #decide(
    outTrackId: string,
    userId: string,
    approvalId: string,
    decision: "approved" | "denied",
  ): Promise<Record<string, unknown>> {
    const privateFeedback = (result: string) => ({
      cardTemplateId: this.#config.cardTemplateId,
      outTrackId,
      cardOptions: { updateCardDataByKey: true, updatePrivateDataByKey: true },
      userPrivateData: {
        cardParamMap: { state: "无法处理", result },
      },
    });
    const org = this.#db.defaultOrg;
    const member = await this.#member(org, userId);
    if (member === undefined || member.status !== "active") {
      await this.#audit.record(org, "dingtalk", {
        tool: "approval",
        target: approvalId,
        decision: "refused",
        detail: `card click from unregistered or inactive dingtalk userid ${userId}`,
      });
      return privateFeedback("你的钉钉身份未登记为启用成员。");
    }
    try {
      const decided = await this.#approvals.decide(org, approvalId, { id: member.id }, decision);
      await this.#audit.record(org, `dingtalk:${member.login}`, {
        tool: "approval",
        target: `${decided.kind} ${decided.target}`,
        decision,
        detail: `asked by ${decided.requester}, decided in dingtalk`,
      });
      return {
        cardTemplateId: this.#config.cardTemplateId,
        outTrackId,
        cardOptions: { updateCardDataByKey: true, updatePrivateDataByKey: true },
        cardData: {
          cardParamMap: {
            state: decision === "approved" ? "已批准" : "已驳回",
            result: `${member.login} 已${decision === "approved" ? "批准" : "驳回"}（在钉钉中）`,
          },
        },
      };
    } catch (error) {
      if (
        error instanceof ApprovalError &&
        [
          "own_request",
          "not_a_member",
          "approval_needs_admin",
          "not_assignee",
          "assignee_not_maintainer",
        ].includes(error.code)
      ) {
        await this.#audit.record(org, `dingtalk:${member.login}`, {
          tool: "approval",
          target: approvalId,
          decision: "refused",
          detail: error.message,
        });
      }
      return privateFeedback("这个申请已不在待决状态，或不能由你决定。");
    }
  }

  /** One robot message callback. Undefined means the post is not genuinely DingTalk's. */
  async robotCallback(
    headers: Record<string, unknown>,
    given: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> } | undefined> {
    const timestamp = header(headers, "timestamp");
    const signature = header(headers, "sign");
    if (
      timestamp === undefined ||
      !freshDingTalkTimestamp(timestamp, this.#now()) ||
      !verifyDingTalkSignature(
        signature,
        dingtalkRobotSignature(this.#config.clientSecret, timestamp),
      )
    ) {
      return undefined;
    }
    if (typeof given !== "object" || given === null) return EMPTY;
    const post = given as Record<string, unknown>;
    const text = (post.text as { content?: unknown } | undefined)?.content;
    if (post.msgtype !== "text" || typeof text !== "string") return EMPTY;
    const match = /^run\s+([a-z0-9_.-]+\/[a-z0-9_.-]+)\s+([\s\S]+)$/i.exec(text.trim());
    if (match === null) return EMPTY;
    const msgId = post.msgId;
    const sessionWebhook = post.sessionWebhook;
    if (typeof msgId !== "string" || msgId === "" || typeof sessionWebhook !== "string") {
      return EMPTY;
    }
    const org = this.#db.defaultOrg;
    if (!(await this.#consume(org, `dingtalk:${msgId}`))) return EMPTY;
    const sender = typeof post.senderStaffId === "string" ? post.senderStaffId : "";
    const member = sender === "" ? undefined : await this.#member(org, sender);
    if (member === undefined || member.status !== "active") {
      await this.#audit.record(org, "dingtalk", {
        tool: "runner",
        target: match[1] ?? "",
        decision: "refused",
        detail: `run command from unregistered dingtalk userid ${sender}`,
      });
      await this.#reply(sessionWebhook, "你的钉钉身份尚未在 Kaelvik 登记为成员，请联系管理员。");
      return EMPTY;
    }
    const repo = (match[1] ?? "").toLowerCase();
    const prompt = (match[2] ?? "").trim();
    try {
      if (this.#runner === undefined) throw new Error("the runner is not wired on this server");
      const task = await this.#runner.createFromChat(org, member.id, repo, prompt);
      await this.#audit.record(org, `dingtalk:${member.login}`, {
        tool: "runner",
        target: repo,
        decision: "created",
        detail: `task ${task.id} from dingtalk`,
      });
      await this.#reply(
        sessionWebhook,
        `已创建无人值守任务 ${task.id}（${repo}），可在控制面「无人值守」页查看进展。`,
      );
    } catch (error) {
      await this.#reply(sessionWebhook, `创建失败：${(error as Error).message}`);
    }
    return EMPTY;
  }

  async #member(org: string, userId: string) {
    return this.#db.within(org, async (db) => {
      const [row] = await db.select().from(users).where(eq(users.dingtalkUserId, userId));
      return row;
    });
  }

  async #consume(org: string, eventId: string): Promise<boolean> {
    return this.#db.within(org, async (db) => {
      const result = await db.execute(
        sql`insert into im_events (org_id, event_id) values (${org}, ${eventId}) on conflict do nothing`,
      );
      return Number((result as unknown as { rowCount?: number }).rowCount ?? 0) > 0;
    });
  }

  /** Replies through the one-session webhook DingTalk supplied; anything else is refused as an SSRF guard. */
  async #reply(sessionWebhook: string, text: string): Promise<void> {
    let url: URL;
    try {
      url = new URL(sessionWebhook);
    } catch {
      return;
    }
    if (url.protocol !== "https:" || url.hostname !== "oapi.dingtalk.com") return;
    await this.#fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ msgtype: "text", text: { content: text } }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }
}
