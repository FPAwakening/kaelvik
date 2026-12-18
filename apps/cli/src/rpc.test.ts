import type { ApprovalRequest } from "@kaelvik/agent-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRpcState, rpcApprove } from "./rpc.js";

const request = (extra: Partial<ApprovalRequest> = {}): ApprovalRequest =>
  ({
    tool: "shell_run",
    target: "echo hi",
    reason: "runs a command",
    confined: true,
    ...extra,
  }) as ApprovalRequest;

describe("rpcApprove", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lets a confined call through in auto mode without asking the client", async () => {
    const written = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const state = createRpcState();
    const answer = await rpcApprove(state, () => true, request(), new AbortController().signal);
    expect(answer).toBe(true);
    expect(state.approvals.size).toBe(0);
    expect(written).not.toHaveBeenCalled();
  });

  it("asks the client in auto mode once outside content has entered the conversation", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    const state = createRpcState();
    const pending = rpcApprove(
      state,
      () => true,
      request({ untrusted: "web page" }),
      new AbortController().signal,
    );
    expect(state.approvals.size).toBe(1);
    const asked = JSON.parse(lines[0] ?? "{}") as {
      method?: string;
      params?: { request?: { untrusted?: string } };
    };
    expect(asked.method).toBe("approval/request");
    expect(asked.params?.request?.untrusted).toBe("web page");
    // The client's answer is the one that stands.
    for (const settle of state.approvals.values()) settle(false);
    expect(await pending).toBe(false);
  });

  it("still asks for everything outside auto mode, and a stopped run refuses", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const state = createRpcState();
    const controller = new AbortController();
    const pending = rpcApprove(state, () => false, request(), controller.signal);
    expect(state.approvals.size).toBe(1);
    controller.abort();
    expect(await pending).toBe(false);
  });
});
