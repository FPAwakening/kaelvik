import { ModelError } from "@kaelvik/engine";
import { describe, expect, it, vi } from "vitest";
import type { Host } from "./host.js";
import { createMeeting, transition } from "./meeting-domain.js";
import { discuss, MeetingRetry, meetingCatalog, publicDraft } from "./meeting-model.js";

function setup() {
  const main = { id: "a", name: "A" };
  const review = { id: "b", name: "B" };
  const embedding = { id: "c", name: "C" };
  const info = {
    modelId: main.id,
    model: main.name,
    viaGateway: false,
    restricted: false,
    models: [main, review, embedding],
    contextTokens: 64000,
  };
  const role = { role: "maintainer" };
  const budgets = { dailyTokens: 10000, sessionTokens: 4000, sessionCost: 1 };
  const spend = { daily: { tokens: 0, cost: 0 }, conversation: { tokens: 0, cost: 0 } };
  const finish = vi.fn();
  const host = {
    info: () => info,
    policy: () => ({ project: role, dlp: { scope: "full", restore: false } }),
    subagentPrefs: { value: { writable: true } },
    settings: {
      assigned: () => embedding,
      profile: () => main,
      byId: () => review,
      dlp: { scope: "off" },
      budgets,
    },
    orgModel: () => ({ models: [{ ...review, contextTokens: 8 }] }),
    usageLedger: { budget: () => spend, track: () => finish },
  } as unknown as Host;
  const m = createMeeting({
    title: "付款",
    scene: "检查重复付款",
    material: 'password = "9271823618365"',
    rounds: 2,
    host: "a",
    budget: 20000,
    blind: true,
    seats: [main, review].map((v) => ({
      id: v.id,
      model: v.id,
      name: v.name,
      locked: false,
      output: "",
      duty: "检查",
    })),
  });
  transition(m, { type: "round" }, meetingCatalog(host));
  return { host, info, m, spend, role, finish };
}

describe("meeting model policy", () => {
  it("only previews answer text across partial JSON escapes and reasoning boundaries", () => {
    expect(publicDraft('{"kind":"提案", "text":"第一行\\n第二行\\u4e')).toBe("第一行\n第二行");
    expect(publicDraft('{"text":"引用\\"原话\\"","refs":[3]}')).toBe('引用"原话"');
    expect(publicDraft("<think>private")).toBe("");
    expect(publicDraft("<think>private</think> 正文")).toBe("正文");
    expect(publicDraft('{"tasks":[{"text":"后续工作"}],"summary":"纪要', true)).toBe("纪要");
    expect(publicDraft('## 结论\n#1 存疑\n```json\n{"tasks":[', true)).toBe("## 结论\n#1 存疑");
    expect(publicDraft('## 结论\n```json\n{"conclusion":"先', true)).toBe("## 结论");
    expect(publicDraft("改用申请号\n[revise: #")).toBe("改用申请号");
    expect(publicDraft("改用申请号\n[revise: #4]")).toBe("改用申请号");
    expect(publicDraft('{"text":"分行\n继续')).toBe("分行\n继续");
  });
  it("defers a parallel call until the first charge settles when a cost cap is set", async () => {
    const { host, m } = setup();
    const resolve = vi.fn();
    await expect(
      discuss(
        host,
        resolve,
        "P",
        m,
        "b",
        meetingCatalog(host),
        new AbortController().signal,
        undefined,
        { reserved: 30 },
      ),
    ).resolves.toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
    expect(m.calls).toBe(0);
  });
  it("keeps private thinking out of the live stream and reports missing final text", async () => {
    const { host, m } = setup();
    const stream = { seat: "b", text: "", thinking: false, started: Date.now() };
    const resolve = () => ({
      async *stream() {
        yield { type: "thinking_delta" as const, text: "private" };
        yield {
          type: "finish" as const,
          stopReason: "end" as const,
          content: [],
          usage: { inputTokens: 80, outputTokens: 2048, cachedInputTokens: 0 },
        };
      },
    });
    await expect(
      discuss(
        host,
        resolve,
        "P",
        m,
        "b",
        meetingCatalog(host),
        new AbortController().signal,
        stream,
      ),
    ).rejects.toThrow(/思考过程/);
    expect(stream).toMatchObject({ text: "", thinking: true });
    expect(m.tokens).toBe(2128);
  });
  it("marks only failures that another attempt can get past as worth retrying", async () => {
    const { host, m } = setup();
    const attempt = async (error: Error) => {
      const resolve = () => ({
        // biome-ignore lint/correctness/useYield: the request fails before any output
        async *stream() {
          throw error;
        },
      });
      const signal = new AbortController().signal;
      return await discuss(host, resolve, "P", m, "b", meetingCatalog(host), signal).then(
        () => undefined,
        (reason: unknown) => reason,
      );
    };
    const busy = await attempt(
      new ModelError("busy", { retryable: true, status: 429, retryAfterMs: 90_000 }),
    );
    expect(busy).toBeInstanceOf(MeetingRetry);
    expect(busy).toMatchObject({ delayMs: 30_000, message: expect.stringContaining("429") });
    const dropped = await attempt(new ModelError("dropped", { retryable: true }));
    expect(dropped).toBeInstanceOf(MeetingRetry);
    expect(dropped).toMatchObject({ delayMs: 2000 });
    const refused = await attempt(new ModelError("no", { retryable: false, status: 401 }));
    expect(refused).not.toBeInstanceOf(MeetingRetry);
    expect(refused).toMatchObject({ message: expect.stringContaining("401") });
    expect(m.calls).toBe(3);
  });
  it("keeps project and model permissions when deciding which seats can speak", () => {
    const { host, role, info } = setup();
    expect(meetingCatalog(host).models.map((m) => m.id)).toEqual(["a", "b"]);
    info.restricted = true;
    expect(meetingCatalog(host)).toMatchObject({ main: "", models: [], writable: false });
    info.viaGateway = true;
    role.role = "reader";
    expect(meetingCatalog(host)).toMatchObject({ main: "a", writable: false });
    role.role = "none";
    expect(meetingCatalog(host).models).toEqual([]);
  });

  it("checks daily and per-session caps and the selected gateway context before creating a client", async () => {
    const { host, info, m, spend } = setup();
    const resolve = vi.fn();
    const request = () =>
      discuss(host, resolve, "P", m, "b", meetingCatalog(host), new AbortController().signal);
    spend.daily.tokens = 9900;
    await expect(request()).rejects.toThrow();
    spend.daily.tokens = 0;
    spend.conversation.cost = 1;
    await expect(request()).rejects.toThrow();
    spend.conversation.cost = 0;
    spend.conversation.tokens = 3999;
    await expect(request()).rejects.toThrow();
    spend.conversation.tokens = 0;
    info.viaGateway = true;
    await expect(request()).rejects.toThrow();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("gives the minutes more room, and says when a cut reply ran out of the meeting's tokens", async () => {
    const { host, m } = setup();
    m.phase = "summary";
    const limits: number[] = [];
    const resolve = (_: unknown, _id: string, limit: number) => {
      limits.push(limit);
      return {
        async *stream() {
          yield { type: "text_delta" as const, text: "## 纪要" };
          yield {
            type: "finish" as const,
            stopReason: "length" as const,
            content: [],
            usage: { inputTokens: 10, outputTokens: limit, cachedInputTokens: 0 },
          };
        },
      };
    };
    const minutes = () =>
      discuss(host, resolve, "P", m, "host", meetingCatalog(host), new AbortController().signal);
    await expect(minutes()).rejects.toThrow(/剩余的用量/);
    (host.settings as { budgets?: unknown }).budgets = undefined;
    m.budget = 200000;
    m.tokens = 0;
    await expect(minutes()).rejects.toThrow(/最大输出/);
    expect(limits[0]).toBeLessThan(4000);
    expect(limits[1]).toBe(16384);
  });

  it("honors signed masking, sends no tools and records even a malformed model response", async () => {
    const { host, m, finish } = setup();
    let wire = "";
    const resolve = vi.fn(() => ({
      async *stream(request: unknown) {
        wire = JSON.stringify(request);
        yield { type: "text_delta" as const, text: "incomplete" };
      },
    }));
    await expect(
      discuss(host, resolve, "P", m, "b", meetingCatalog(host), new AbortController().signal),
    ).rejects.toThrow();
    expect(resolve).toHaveBeenCalledWith(undefined, "b", expect.any(Number));
    expect(JSON.parse(wire).tools).toEqual([]);
    expect(wire).not.toContain("9271823618365");
    expect(m.calls).toBe(1);
    expect(m.tokens).toBeGreaterThan(0);
    expect(finish).toHaveBeenCalledOnce();
  });
});
