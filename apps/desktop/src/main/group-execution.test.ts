import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  groupExecutionStatus,
  groupExecutionTarget,
  startGroupExecution,
  verifyGroupReview,
} from "./group-execution.js";
import type { Host } from "./host.js";
import { getMeetingTaskStatus, startMeetingExecution } from "./meeting-execution.js";
import { git } from "./worktrees.js";

vi.mock("./context.js", () => ({
  ctx: () => ({ workspace: "project" }),
  runForProject: (_project: string, fn: () => unknown) => fn(),
}));
vi.mock("./meeting-model.js", () => ({
  meetingCatalog: () => ({ models: [{ id: "model1", name: "Model 1" }], writable: true }),
  meetingGuard: () => ({ mask: (text: string) => text.replaceAll("secret", "[redacted]") }),
}));
vi.mock("./meeting-execution.js", () => ({
  MeetingExecutionError: Error,
  abortMeetingExecution: vi.fn(),
  getMeetingTaskStatus: vi.fn(),
  startMeetingExecution: vi.fn(),
}));
vi.mock("./worktrees.js", () => ({ git: vi.fn() }));
vi.mock("./i18n.js", () => ({ t: (key: string) => key }));

const profile = { id: "model1", baseUrl: "https://example.invalid", apiKey: "secret" };
const policy = { version: 1, managed: false };
const marks = new Map();
const host = {
  account: { user: { id: "user" } },
  serverAtStart: { url: "", policyKey: "" },
  settings: { byId: () => profile },
  info: () => ({ viaGateway: false }),
  policy: () => policy,
  storing: () => true,
  approval: () => "ask",
  marks: {
    bindGroupExecution: async (id: string, mode: string, target: unknown) => {
      marks.set(id, { groupExecution: { mode, target } });
    },
    all: async () => Object.fromEntries(marks),
    bindGroupReview: async (id: string, hash: string) => {
      marks.get(id).groupExecution.reviewHash = hash;
    },
  },
  worktrees: { of: async () => ({ workspace: "project" }), diff: async () => ({ patch }) },
} as unknown as Host;
let clean = true;
let patch = "test";
let head = "baseline";
const inspect = () => groupExecutionTarget(host, "project", "execute", "model1");
beforeEach(() => {
  vi.resetAllMocks();
  policy.version = 1;
  policy.managed = false;
  profile.baseUrl = "https://example.invalid";
  clean = true;
  patch = "test";
  head = "baseline";
  marks.clear();
  vi.mocked(git).mockImplementation(async (_root, args) =>
    args[0] === "status"
      ? clean
        ? ""
        : " M sample"
      : args.includes("HEAD") && args.includes("--abbrev-ref")
        ? "main"
        : head,
  );
});
describe("group task execution", () => {
  it("fails closed for dirty baselines, absent models and unmanaged merge restrictions", async () => {
    expect((await inspect()).available).toBe(true);
    clean = false;
    expect((await inspect()).available).toBe(false);
    expect((await groupExecutionTarget(host, "project", "read", "model1")).available).toBe(true);
    clean = true;
    policy.managed = true;
    expect((await inspect()).available).toBe(false);
    expect((await groupExecutionTarget(host, "project", "read", "missing")).available).toBe(false);
  });
  it("does not start a task after policy, endpoint, or branch base changed", async () => {
    const target = await inspect();
    const request = {
      project: "project",
      sessionId: "session",
      taskId: "task",
      text: "secret",
      mode: "execute" as const,
      target,
    };
    policy.version++;
    await expect(startGroupExecution(host, request, vi.fn())).rejects.toThrow("meeting.stale");
    policy.version--;
    profile.baseUrl = "https://changed.invalid";
    await expect(startGroupExecution(host, request, vi.fn())).rejects.toThrow("meeting.stale");
    profile.baseUrl = "https://example.invalid";
    head = "changed";
    await expect(startGroupExecution(host, request, vi.fn())).rejects.toThrow("meeting.stale");
    expect(startMeetingExecution).not.toHaveBeenCalled();
  });
  it("uses the approved model and the reserved native session; passes masked result for review", async () => {
    const target = await inspect();
    vi.mocked(startMeetingExecution).mockImplementation(async (_host, request, done, check) => {
      await check?.();
      if (!request.sessionId) throw new Error("missing session");
      await done({ sessionId: request.sessionId, status: "done", result: "secret" });
      return { sessionId: request.sessionId };
    });
    const done = vi.fn();
    await expect(
      startGroupExecution(
        host,
        {
          project: "project",
          mode: "execute",
          sessionId: "session",
          taskId: "task",
          text: "secret",
          target,
        },
        done,
      ),
    ).resolves.toEqual({ sessionId: "session" });
    expect(startMeetingExecution).toHaveBeenCalledWith(
      host,
      expect.objectContaining({
        sessionId: "session",
        taskId: "task",
        modelId: "model1",
        branch: true,
        group: true,
        text: "[redacted]",
      }),
      expect.any(Function),
      expect.any(Function),
    );
    expect(done).toHaveBeenCalledWith({
      sessionId: "session",
      status: "review",
      result: "[redacted]",
    });
    await expect(verifyGroupReview(host, "project", "session")).resolves.toBe(true);
    patch = "changed";
    await expect(verifyGroupReview(host, "project", "session")).rejects.toThrow("meeting.stale");
    patch = "test";
    head = "changed";
    await expect(verifyGroupReview(host, "project", "session")).rejects.toThrow("meeting.stale");
    vi.mocked(getMeetingTaskStatus).mockResolvedValue({
      sessionId: "session",
      status: "done",
      result: "secret",
    });
    await expect(
      groupExecutionStatus(host, "project", "session", {
        id: "task",
        status: "unknown",
        mode: "execute",
      }),
    ).resolves.toEqual({ sessionId: "session", status: "review", result: "[redacted]" });
  });
});
