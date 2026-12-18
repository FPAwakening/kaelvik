import type { OrgApproval } from "@kaelvik/protocol";
import { eq, sql } from "drizzle-orm";
import { ApprovalError, type ApprovalsService } from "./approvals.service.js";
import type { AuditService } from "./audit.service.js";
import type { Database } from "./database.js";
import type { FeishuRunner } from "./feishu.service.js";
import { parseRunCommand } from "./im-command.js";
import { users } from "./schema.js";
import { WeComCrypto, xmlField } from "./wecom-crypto.js";

export interface WeComConfig {
  corpId: string;
  agentId: string;
  secret: string;
  token: string;
  aesKey: string;
  fetch?: typeof fetch;
  apiBase?: string;
}

/**
 * WeCom interactive approval and chat commands (ADR 0016), the same shape as
 * the Feishu channel: cards go out under the application's identity, clicks
 * come back encrypted to a public callback that proves itself with the
 * signature scheme, and only the member the approval service authorizes may
 * decide — through the ordinary approval path, never around it.
 */
export class WeComService {
  readonly #config: WeComConfig;
  readonly #db: Database;
  readonly #approvals: ApprovalsService;
  readonly #audit: AuditService;
  readonly #fetch: typeof fetch;
  readonly #base: string;
  readonly #crypto: WeComCrypto;
  #token: { value: string; expiresAt: number } | undefined;
  #runner: FeishuRunner | undefined;

  constructor(config: WeComConfig, db: Database, approvals: ApprovalsService, audit: AuditService) {
    this.#config = config;
    this.#db = db;
    this.#approvals = approvals;
    this.#audit = audit;
    this.#fetch = config.fetch ?? fetch;
    this.#base = config.apiBase ?? "https://qyapi.weixin.qq.com";
    this.#crypto = new WeComCrypto(config.token, config.aesKey, config.corpId);
  }

  /** Late binding: the runner is constructed after this service in createApp. */
  bindRunner(runner: FeishuRunner): void {
    this.#runner = runner;
  }

  async #accessToken(): Promise<string> {
    if (this.#token !== undefined && this.#token.expiresAt > Date.now()) return this.#token.value;
    const response = await this.#fetch(
      `${this.#base}/cgi-bin/gettoken?corpid=${encodeURIComponent(this.#config.corpId)}&corpsecret=${encodeURIComponent(this.#config.secret)}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    const body = (await response.json()) as {
      errcode?: number;
      access_token?: string;
      expires_in?: number;
    };
    if (body.errcode !== 0 || typeof body.access_token !== "string") {
      throw new Error("wecom refused the application credentials");
    }
    this.#token = {
      value: body.access_token,
      expiresAt: Date.now() + Math.max(60, (body.expires_in ?? 7200) - 120) * 1000,
    };
    return this.#token.value;
  }

  /** The URL-registration handshake: decrypt the echo string and answer it in the clear. */
  verifyUrl(query: Record<string, unknown>): string | undefined {
    const { msg_signature: signature, timestamp, nonce, echostr } = query;
    if (
      typeof signature !== "string" ||
      typeof timestamp !== "string" ||
      typeof nonce !== "string" ||
      typeof echostr !== "string"
    ) {
      return undefined;
    }
    if (!this.#crypto.verify(timestamp, nonce, echostr, signature)) return undefined;
    try {
      return this.#crypto.decrypt(echostr);
    } catch {
      return undefined;
    }
  }

  /**
   * One encrypted callback post. Answers the plaintext the endpoint should
   * return — empty for success, per the documentation — or undefined when the
   * post is not genuinely WeCom's and must be dropped.
   */
  async callback(query: Record<string, unknown>, rawBody: string): Promise<string | undefined> {
    const { msg_signature: signature, timestamp, nonce } = query;
    if (
      typeof signature !== "string" ||
      typeof timestamp !== "string" ||
      typeof nonce !== "string"
    ) {
      return undefined;
    }
    const encrypt = xmlField(rawBody, "Encrypt");
    if (encrypt === undefined || !this.#crypto.verify(timestamp, nonce, encrypt, signature)) {
      return undefined;
    }
    let plain: string;
    try {
      plain = this.#crypto.decrypt(encrypt);
    } catch {
      return undefined;
    }
    if (
      xmlField(plain, "MsgType") === "event" &&
      xmlField(plain, "Event") === "template_card_event"
    ) {
      await this.#cardEvent(plain);
    } else if (xmlField(plain, "MsgType") === "text") {
      await this.#textMessage(plain);
    }
    return "";
  }

  /** A card button click: decide through the ordinary path, then refresh the card. */
  async #cardEvent(xml: string): Promise<void> {
    const userId = xmlField(xml, "FromUserName") ?? "";
    const key = xmlField(xml, "EventKey") ?? "";
    const taskId = xmlField(xml, "TaskId") ?? "";
    const responseCode = xmlField(xml, "ResponseCode") ?? "";
    const match = /^(approved|denied):(.+)$/.exec(key);
    if (match === null) return;
    const decision = match[1] as "approved" | "denied";
    const approvalId = match[2] ?? "";
    if (approvalId === "" || approvalId !== taskId) return;

    // Idempotency: a click's ResponseCode is unique, so it serves as the event id.
    const org = this.#db.defaultOrg;
    if (!(await this.#consume(org, `wecom:${responseCode}`))) return;
    const member = await this.#memberByWecom(org, userId);
    if (member === undefined || member.status !== "active") {
      await this.#audit.record(org, "wecom", {
        tool: "approval",
        target: approvalId,
        decision: "refused",
        detail: `card click from unregistered or inactive wecom userid ${userId}`,
      });
      return;
    }
    try {
      const decided = await this.#approvals.decide(org, approvalId, { id: member.id }, decision);
      await this.#audit.record(org, `wecom:${member.login}`, {
        tool: "approval",
        target: `${decided.kind} ${decided.target}`,
        decision,
        detail: `asked by ${decided.requester}, decided in wecom`,
      });
      void this.#replaceCard(responseCode, decided, decision, member.login, [
        xmlField(xml, "FromUserName") ?? "",
      ]);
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
        await this.#audit.record(org, `wecom:${member.login}`, {
          tool: "approval",
          target: approvalId,
          decision: "refused",
          detail: error.message,
        });
      }
      void this.#replaceCardText(
        responseCode,
        "这个申请已不在待决状态，或不能由你决定。",
        "Kaelvik 审批",
        [xmlField(xml, "FromUserName") ?? ""],
      );
    }
  }

  /** A text message: the same `run owner/repo <task>` command as the Feishu channel. */
  async #textMessage(xml: string): Promise<void> {
    const userId = xmlField(xml, "FromUserName") ?? "";
    const content = xmlField(xml, "Content") ?? "";
    const msgId = xmlField(xml, "MsgId") ?? "";
    const command = parseRunCommand(content.trim());
    if (command === undefined) return;
    const org = this.#db.defaultOrg;
    if (msgId !== "" && !(await this.#consume(org, `wecom:${msgId}`))) return;
    const member = await this.#memberByWecom(org, userId);
    if (member === undefined || member.status !== "active") {
      await this.#audit.record(org, "wecom", {
        tool: "runner",
        target: command.repo,
        decision: "refused",
        detail: `run command from unregistered wecom userid ${userId}`,
      });
      void this.notifyUser(userId, "你的企业微信身份尚未在 Kaelvik 登记为成员，请联系管理员。");
      return;
    }
    try {
      if (this.#runner === undefined) throw new Error("the runner is not wired on this server");
      const task = await this.#runner.createFromChat(
        org,
        member.id,
        command.repo,
        command.prompt,
        command.submit,
      );
      await this.#audit.record(org, `wecom:${member.login}`, {
        tool: "runner",
        target: command.repo,
        decision: "created",
        detail: `task ${task.id} from wecom`,
      });
      void this.notifyUser(
        userId,
        `已创建无人值守任务 ${task.id}，可在控制面「无人值守」页查看进展。`,
      );
    } catch (error) {
      void this.notifyUser(userId, `创建失败：${(error as Error).message}`);
    }
  }

  /** Sends the approval card to the assignee, or every administrator when unassigned; best effort. */
  requested(approval: OrgApproval): void {
    void (async () => {
      const org = this.#db.defaultOrg;
      const recipients = await this.#db.within(org, async (db) => {
        const rows =
          approval.assignee === undefined
            ? await db
                .select({ wecomUserId: users.wecomUserId })
                .from(users)
                .where(sql`role = 'admin' and status = 'active' and wecom_user_id is not null`)
            : await db
                .select({ wecomUserId: users.wecomUserId })
                .from(users)
                .where(
                  sql`login = ${approval.assignee} and status = 'active' and wecom_user_id is not null`,
                );
        return rows
          .map((row) => row.wecomUserId)
          .filter((id): id is string => typeof id === "string");
      });
      if (recipients.length === 0) return;
      const token = await this.#accessToken();
      await this.#fetch(
        `${this.#base}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            touser: recipients.join("|"),
            msgtype: "template_card",
            agentid: Number(this.#config.agentId),
            template_card: {
              card_type: "button_interaction",
              main_title: {
                title: "Kaelvik 审批请求",
                desc: `${approval.requester}：${approval.summary}`,
              },
              sub_title_text: `目标：${approval.target}`,
              task_id: approval.id,
              button_list: [
                { text: "批准", style: 1, key: `approved:${approval.id}` },
                { text: "驳回", style: 2, key: `denied:${approval.id}` },
              ],
            },
          }),
          signal: AbortSignal.timeout(10_000),
        },
      );
    })().catch(() => undefined);
  }

  async #memberByWecom(org: string, userId: string) {
    return this.#db.within(org, async (db) => {
      const [row] = await db.select().from(users).where(eq(users.wecomUserId, userId));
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

  /** A one-way notice to one member, best effort. */
  async notifyUser(toUser: string, text: string): Promise<void> {
    const token = await this.#accessToken();
    await this.#fetch(
      `${this.#base}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          touser: toUser,
          msgtype: "text",
          agentid: Number(this.#config.agentId),
          text: { content: text },
        }),
        signal: AbortSignal.timeout(10_000),
      },
    ).catch(() => undefined);
  }

  /** Replaces the card with the decision outcome, using the one-shot ResponseCode. */
  async #replaceCard(
    responseCode: string,
    approval: OrgApproval,
    decision: "approved" | "denied",
    decider: string,
    userids: string[],
  ): Promise<void> {
    await this.#replaceCardText(
      responseCode,
      `${approval.requester} 的请求：${approval.summary}\n\n${decider} 已${decision === "approved" ? "批准" : "驳回"}（在企业微信中）`,
      decision === "approved" ? "已批准" : "已驳回",
      userids,
    );
  }

  async #replaceCardText(
    responseCode: string,
    text: string,
    title = "Kaelvik 审批",
    userids: string[] = [],
  ): Promise<void> {
    if (responseCode === "") return;
    const token = await this.#accessToken();
    await this.#fetch(
      `${this.#base}/cgi-bin/message/update_template_card?access_token=${encodeURIComponent(token)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          response_code: responseCode,
          agentid: Number(this.#config.agentId),
          ...(userids.length === 0 ? {} : { userids: userids.filter((u) => u !== "") }),
          template_card: {
            card_type: "text_notice",
            main_title: { title, desc: text },
          },
        }),
        signal: AbortSignal.timeout(10_000),
      },
    ).catch(() => undefined);
  }
}
