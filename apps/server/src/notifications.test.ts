import { describe, expect, it } from "vitest";
import { type Notice, Notifier } from "./notifications.js";

const notice: Notice = {
  event: "approval.requested",
  text: "【Kaelvik 审批】dev 请求审批：提交 acme/app 供评审。",
  approval: {
    id: "id",
    kind: "submit",
    target: "acme/app",
    summary: "提交 acme/app 供评审",
    status: "pending",
    requester: "dev",
  },
};

describe("chat notifications", () => {
  it("uses each robot's text message shape, and the full document for a generic webhook", () => {
    expect(
      new Notifier({ webhookUrl: "https://chat.example", kind: "feishu" }).body(notice),
    ).toEqual({ msg_type: "text", content: { text: notice.text } });
    expect(
      new Notifier({ webhookUrl: "https://chat.example", kind: "dingtalk" }).body(notice),
    ).toEqual({ msgtype: "text", text: { content: notice.text } });
    expect(
      new Notifier({ webhookUrl: "https://chat.example", kind: "wecom" }).body(notice),
    ).toEqual({ msgtype: "text", text: { content: notice.text } });
    expect(
      new Notifier({ webhookUrl: "https://chat.example", kind: "generic" }).body(notice),
    ).toMatchObject({ event: "approval.requested", approval: { target: "acme/app" } });
  });

  it("carries the assignee through requested and decided webhook events", async () => {
    const sent: string[] = [];
    const capture = (async (_input: unknown, init?: RequestInit) => {
      sent.push(String(init?.body));
      return new Response("ok");
    }) as typeof fetch;
    const notifier = new Notifier({
      webhookUrl: "https://chat.example",
      kind: "generic",
      fetch: capture,
    });
    const approval = {
      ...notice.approval,
      assignee: "peer",
      expiresAt: 0,
      createdAt: 0,
    } as Parameters<Notifier["requested"]>[0];
    notifier.requested(approval);
    notifier.decided({ ...approval, status: "approved", decidedBy: "boss" });
    await new Promise((done) => setImmediate(done));
    expect(sent[0]).toContain("指派给 peer");
    expect(sent[0]).toContain('"assignee":"peer"');
    expect(sent[1]).toContain("指派给 peer");
    expect(sent[1]).toContain('"assignee":"peer"');
  });

  it("deep-links the exact approval when the console's address is known, without deciding anything", async () => {
    const sent: string[] = [];
    const capture = (async (_input: unknown, init?: RequestInit) => {
      sent.push(String(init?.body));
      return new Response("ok");
    }) as typeof fetch;
    const withConsole = new Notifier({
      webhookUrl: "https://chat.example",
      kind: "generic",
      consoleUrl: "https://kaelvik.example",
      fetch: capture,
    });
    const approval = {
      ...notice.approval,
      expiresAt: 0,
      createdAt: 0,
    } as Parameters<Notifier["requested"]>[0];
    withConsole.requested(approval);
    await new Promise((done) => setImmediate(done));
    expect(sent[0]).toContain("https://kaelvik.example/admin/?focus=id");

    const without = new Notifier({
      webhookUrl: "https://chat.example",
      kind: "generic",
      fetch: capture,
    });
    sent.length = 0;
    without.requested(approval);
    await new Promise((done) => setImmediate(done));
    expect(sent[0]).toContain("请到控制面审批中心处理");
  });
});
