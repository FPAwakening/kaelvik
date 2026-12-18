import type { OrgApproval } from "@kaelvik/protocol";

export interface NotifyOptions {
  /** Where the organization's chat robot accepts messages. */
  webhookUrl: string;
  /**
   * The console's public address. When set, request notices carry a deep
   * link to the exact approval; the link names only its id, decides
   * nothing by itself, and the clicker still signs in as an administrator.
   */
  consoleUrl?: string | undefined;
  /** `generic` posts a JSON document; the others post that bot's text message shape. */
  kind: "generic" | "feishu" | "dingtalk" | "wecom";
  fetch?: typeof fetch;
}

/** What a notification endpoint is told. Approval details stay at this summary level. */
export interface Notice {
  event: "approval.requested" | "approval.decided";
  text: string;
  approval: Pick<
    OrgApproval,
    "id" | "kind" | "target" | "summary" | "status" | "requester" | "assignee"
  > & {
    decidedBy?: string;
  };
}

/** Outbound notices to the organization's chat tool. Delivery is best effort and never blocks the act itself. */
export class Notifier {
  readonly #options: NotifyOptions;
  readonly #fetch: typeof fetch;

  constructor(options: NotifyOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
  }

  requested(approval: OrgApproval): void {
    void this.send({
      event: "approval.requested",
      text: `【Kaelvik 审批】${approval.requester} 请求审批：${approval.summary}。${approval.assignee === undefined ? "" : `指派给 ${approval.assignee}。`}${this.#link(approval.id)}`,
      approval: {
        id: approval.id,
        kind: approval.kind,
        target: approval.target,
        summary: approval.summary,
        status: approval.status,
        requester: approval.requester,
        ...(approval.assignee === undefined ? {} : { assignee: approval.assignee }),
      },
    });
  }

  decided(approval: OrgApproval): void {
    const decision = approval.status === "approved" ? "批准" : "驳回";
    void this.send({
      event: "approval.decided",
      text: `【Kaelvik 审批】${approval.decidedBy ?? "管理员"} 已${decision} ${approval.requester} 的请求：${approval.summary}${approval.assignee === undefined ? "" : `（指派给 ${approval.assignee}）`}。`,
      approval: {
        id: approval.id,
        kind: approval.kind,
        target: approval.target,
        summary: approval.summary,
        status: approval.status,
        requester: approval.requester,
        ...(approval.assignee === undefined ? {} : { assignee: approval.assignee }),
        ...(approval.decidedBy === undefined ? {} : { decidedBy: approval.decidedBy }),
      },
    });
  }

  #link(id: string): string {
    if (this.#options.consoleUrl === undefined) return "请到控制面审批中心处理。";
    return `审批（需管理员登录）：${this.#options.consoleUrl}/admin/?focus=${id}`;
  }

  /** The body one chat bot API expects for this plain-text notice. */
  body(notice: Notice): Record<string, unknown> {
    switch (this.#options.kind) {
      case "feishu":
        return { msg_type: "text", content: { text: notice.text } };
      case "dingtalk":
      case "wecom":
        return { msgtype: "text", text: { content: notice.text } };
      case "generic":
        return notice as unknown as Record<string, unknown>;
    }
  }

  async send(notice: Notice): Promise<void> {
    await this.#fetch(this.#options.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(this.body(notice)),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }
}
