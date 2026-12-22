import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, emptyUsage, type Message, type ToolGateway } from "@kaelvik/engine";
import { app } from "electron";
import { describe, expect, it, vi } from "vitest";
import { type Conversation, newContext, runIn } from "./context.js";
import type { Host } from "./host.js";
import {
  type ExecutionUpdate,
  getMeetingTaskStatus,
  startMeetingExecution,
} from "./meeting-execution.js";
import { MeetingRecords } from "./meeting-records.js";
import { hasMeetingPlan, runMeetingChild } from "./meeting-turn.js";

vi.mock("electron", () => ({
  ipcMain: {},
  app: { getPath: vi.fn() },
  safeStorage: { decryptString: (data: Buffer) => data.toString("utf8") },
}));

const input = { project: "P", mode: "read" as const, branch: false, taskId: "A", text: "核查字段" };
const interrupted = { id: input.taskId, status: "unknown", mode: "write" } as const;
const firstMessage = { role: "user" as const, content: input.text, meetingTask: input.taskId };
const answer: Message = {
  role: "assistant",
  stopReason: "end",
  content: [{ type: "text", text: "核查结果" }],
  usage: emptyUsage(),
};

function mockHost(overrides: Partial<Host> = {}) {
  const here = newContext();
  here.workspace = input.project;
  const c = {
    id: "session-1",
    project: input.project,
    flow: { mode: "agent" },
    history: [],
    boot: Promise.resolve(),
    writes: Promise.resolve(),
    core: { hostTools: vi.fn(async (names: string[]) => names) },
  } as unknown as Conversation;
  const host = {
    storing: () => true,
    serially: async <T>(action: () => Promise<T>) => action(),
    model: () => ({}),
    policy: () => ({}),
    live: new Map([[c.id, c]]),
    marks: { all: vi.fn(async () => ({})) },
    applyFlow: vi.fn(async () => undefined),
    subagentPrefs: { value: { writable: true, max: 3 } },
    subagentTrees: { list: vi.fn(async () => []) },
    worktrees: { create: vi.fn(async () => ({ path: "copy" })), remove: vi.fn() },
    createConversation: vi.fn(async () => c),
    readConversation: vi.fn<Host["readConversation"]>(),
    retire: vi.fn(async () => undefined),
    send: vi.fn<Host["send"]>(async (_, __, ___, turn) => {
      if (turn)
        turn.end = {
          type: "run_end",
          reason: "completed",
          messages: [answer],
          usage: emptyUsage(),
        };
    }),
    ...overrides,
  } as unknown as Host;
  return { host, c, here };
}

async function run(
  tools: ToolGateway,
  mode: "read" | "write",
  signal = new AbortController().signal,
) {
  const events: AgentEvent[] = [];
  for await (const event of runMeetingChild(
    mode,
    input.text,
    [{ role: "user", content: input.text }],
    tools,
    signal,
  ))
    events.push(event);
  return events;
}

describe("delegated meeting turns", () => {
  it.each([
    ["read", "explore"],
    ["write", "delegate"],
  ] as const)("routes a %s request to one authorized child", async (mode, name) => {
    const invoke = vi.fn(async () => ({ content: "核查结果", isError: false }));
    const events = await run(
      { list: async () => [{ name, description: "", parameters: {}, deferred: true }], invoke },
      mode,
    );
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name, arguments: expect.objectContaining({ task: input.text }) }),
      expect.any(AbortSignal),
    );
    expect(events.at(-1)).toMatchObject({
      type: "run_end",
      reason: "completed",
      messages: [
        { role: "user", content: input.text },
        { role: "assistant", content: [{ type: "tool_call", name }] },
        { role: "tool", content: "核查结果", toolName: name },
        answer,
      ],
    });
  });
  it("refuses unavailable delegation without falling back to an agent turn", async () => {
    const invoke = vi.fn();
    expect((await run({ list: async () => [], invoke }, "write")).at(-1)).toMatchObject({
      type: "run_end",
      reason: "error",
    });
    expect(invoke).not.toHaveBeenCalled();
  });
  it("masks the synthetic assistant call and reply for later turns", async () => {
    const secret = randomUUID();
    const task = `password = "${secret}"`;
    const invoke = vi.fn(async () => ({ content: task, isError: false }));
    const events: AgentEvent[] = [];
    const tools = {
      list: async () => [{ name: "explore", description: "", parameters: {} }],
      invoke,
    };
    for await (const event of runMeetingChild(
      "read",
      task,
      [],
      tools,
      new AbortController().signal,
    ))
      events.push(event);
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ arguments: { task } }),
      expect.any(AbortSignal),
    );
    const end = events.at(-1);
    if (end?.type !== "run_end") throw new Error("Missing run_end");
    const assistant = end.messages.filter((m) => m.role === "assistant");
    expect(assistant).toHaveLength(2);
    expect(JSON.stringify(assistant)).not.toContain(secret);
  });
  it("does not pass partial, denied or cancelled work off as an answer", async () => {
    const list = async () => [{ name: "explore", description: "", parameters: {} }];
    const invoke = vi.fn(async () => ({
      content: "still checking",
      isError: false,
      details: { subagent: { incomplete: true } },
    }));
    expect((await run({ list, invoke }, "read", AbortSignal.abort())).at(-1)).toMatchObject({
      reason: "aborted",
    });
    expect(invoke).not.toHaveBeenCalled();
    expect((await run({ list, invoke }, "read")).at(-1)).toMatchObject({
      reason: "error",
      error: "still checking",
    });
    expect(
      (
        await run(
          {
            list,
            invoke: async () => {
              throw new Error("denied");
            },
          },
          "read",
        )
      ).at(-1),
    ).toMatchObject({ reason: "error", error: "denied" });
  });
});

describe("meeting dispatch", () => {
  it("allows deletion of old interrupted tasks without a saved session id", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kaelvik-meeting-"));
    try {
      vi.mocked(app.getPath).mockReturnValue(dir);
      const records = new MeetingRecords("scope");
      const id = randomUUID();
      const meeting = {
        id,
        revision: 1,
        status: "finished",
        tasks: [{ status: "running" }, { status: "unknown" }],
      };
      await mkdir(records.directory, { recursive: true });
      await writeFile(
        join(records.directory, `${id}.bin`),
        JSON.stringify({ scope: records.scope, meeting }),
      );
      const [restored] = await records.list();
      if (!restored) throw new Error("Missing meeting");
      expect(restored.tasks.map((task) => task.status)).toEqual(["failed", "failed"]);
      await records.remove(id, restored.revision);
      expect(await records.list()).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it.each([true, false])(
    "uses the reserved session id for a new conversation (branch=%s)",
    async (branch) => {
      const { host, c, here } = mockHost();
      host.live.clear();
      const sessionId = randomUUID();
      c.id = sessionId;
      const request = { ...input, branch, mode: "execute" as const, sessionId };
      await expect(
        runIn(here, () => startMeetingExecution(host, request, vi.fn())),
      ).resolves.toEqual({ sessionId });
      if (branch) expect(host.worktrees.create).toHaveBeenCalledWith("P", sessionId);
      else
        expect(host.createConversation).toHaveBeenCalledWith(
          expect.objectContaining({ id: sessionId, workspace: "P", messages: [] }),
          undefined,
          undefined,
          "P",
        );
    },
  );
  it("aborts before sending if the account changes while booting", async () => {
    const { host, c, here } = mockHost();
    const scope = vi
      .fn()
      .mockImplementationOnce(() => undefined)
      .mockImplementation(() => {
        throw new Error("changed account");
      });
    await expect(
      runIn(here, () => startMeetingExecution(host, input, vi.fn(), scope)),
    ).rejects.toThrow("changed account");
    expect(host.retire).toHaveBeenCalledWith(c);
    expect(host.send).not.toHaveBeenCalled();
  });
  it("preserves the visible conversation, gates the child and returns the linked report", async () => {
    const { host, c, here } = mockHost();
    const onScreen = { id: "other" } as Conversation;
    here.active = onScreen;
    const done = vi.fn();
    await expect(runIn(here, () => startMeetingExecution(host, input, done))).resolves.toEqual({
      sessionId: c.id,
    });
    expect(here.active).toBe(onScreen);
    expect(c.core.hostTools).toHaveBeenCalledWith(["explore"], true);
    expect(host.send).toHaveBeenCalledWith(
      c,
      input.text,
      [],
      expect.objectContaining({ mode: "read" }),
    );
    await vi.waitFor(() =>
      expect(done).toHaveBeenCalledWith({ sessionId: c.id, status: "done", result: "核查结果" }),
    );
  });
  it("keeps a plan read-only through the send and when restored, without altering approved follow-ups", async () => {
    const { host, here, c } = mockHost();
    await runIn(here, () =>
      startMeetingExecution(host, { ...input, mode: "plan", branch: true }, vi.fn()),
    );
    expect(host.worktrees.create).toHaveBeenCalledWith("P", expect.any(String));
    expect(host.createConversation).toHaveBeenCalledWith(
      undefined,
      { path: "copy" },
      undefined,
      "P",
    );
    expect(host.applyFlow).toHaveBeenCalledWith(c);
    expect(c.flow.mode).toBe("plan");
    const first = { role: "user" as const, content: input.text, meetingPlan: true };
    expect(hasMeetingPlan([first, answer])).toBe(true);
    expect(hasMeetingPlan([first, answer, { role: "user", content: "go" }])).toBe(false);
  });
  it("does not launch in another project or under disallowed permissions", async () => {
    const { host, c, here } = mockHost();
    await expect(
      runIn(here, () => startMeetingExecution(host, { ...input, project: "other" }, vi.fn())),
    ).rejects.toThrow("所属项目");
    expect(host.createConversation).not.toHaveBeenCalled();
    vi.mocked(c.core.hostTools).mockResolvedValue([]);
    await expect(runIn(here, () => startMeetingExecution(host, input, vi.fn()))).rejects.toThrow(
      "策略",
    );
    expect(host.retire).toHaveBeenCalledWith(c);
    expect(host.send).not.toHaveBeenCalled();
  });
  it("reports unverified work as awaiting review and never claims a passing check", async () => {
    const { host, c, here } = mockHost();
    vi.mocked(host.subagentTrees.list).mockResolvedValue([
      { manualReview: true, workspace: "P", report: "done" } as never,
    ]);
    const updates: ExecutionUpdate[] = [];
    await runIn(here, () =>
      startMeetingExecution(host, { ...input, mode: "write" }, (update) => updates.push(update)),
    );
    await vi.waitFor(() =>
      expect(updates[0]).toMatchObject({
        status: "review",
        result: expect.stringContaining("未验证"),
      }),
    );
    await expect(runIn(here, () => getMeetingTaskStatus(host, "P", c.id))).resolves.toMatchObject({
      status: "review",
    });
  });
  it("recovers the original turn across a long stored session without running another turn", async () => {
    const { host, here, c } = mockHost();
    host.live.clear();
    here.gateway = {} as Conversation["core"];
    vi.mocked(host.readConversation).mockResolvedValue({
      id: c.id,
      workspace: "P",
      title: "test",
      createdAt: 0,
      updatedAt: 0,
      messages: [
        firstMessage,
        ...Array<Message>(150).fill({
          role: "tool",
          toolName: "file_read",
          toolCallId: "1",
          content: "",
          isError: false,
        }),
        answer,
        { role: "user", content: "follow-up" },
        {
          role: "tool",
          toolName: "delegate",
          toolCallId: "2",
          content: "later",
          isError: false,
          details: { subagent: { files: ["later"] } },
        },
      ],
    });
    await expect(
      runIn(here, () => getMeetingTaskStatus(host, "other", c.id, interrupted)),
    ).resolves.toBeUndefined();
    expect(host.readConversation).not.toHaveBeenCalled();
    await expect(
      runIn(here, () => getMeetingTaskStatus(host, "P", c.id, interrupted)),
    ).resolves.toEqual({
      sessionId: c.id,
      status: "done",
      result: "核查结果",
    });
    expect(host.send).not.toHaveBeenCalled();
  });
  it("waits for missing history and never accepts another task's answer", async () => {
    const { host, here, c } = mockHost();
    c.history = [answer];
    c.missing = 1;
    c.startRest = () => {
      c.full = Promise.resolve().then(() => {
        c.history.unshift(firstMessage);
        c.missing = 0;
      });
    };
    const status = (id: string) =>
      runIn(here, () => getMeetingTaskStatus(host, "P", c.id, { ...interrupted, id }));
    await expect(status("B")).resolves.toBeUndefined();
    await expect(status("A")).resolves.toMatchObject({ status: "done" });
  });
  it("marks confirmed interrupted work failed, preserving work awaiting review", async () => {
    const { host, c, here } = mockHost();
    c.history = [firstMessage];
    const status = () => runIn(here, () => getMeetingTaskStatus(host, "P", c.id, interrupted));
    vi.mocked(host.subagentTrees.list).mockResolvedValueOnce([
      { manualReview: true, workspace: "P" } as never,
    ]);
    await expect(status()).resolves.toMatchObject({ status: "review" });
    await expect(status()).resolves.toMatchObject({ status: "failed" });
    expect(host.send).not.toHaveBeenCalled();
  });
  it("only fails an absent session after restart if the project index confirms its absence", async () => {
    const { host, c, here } = mockHost();
    host.live.clear();
    const listSessions = vi
      .fn()
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce([{ id: c.id }])
      .mockResolvedValue([]);
    here.gateway = { listSessions } as unknown as Conversation["core"];
    const status = () => runIn(here, () => getMeetingTaskStatus(host, "P", c.id, interrupted));
    await expect(status()).resolves.toBeUndefined();
    await expect(status()).resolves.toBeUndefined();
    await expect(status()).resolves.toMatchObject({ status: "failed" });
    expect(host.send).not.toHaveBeenCalled();
  });
  it("distinguishes an explicit merge from discard and a lost worktree", async () => {
    const { host, here, c } = mockHost();
    const first = { role: "user" as const, content: input.text, meetingTask: "A" };
    c.history = [
      first,
      {
        role: "tool",
        toolCallId: "1",
        toolName: "delegate",
        content: "ok",
        isError: false,
        details: { subagent: { files: [{ path: "a" }] } },
      },
      answer,
    ];
    const status = () => runIn(here, () => getMeetingTaskStatus(host, "P", c.id));
    await expect(status()).resolves.toBeUndefined();
    await expect(
      runIn(here, () => getMeetingTaskStatus(host, "P", c.id, { ...interrupted, mode: "execute" })),
    ).resolves.toMatchObject({ status: "done" });
    vi.mocked(host.marks.all).mockResolvedValue({ [c.id]: { meetingReview: "discarded" } });
    await expect(status()).resolves.toMatchObject({ status: "failed" });
    vi.mocked(host.marks.all).mockResolvedValue({ [c.id]: { meetingReview: "merged" } });
    await expect(status()).resolves.toMatchObject({ status: "done" });
  });
});
