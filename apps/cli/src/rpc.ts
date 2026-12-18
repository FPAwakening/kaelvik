import { randomUUID } from "node:crypto";
import type { ApprovalAnswer, ApprovalRequest } from "@kaelvik/agent-runtime";

export type RpcId = string | number;
export type ApprovalSettle = (answer: ApprovalAnswer) => void;

/** Everything the JSON-RPC channel remembers while the process runs. */
export interface RpcState {
  /** Pending RPC approval prompts, keyed by the id the client answers. */
  approvals: Map<string, ApprovalSettle>;
  /** RPC input that arrived before the process finished its asynchronous setup. */
  backlog: string[];
  accepting: boolean;
  inputClosed: boolean;
  finish: (() => void) | undefined;
  current:
    | {
        id: string;
        controller: AbortController;
        done: Promise<void>;
      }
    | undefined;
}

export function createRpcState(): RpcState {
  return {
    approvals: new Map<string, ApprovalSettle>(),
    backlog: [],
    accepting: false,
    inputClosed: false,
    finish: undefined,
    current: undefined,
  };
}

export function clearRpcRun(state: RpcState, id: string): void {
  if (state.current?.id === id) state.current = undefined;
}

function rpcWrite(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

export function rpcRespond(id: RpcId, result: unknown): void {
  rpcWrite({ jsonrpc: "2.0", id, result });
}

export function rpcError(id: RpcId | null, code: number, message: string, data?: unknown): void {
  rpcWrite({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });
}

export function rpcApplicationError(id: RpcId, code: string, message: string): void {
  rpcError(id, -32000, message, { code });
}

export function rpcNotify(method: string, params: unknown): void {
  rpcWrite({ jsonrpc: "2.0", method, params });
}

/** Answers a request for permission over the RPC channel instead of the human input queue. */
export function rpcApprove(
  state: RpcState,
  isAuto: () => boolean,
  request: ApprovalRequest,
  signal: AbortSignal,
): Promise<ApprovalAnswer> {
  // Outside content that just entered the conversation asks for the person,
  // whatever the approval mode: auto never covers what it tainted.
  if (
    isAuto() &&
    request.confined &&
    request.tool !== "git_submit" &&
    request.forced !== true &&
    request.untrusted === undefined
  ) {
    return Promise.resolve(true);
  }
  const id = randomUUID();
  return new Promise((resolve) => {
    const settle: ApprovalSettle = (answer) => {
      if (!state.approvals.delete(id)) return;
      resolve(answer);
    };
    state.approvals.set(id, settle);
    signal.addEventListener("abort", () => settle(false), { once: true });
    rpcNotify("approval/request", { id, request });
  });
}
