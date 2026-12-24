import { randomUUID } from "node:crypto";
import { TOOL_NAMES } from "@kaelvik/protocol";
import type { HookEvent, HookInput } from "./hooks.js";

export const HOOK_EVENTS: readonly HookEvent[] = [
  "session_start",
  "prompt",
  "before_tool",
  "after_tool",
  "pre_compact",
  "subagent_stop",
  "stop",
];
const tools = new Set<string>(TOOL_NAMES);
export interface HookDebugInput {
  tool?: string;
  argumentKind?: string;
  argumentCount?: number;
  promptChars?: number;
  taskChars?: number;
  resultChars?: number;
  isError?: boolean;
}
export interface HookDebugTarget {
  event: HookEvent;
  hookId: string;
  source: "configured" | "market";
  input: HookDebugInput;
}
export interface HookDebugOutput {
  code: number;
  stdoutChars: number;
  stderrChars: number;
}
export type HookTraceStatus =
  | "waiting"
  | "running"
  | "passed"
  | "refused"
  | "failed"
  | "cancelled"
  | "timeout"
  | "replayed";
export interface HookDebugTrace extends HookDebugTarget {
  id: string;
  runId: string;
  status: HookTraceStatus;
  at: number;
  waitMs?: number;
  durationMs?: number;
  expiresAt?: number;
  output?: HookDebugOutput;
  replayOf?: string;
  replayStatus?: Exclude<HookTraceStatus, "waiting" | "running" | "replayed">;
}
export interface HookDebugState {
  allowed: boolean;
  attached: boolean;
  breakpoints: HookEvent[];
  traces: HookDebugTrace[];
}
export interface HookDebugScope {
  project: string;
  sessionId: string;
}
export interface HookDebugObserver {
  pauseSequence(): number;
  before(target: HookDebugTarget, signal?: AbortSignal): Promise<{ id?: string; proceed: boolean }>;
  after(
    id: string | undefined,
    status: "passed" | "refused" | "failed" | "cancelled" | "timeout",
    output: HookDebugOutput,
  ): void;
  finish(): void;
}

/** Keep only structure and bounded lengths, not argument keys, values, context, paths, or any command. */
export function describeHookInput(input: HookInput): HookDebugInput {
  const count = (text: string) => Math.min(text.length, 1_000_000);
  const args = input.arguments;
  const argumentKind =
    args === undefined
      ? undefined
      : args === null
        ? "null"
        : Array.isArray(args)
          ? "array"
          : typeof args;
  return {
    ...(input.tool === undefined
      ? {}
      : {
          tool: input.tool.startsWith("mcp__")
            ? "mcp"
            : tools.has(input.tool)
              ? input.tool
              : "unknown",
        }),
    ...(argumentKind === undefined ? {} : { argumentKind }),
    ...(Array.isArray(args)
      ? { argumentCount: Math.min(args.length, 1000) }
      : args !== null && typeof args === "object"
        ? { argumentCount: Math.min(Object.keys(args).length, 1000) }
        : {}),
    ...(input.prompt === undefined ? {} : { promptChars: count(input.prompt) }),
    ...(input.task === undefined ? {} : { taskChars: count(input.task) }),
    ...(input.result === undefined ? {} : { resultChars: count(input.result) }),
    ...(input.isError === undefined ? {} : { isError: input.isError }),
  };
}

type Terminal = "cancelled" | "timeout";
interface Pending {
  trace: HookDebugTrace;
  decide: (decision: "continue" | Terminal) => void;
}
interface Attached {
  breakpoints: HookEvent[];
  traces: HookDebugTrace[];
  pending: Map<string, Pending>;
}
const key = (scope: HookDebugScope) => JSON.stringify([scope.project, scope.sessionId]);

/** Ephemeral, explicitly attached observation; no capability to modify or execute a hook. */
export class HookDebugRegistry {
  #attached = new Map<string, Attached>();
  constructor(private readonly timeoutMs = 30_000) {}
  #view(attached: Attached | undefined, allowed: boolean): HookDebugState {
    return {
      allowed,
      attached: attached !== undefined,
      breakpoints: attached ? [...attached.breakpoints] : [],
      traces: attached ? structuredClone(attached.traces) : [],
    };
  }
  #trim(entry: Attached) {
    while (entry.traces.length > 150) {
      const removable = entry.traces.findIndex(
        (t) => t.status !== "waiting" && t.status !== "running",
      );
      if (removable === -1) break;
      entry.traces.splice(removable, 1);
    }
  }
  #discard(scope: HookDebugScope) {
    const entry = this.#attached.get(key(scope));
    this.#attached.delete(key(scope));
    for (const pending of entry?.pending.values() ?? []) pending.decide("cancelled");
  }
  state(scope: HookDebugScope, allowed: boolean): HookDebugState {
    if (!allowed) this.#discard(scope);
    return this.#view(this.#attached.get(key(scope)), allowed);
  }
  attach(scope: HookDebugScope, events: unknown, allowed: boolean): HookDebugState {
    if (!allowed) return this.state(scope, false);
    if (events === undefined) events = [];
    if (
      !Array.isArray(events) ||
      events.length > HOOK_EVENTS.length ||
      !events.every((event) => HOOK_EVENTS.includes(event))
    )
      return this.state(scope, true);
    const existing = this.#attached.get(key(scope));
    if (existing) existing.breakpoints = [...new Set(events as HookEvent[])];
    else if (this.#attached.size < 32)
      this.#attached.set(key(scope), {
        breakpoints: [...new Set(events as HookEvent[])],
        traces: [],
        pending: new Map(),
      });
    return this.state(scope, true);
  }
  detach(scope: HookDebugScope): HookDebugState {
    this.#discard(scope);
    return this.#view(undefined, true);
  }
  resume(
    scope: HookDebugScope,
    traceId: unknown,
    decision: "continue" | "cancel",
    allowed: boolean,
  ): HookDebugState {
    if (!allowed) return this.state(scope, false);
    const entry = this.#attached.get(key(scope));
    const pending = typeof traceId === "string" ? entry?.pending.get(traceId) : undefined;
    if (pending) pending.decide(decision === "continue" ? "continue" : "cancelled");
    return this.state(scope, true);
  }
  clear(scope: HookDebugScope, allowed: boolean): HookDebugState {
    if (!allowed) return this.state(scope, false);
    const entry = this.#attached.get(key(scope));
    if (entry)
      entry.traces = entry.traces.filter(
        (trace) => trace.status === "waiting" || trace.status === "running",
      );
    return this.state(scope, true);
  }
  replay(scope: HookDebugScope, traceId: unknown, allowed: boolean): HookDebugState {
    if (!allowed) return this.state(scope, false);
    const entry = this.#attached.get(key(scope));
    const previous = entry?.traces.find((trace) => trace.id === traceId);
    if (
      entry &&
      previous &&
      previous.status !== "waiting" &&
      previous.status !== "running" &&
      previous.status !== "replayed"
    ) {
      const { expiresAt: _expiry, ...old } = previous;
      entry.traces.push({
        ...structuredClone(old),
        id: randomUUID(),
        at: Date.now(),
        status: "replayed",
        replayOf: previous.id,
        replayStatus: previous.status,
      });
      this.#trim(entry);
    }
    return this.state(scope, true);
  }
  begin(
    scope: HookDebugScope,
    allowed: () => boolean | Promise<boolean>,
    abort: () => void,
  ): HookDebugObserver {
    const runId = randomUUID();
    const starts = new Map<string, number>();
    let finished = false;
    let pauses = 0;
    const authorized = async () => {
      try {
        return await allowed();
      } catch {
        return false;
      }
    };
    return {
      pauseSequence: () => pauses,
      before: async (target, signal) => {
        const entry = this.#attached.get(key(scope));
        if (!entry || finished) return { proceed: !signal?.aborted };
        const allowedNow = await authorized();
        if (this.#attached.get(key(scope)) !== entry) return { proceed: !signal?.aborted };
        if (!allowedNow) {
          this.#discard(scope);
          return { proceed: !signal?.aborted };
        }
        if (signal?.aborted) return { proceed: false };
        if (
          entry.traces.length >= 150 &&
          !entry.traces.some((t) => t.status !== "waiting" && t.status !== "running")
        ) {
          abort();
          return { proceed: false };
        }
        const trace: HookDebugTrace = {
          ...structuredClone(target),
          id: randomUUID(),
          runId,
          at: Date.now(),
          status: "running",
        };
        entry.traces.push(trace);
        this.#trim(entry);
        if (entry.breakpoints.includes(target.event)) {
          pauses++;
          trace.status = "waiting";
          trace.expiresAt = Date.now() + this.timeoutMs;
          const waitingAt = performance.now();
          const decision = await new Promise<"continue" | Terminal>((resolve) => {
            let settled = false;
            const decide = (decision: "continue" | Terminal) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              clearInterval(watch);
              signal?.removeEventListener("abort", cancel);
              entry.pending.delete(trace.id);
              if (decision === "continue" && Date.now() >= (trace.expiresAt ?? 0))
                decision = "timeout";
              trace.waitMs = Math.max(0, Math.round(performance.now() - waitingAt));
              delete trace.expiresAt;
              if (decision !== "continue") {
                trace.status = decision;
                abort();
              }
              resolve(decision);
            };
            const cancel = () => decide("cancelled");
            const timer = setTimeout(() => decide("timeout"), this.timeoutMs);
            let checking = false;
            const watch = setInterval(() => {
              if (checking || settled) return;
              checking = true;
              void authorized()
                .then((ok) => {
                  if (!ok && !settled) decide("cancelled");
                })
                .finally(() => {
                  checking = false;
                });
            }, 500);
            entry.pending.set(trace.id, { trace, decide });
            signal?.addEventListener("abort", cancel, { once: true });
            if (signal?.aborted) cancel();
          });
          if (decision !== "continue") return { id: trace.id, proceed: false };
          if (
            finished ||
            signal?.aborted ||
            this.#attached.get(key(scope)) !== entry ||
            !(await authorized())
          ) {
            trace.status = "cancelled";
            abort();
            return { id: trace.id, proceed: false };
          }
          trace.status = "running";
        }
        starts.set(trace.id, performance.now());
        return { id: trace.id, proceed: true };
      },
      after: (id, status, output) => {
        if (!id) return;
        const entry = this.#attached.get(key(scope));
        const trace = entry?.traces.find((t) => t.id === id && t.runId === runId);
        if (trace?.status === "running") {
          trace.status = status;
          trace.durationMs = Math.max(
            0,
            Math.round(performance.now() - (starts.get(id) ?? performance.now())),
          );
          trace.output = structuredClone(output);
        }
        starts.delete(id);
      },
      finish: () => {
        finished = true;
        const entry = this.#attached.get(key(scope));
        if (entry)
          for (const pending of entry.pending.values())
            if (pending.trace.runId === runId) pending.decide("cancelled");
        starts.clear();
      },
    };
  }
}
