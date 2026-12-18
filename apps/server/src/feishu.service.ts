import { timingSafeEqual } from "node:crypto";
import type { OrgApproval } from "@kaelvik/protocol";
import { eq, sql } from "drizzle-orm";
import { ApprovalError, type ApprovalsService } from "./approvals.service.js";
import type { AuditService } from "./audit.service.js";
import type { Database } from "./database.js";
import {
  decryptFeishuEvent,
  feishuSignature,
  freshFeishuTimestamp,
  verifyFeishuSignature,
} from "./feishu-signing.js";
import { parseRunCommand } from "./im-command.js";
import { users } from "./schema.js";

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  verificationToken: string;
  chatId: string;
  /**
   * The encryption strategy's key, when the application has one. With it
   * every callback is signed and its body encrypted, and both are verified —
   * the plain verification token alone never authenticates anything again.
   */
  encryptKey?: string | undefined;
  /** Test seam; production uses the real fetch. */
  fetch?: typeof fetch;
  /** Test seam for the API host, so tests can aim at a fake. */
  apiBase?: string;
}

/** What the message commands need of the unattended runner (ADR 0015). */
export interface FeishuRunner {
  /** Creates a task for a member named by a chat channel; the runner checks what they may do. */
  createFromChat(
    org: string,
    userId: string,
    repo: string,
    prompt: string,
    submit?: { base: string; title: string },
  ): Promise<{ id: string }>;
}

/**
 * Interactive approval cards through a Feishu application (ADR 0014). Sending
 * is best effort like the webhook notices; deciding through a card click is
 * held to exactly the approval service's rules — routing may reach an active
 * assignee, but direct decisions still need administrator or maintainer authority.
 */
export class FeishuService {
  readonly #config: FeishuConfig;
  readonly #db: Database;
  readonly #approvals: ApprovalsService;
  readonly #audit: AuditService;
  readonly #fetch: typeof fetch;
  readonly #base: string;
  #token: { value: string; expiresAt: number } | undefined;

  constructor(
    config: FeishuConfig,
    db: Database,
    approvals: ApprovalsService,
    audit: AuditService,
  ) {
    this.#config = config;
    this.#db = db;
    this.#approvals = approvals;
    this.#audit = audit;
    this.#fetch = config.fetch ?? fetch;
    this.#base = config.apiBase ?? "https://open.feishu.cn";
  }

  /** The application's tenant token, cached until two minutes before it dies. */
  async #tenantToken(): Promise<string> {
    if (this.#token !== undefined && this.#token.expiresAt > Date.now()) return this.#token.value;
    const response = await this.#fetch(
      `${this.#base}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ app_id: this.#config.appId, app_secret: this.#config.appSecret }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    const body = (await response.json()) as {
      code?: number;
      tenant_access_token?: string;
      expire?: number;
    };
    if (body.code !== 0 || typeof body.tenant_access_token !== "string") {
      throw new Error("feishu refused the application credentials");
    }
    this.#token = {
      value: body.tenant_access_token,
      expiresAt: Date.now() + Math.max(60, (body.expire ?? 7200) - 120) * 1000,
    };
    return this.#token.value;
  }

  /** The interactive card for one open request; only ids and the summary leave the server. */
  card(approval: OrgApproval): Record<string, unknown> {
    const button = (text: string, decision: "approved" | "denied", type: "primary" | "danger") => ({
      tag: "button",
      text: { tag: "plain_text", content: text },
      type,
      behaviors: [{ type: "callback", value: { a: approval.id, d: decision } }],
    });
    return {
      schema: "2.0",
      config: { update_multi: true },
      header: {
        title: { tag: "plain_text", content: "Kaelvik 审批请求" },
        template: "blue",
      },
      body: {
        elements: [
          {
            tag: "markdown",
            content: `**${approval.requester}** 请求审批：${approval.summary}
目标：${approval.target}`,
          },
          {
            tag: "action",
            actions: [button("批准", "approved", "primary"), button("驳回", "denied", "danger")],
          },
        ],
      },
    };
  }

  /** The card replacing the ask once it is decided: who decided what, and no more buttons. */
  resultCard(
    approval: OrgApproval,
    decision: "approved" | "denied",
    decider: string,
  ): Record<string, unknown> {
    return {
      schema: "2.0",
      config: { update_multi: true },
      header: {
        title: { tag: "plain_text", content: "Kaelvik 审批请求" },
        template: decision === "approved" ? "green" : "red",
      },
      body: {
        elements: [
          {
            tag: "markdown",
            content: `**${approval.requester}** 请求审批：${approval.summary}
目标：${approval.target}

**${decider}** 已${decision === "approved" ? "批准" : "驳回"}（在飞书中）`,
          },
        ],
      },
    };
  }

  /** Sends the card for a freshly requested approval; failure never blocks the ask. */
  requested(approval: OrgApproval): void {
    void (async () => {
      let receiveType = "chat_id";
      let receiveId = this.#config.chatId;
      const assignee = approval.assignee;
      if (assignee !== undefined) {
        const org = this.#db.defaultOrg;
        const member = await this.#db.within(org, async (db) => {
          const [row] = await db.select().from(users).where(eq(users.login, assignee));
          return row;
        });
        if (member === undefined || member.status !== "active" || member.feishuOpenId === null) {
          return;
        }
        receiveType = "open_id";
        receiveId = member.feishuOpenId;
      }
      const token = await this.#tenantToken();
      await this.#fetch(`${this.#base}/open-apis/im/v1/messages?receive_id_type=${receiveType}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          receive_id: receiveId,
          msg_type: "interactive",
          content: JSON.stringify(this.card(approval)),
        }),
        signal: AbortSignal.timeout(10_000),
      });
    })().catch(() => undefined);
  }

  /**
   * One callback post. Answers what the endpoint should return, or undefined
   * when the post is not for us (wrong token, wrong shape) and is dropped.
   */
  /** The verification token compared without leaking where it differs. */
  #tokenMatches(given: unknown): boolean {
    if (typeof given !== "string") return false;
    const a = Buffer.from(given, "utf8");
    const b = Buffer.from(this.#config.verificationToken, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async callback(
    given: unknown,
    headers: Record<string, unknown> = {},
    rawBody?: Buffer,
  ): Promise<{ status: number; body: Record<string, unknown> } | undefined> {
    let post: Record<string, unknown>;
    const key = this.#config.encryptKey;
    if (key !== undefined && key !== "") {
      // An application with an encryption strategy signs every push: the hex
      // SHA-256 of timestamp, nonce, key and the raw body, compared in
      // constant time; the signed timestamp also bounds replays.
      const timestamp = headers["x-lark-request-timestamp"];
      const nonce = headers["x-lark-request-nonce"];
      const signature = headers["x-lark-signature"];
      const signed =
        typeof timestamp === "string" &&
        typeof nonce === "string" &&
        typeof signature === "string" &&
        rawBody !== undefined &&
        verifyFeishuSignature(signature, feishuSignature(key, timestamp, nonce, rawBody)) &&
        freshFeishuTimestamp(timestamp, Date.now());
      const encrypted =
        typeof given === "object" && given !== null
          ? (given as Record<string, unknown>).encrypt
          : undefined;
      if (typeof encrypted !== "string") return undefined;
      const opened = decryptFeishuEvent(key, encrypted);
      if (opened === undefined) return undefined;
      const parsed = JSON.parse(opened) as Record<string, unknown>;
      // The platform does not sign the initial URL verification; everything
      // else must carry a good signature. A body encrypted for another key
      // never reaches this line at all.
      if (!signed && parsed.type !== "url_verification") return undefined;
      post = parsed;
    } else {
      if (typeof given !== "object" || given === null) return undefined;
      post = given as Record<string, unknown>;
    }

    // The endpoint verification handshake Feishu performs when the URL is registered.
    if (post.type === "url_verification") {
      if (!this.#tokenMatches(post.token)) return undefined;
      return { status: 200, body: { challenge: post.challenge } };
    }

    // Schema 2.0 callbacks prove themselves with the verification token in
    // header.token; a token anywhere else is not that proof.
    const header = post.header as { token?: unknown; event_type?: unknown } | undefined;
    if (header === undefined || !this.#tokenMatches(header.token)) return undefined;

    if (header.event_type === "im.message.receive_v1") {
      return await this.#message(post.event);
    }

    if (header.event_type !== "card.action.trigger") {
      return undefined;
    }
    const event = post.event as
      | {
          operator?: { open_id?: unknown };
          action?: { value?: unknown };
        }
      | undefined;
    const openId = event?.operator?.open_id;
    const value = event?.action?.value as { a?: unknown; d?: unknown } | undefined;
    if (
      typeof openId !== "string" ||
      typeof value?.a !== "string" ||
      (value.d !== "approved" && value.d !== "denied")
    ) {
      return undefined;
    }
    return await this.#decide(openId, value.a, value.d);
  }

  /** Maps the operator to a member and decides through the ordinary path. */
  async #decide(
    openId: string,
    approvalId: string,
    decision: "approved" | "denied",
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const toast = (content: string) => ({
      status: 200,
      body: { toast: { type: "info", content } },
    });
    const org = this.#db.defaultOrg;
    const member = await this.#db.within(org, async (db) => {
      const [row] = await db.select().from(users).where(eq(users.feishuOpenId, openId));
      return row;
    });
    if (member === undefined) {
      // The unknown operator is audited with their open_id, so an administrator
      // can register it on the member's record — that is the enrollment path.
      await this.#audit.record(org, "feishu", {
        tool: "approval",
        target: approvalId,
        decision: "refused",
        detail: `unregistered feishu open_id ${openId}`,
      });
      return toast("你的飞书身份尚未在 Kaelvik 登记，请联系管理员。");
    }
    if (member.status !== "active") {
      await this.#audit.record(org, `feishu:${member.login}`, {
        tool: "approval",
        target: approvalId,
        decision: "refused",
        detail: "card decisions need an active member",
      });
      return toast("只有启用成员可以在飞书里处理审批。");
    }
    try {
      const decided = await this.#approvals.decide(org, approvalId, { id: member.id }, decision);
      await this.#audit.record(org, `feishu:${member.login}`, {
        tool: "approval",
        target: `${decided.kind} ${decided.target}`,
        decision,
        detail: `asked by ${decided.requester}, decided in feishu`,
      });
      return {
        status: 200,
        body: {
          toast: { type: "success", content: decision === "approved" ? "已批准。" : "已驳回。" },
          card: { type: "raw", data: this.resultCard(decided, decision, member.login) },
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
        await this.#audit.record(org, `feishu:${member.login}`, {
          tool: "approval",
          target: approvalId,
          decision: "refused",
          detail: error.message,
        });
      }
      return toast("这个申请已不在待决状态，或不能由你决定。");
    }
  }

  /**
   * One chat message (ADR 0015): `run owner/repo what to do` spawns an
   * unattended task in the sender's name; anything else is ignored, because
   * the bot is not a chat assistant. Retried deliveries do not spawn twice.
   */
  async #message(
    event: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> } | undefined> {
    const given = event as
      | {
          sender?: { sender_id?: { open_id?: unknown } };
          message?: { message_id?: unknown; message_type?: unknown; content?: unknown };
        }
      | undefined;
    const openId = given?.sender?.sender_id?.open_id;
    const messageId = given?.message?.message_id;
    if (
      typeof openId !== "string" ||
      typeof messageId !== "string" ||
      given?.message?.message_type !== "text" ||
      typeof given.message.content !== "string"
    ) {
      return undefined;
    }
    let text: string;
    try {
      text = String((JSON.parse(given.message.content) as { text?: unknown }).text ?? "");
    } catch {
      return undefined;
    }
    // A mention of the bot arrives as a placeholder in the text; drop all of them.
    const command = parseRunCommand(text.replace(/@_user_\d+/g, "").trim());
    if (command === undefined) {
      // Not a command at all: stay silent rather than spamming the chat.
      return { status: 200, body: {} };
    }
    const org = this.#db.defaultOrg;
    const member = await this.#db.within(org, async (db) => {
      const [row] = await db.select().from(users).where(eq(users.feishuOpenId, openId));
      return row;
    });
    if (member === undefined || member.status !== "active") {
      await this.#audit.record(org, "feishu", {
        tool: "runner",
        target: command.repo,
        decision: "refused",
        detail: `run command from unregistered feishu open_id ${openId}`,
      });
      await this.#reply(messageId, "你的飞书身份尚未在 Kaelvik 登记为成员，请联系管理员。").catch(
        () => undefined,
      );
      return { status: 200, body: {} };
    }
    // Idempotency: the same message_id arriving again means a platform retry.
    // `on conflict do nothing` instead of catching the violation, because a
    // failed statement would abort the wrapping transaction in PostgreSQL.
    const fresh = await this.#db.within(org, async (db) => {
      const result = await db.execute(
        sql`insert into im_events (org_id, event_id) values (${org}, ${messageId}) on conflict do nothing`,
      );
      return Number((result as unknown as { rowCount?: number }).rowCount ?? 0) > 0;
    });
    if (!fresh) return { status: 200, body: {} };
    const { repo, prompt } = command;
    try {
      if (this.#runner === undefined) throw new Error("the runner is not wired on this server");
      const task = await this.#runner.createFromChat(org, member.id, repo, prompt, command.submit);
      await this.#audit.record(org, `feishu:${member.login}`, {
        tool: "runner",
        target: repo,
        decision: "created",
        detail: `task ${task.id} from feishu`,
      });
      await this.#reply(
        messageId,
        `已创建无人值守任务 ${task.id}（${repo}），可在控制面「无人值守」页查看进展。`,
      ).catch(() => undefined);
    } catch (error) {
      await this.#reply(messageId, `创建失败：${(error as Error).message}`).catch(() => undefined);
    }
    return { status: 200, body: {} };
  }

  /** Replies to one message; best effort, the task itself never depends on it. */
  async #reply(messageId: string, text: string): Promise<void> {
    const token = await this.#tenantToken();
    await this.#fetch(
      `${this.#base}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ msg_type: "text", content: JSON.stringify({ text }) }),
        signal: AbortSignal.timeout(10_000),
      },
    );
  }

  /** A one-way notice to one member, best effort: task results reach them where they asked. */
  async notifyUser(openId: string, text: string): Promise<void> {
    try {
      const token = await this.#tenantToken();
      await this.#fetch(`${this.#base}/open-apis/im/v1/messages?receive_id_type=open_id`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          receive_id: openId,
          msg_type: "text",
          content: JSON.stringify({ text }),
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      // A notice that does not land changes nothing about the task it reports.
    }
  }

  #runner: FeishuRunner | undefined;

  /** Late binding: the runner is constructed after this service in createApp. */
  bindRunner(runner: FeishuRunner): void {
    this.#runner = runner;
  }

  /** Registers or clears the operator id of one member; administrators use the members API. */
  static validOpenId(given: unknown): given is string {
    return typeof given === "string" && /^ou_[a-zA-Z0-9]+$/.test(given);
  }
}
