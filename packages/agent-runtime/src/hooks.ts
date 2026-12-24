import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { ToolCall, ToolGateway, ToolOutcome } from "@kaelvik/engine";
import { describeHookInput, HOOK_EVENTS, type HookDebugObserver } from "./hook-debug.js";
import type { memoryGate } from "./memory-rules.js";
import { rt } from "./text.js";

/** One of the moments a hook can run. */
export type HookEvent =
  | "before_tool"
  | "after_tool"
  | "stop"
  | "prompt"
  | "session_start"
  | "pre_compact"
  | "subagent_stop";

/** A command the person runs at a moment in the agent's work. */
export interface Hook {
  event: HookEvent;
  /** A tool name, a `prefix*` pattern, or `*`; absent means every tool. */
  match?: string;
  /** Run through the shell, in the project directory. */
  command: string;
}

const TIMEOUT_MS = 30_000;
/** How much of a hook's stderr is kept: the end, where the reason usually is. */
const MAX_STDERR_BYTES = 64_000;

/** What a hook needs to know, sent on its standard input. */
export interface HookInput {
  event: HookEvent;
  tool?: string;
  arguments?: unknown;
  result?: string;
  isError?: boolean;
  /** The submitted text, for a `prompt` hook. */
  prompt?: string;
  /** What a subagent was asked to do, for a `subagent_stop` hook. */
  task?: string;
  /** The conversation and where it runs, so a hook can tell its runs apart. */
  sessionId?: string | undefined;
  cwd?: string | undefined;
}

/**
 * Reads `<dir>/hooks.json`: `{ "hooks": [{ "event", "match", "command" }] }`.
 * Hooks live only beside the person's own settings, never in the project, so
 * the agent cannot edit one into existence and have it run its commands
 * without asking.
 */
export async function loadHooks(dir: string): Promise<Hook[]> {
  const text = await readFile(`${dir}/hooks.json`, "utf8").catch(() => undefined);
  if (text === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const raw = (parsed as { hooks?: unknown }).hooks;
  if (!Array.isArray(raw)) return [];
  const hooks: Hook[] = [];
  for (const item of raw) {
    const hook = item as { event?: unknown; match?: unknown; command?: unknown };
    if (
      HOOK_EVENTS.includes(hook.event as HookEvent) &&
      typeof hook.command === "string" &&
      hook.command.trim() !== "" &&
      (hook.match === undefined || typeof hook.match === "string")
    ) {
      hooks.push({
        event: hook.event as HookEvent,
        ...(hook.match === undefined ? {} : { match: hook.match as string }),
        command: (hook.command as string).trim(),
      });
    }
  }
  return hooks;
}

/** Whether a hook is about a tool call. */
function matches(hook: Hook, name: string): boolean {
  const match = hook.match ?? "*";
  if (match === "*") return true;
  if (match.endsWith("*")) return name.startsWith(match.slice(0, -1));
  return name === match;
}

/** Runs one hook; resolves with its exit code and what it printed, each bounded. */
interface HookRun {
  code: number;
  stdout: string;
  stderr: string;
  termination?: "cancelled" | "timeout" | "failed";
}

function runHook(
  hook: Hook,
  input: HookInput,
  cwd: string,
  signal?: AbortSignal,
): Promise<HookRun> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: 1, stdout: "", stderr: "Hook cancelled", termination: "cancelled" });
      return;
    }
    const decode = (bytes: Buffer): string => {
      // A localized Windows console writes the machine's code page, not UTF-8.
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return new TextDecoder("gbk").decode(bytes);
      }
    };
    const capture = () => {
      let chunks: Buffer[] = [];
      let held = 0;
      return {
        push(chunk: Buffer) {
          chunks.push(chunk);
          held += chunk.length;
          // Only the tail is ever read; output without end must not be held whole.
          if (held > MAX_STDERR_BYTES * 2) {
            const tail = Buffer.concat(chunks).subarray(-MAX_STDERR_BYTES);
            chunks = [tail];
            held = tail.length;
          }
        },
        text(limit: number) {
          return decode(Buffer.concat(chunks).subarray(-MAX_STDERR_BYTES)).trim().slice(0, limit);
        },
      };
    };
    const out = capture();
    const err = capture();
    const child = spawn(hook.command, {
      cwd,
      shell: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        // Hooks run unsandboxed in the project directory, which the agent can
        // write: a `node.cmd` or `git.exe` planted there must never win over the
        // real program when the hook names one bare. Workspace scripts still run
        // when the hook names them with an explicit `.\` prefix.
        NoDefaultCurrentDirectoryInExePath: "1",
      },
      // A process group of its own, so a timed-out hook can be killed with
      // whatever it started; the shell's own death leaves children behind.
      ...(process.platform === "win32" ? {} : { detached: true }),
    });
    let settled = false;
    let termination: HookRun["termination"];
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve({
        code: termination === undefined ? code : 1,
        stdout: out.text(10_000),
        stderr: err.text(2000),
        ...(termination === undefined ? {} : { termination }),
      });
    };
    const killTree = () => {
      if (child.pid === undefined) return;
      if (process.platform === "win32") {
        // The shell is what `child` is; only the tree form reaches what it started.
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        }).on("error", () => undefined);
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    };
    const stop = (reason: "cancelled" | "timeout") => {
      if (settled || termination !== undefined) return;
      termination = reason;
      killTree();
      // Pipes inherited by a grandchild can hold `close` back even after the
      // tree is gone; the answer is due anyway.
      setTimeout(() => finish(1), 3_000).unref();
    };
    const cancel = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", () => {
      termination ??= "failed";
      finish(1);
    });
    child.on("close", (code) => finish(code ?? 1));
    // A hook that never reads its input closes the pipe early; the write
    // failing must not take the host down, the input is simply unheard.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(JSON.stringify(input));
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

export interface HooksOptions {
  hooks: readonly Hook[];
  debug?: HookDebugObserver;
  /** Declarative market guards may only veto a call and never run a program. */
  marketGuard?: (tool: string, signal?: AbortSignal) => Promise<string | undefined>;
  /** Recheck current deny-only guards without another debugger breakpoint before the actual tool. */
  marketGuardRecheck?: (tool: string, signal?: AbortSignal) => Promise<string | undefined>;
  /** A host's independently authorized live guard may change even without a breakpoint. */
  recheckGuard?: (tool: string) => Promise<string | undefined>;
  beforeInvoke?: (tool: string) => Promise<boolean>;
  memoryGuard?: ReturnType<typeof memoryGate>;
  recordMemoryVeto?: (id: string | undefined) => Promise<void>;
  /** The directory hooks run in — the project. */
  cwd: string;
  /** The conversation the hooks serve, carried into their standard input. */
  sessionId?: string;
  /** Every run and veto is written to the audit log through this. */
  record: (what: string, detail: string) => void;
}

/** What one event hook's run came to. */
export interface HookOutcome {
  hook: Hook;
  code: number;
  stdout: string;
  stderr: string;
}

async function observedHook(
  hook: Hook,
  index: number,
  input: HookInput,
  options: HooksOptions,
  signal?: AbortSignal,
): Promise<HookRun> {
  const hookId = `configured:${index + 1}`;
  const target = {
    source: "configured" as const,
    hookId,
    event: hook.event,
    input: describeHookInput(input),
  };
  const ticket = await options.debug?.before(target, signal);
  if (ticket?.proceed === false || signal?.aborted) {
    options.debug?.after(ticket?.id, "cancelled", { code: 1, stdoutChars: 0, stderrChars: 0 });
    options.record(
      `hook ${hook.event}: ${hookId}`,
      `cancelled${ticket?.id ? ` trace ${ticket.id}` : ""}`,
    );
    return { code: 1, stdout: "", stderr: "Hook cancelled", termination: "cancelled" };
  }
  const outcome = await runHook(hook, input, options.cwd, signal).catch(
    (): HookRun => ({ code: 1, stdout: "", stderr: "could not start", termination: "failed" }),
  );
  const status =
    outcome.termination ??
    (outcome.code === 0
      ? "passed"
      : hook.event === "before_tool" || hook.event === "prompt"
        ? "refused"
        : "failed");
  options.debug?.after(ticket?.id, status, {
    code: outcome.code,
    stdoutChars: outcome.stdout.length,
    stderrChars: outcome.stderr.length,
  });
  options.record(
    `hook ${hook.event}: ${hookId}`,
    `exit ${outcome.code}${ticket?.id ? ` trace ${ticket.id}` : ""}`,
  );
  return outcome;
}

/**
 * Runs the event hooks that do not belong to a tool call. What they printed
 * and how they exited comes back; what it means — a refused prompt, context
 * to add, a reason to continue — is the caller's moment to read into it.
 */
export async function runEventHooks(
  event: HookEvent,
  input: Omit<HookInput, "event">,
  options: HooksOptions,
  signal?: AbortSignal,
): Promise<HookOutcome[]> {
  const outcomes: HookOutcome[] = [];
  for (const [index, hook] of options.hooks.entries()) {
    if (hook.event !== event) continue;
    const outcome = await observedHook(
      hook,
      index,
      { cwd: options.cwd, sessionId: options.sessionId, ...input, event },
      options,
      signal,
    );
    outcomes.push({ hook, ...outcome });
    if (signal?.aborted) break;
  }
  return outcomes;
}

/**
 * Wraps a gateway so `before_tool` hooks may refuse a call and `after_tool`
 * hooks may annotate its result. A hook's refusal is not a policy decision:
 * the `limited` wrapper sits outside this one and decides first. Hooks run
 * outside the sandbox as the person's own commands; each run is audited.
 */
export function withHooks(gateway: ToolGateway, options: HooksOptions): ToolGateway {
  if (
    options.hooks.length === 0 &&
    !options.memoryGuard &&
    !options.marketGuard &&
    !options.recheckGuard
  )
    return gateway;
  const forEvent = (event: HookEvent, name: string) =>
    [...options.hooks.entries()].filter(([, hook]) => hook.event === event && matches(hook, name));
  const cancel = (): ToolOutcome => ({ isError: true, content: "Hook cancelled" });
  const memoryRefusal = async (call: ToolCall): Promise<ToolOutcome | undefined> => {
    const refusal = await options.memoryGuard?.(call, options.cwd);
    if (!refusal) return;
    if (options.recordMemoryVeto) await options.recordMemoryVeto(refusal.id).catch(() => undefined);
    else options.record("memory-guard", refusal.id ? `deny ${refusal.id}` : "unavailable");
    return {
      isError: true,
      content: refusal.id
        ? rt("rt.memRule.denied", { id: refusal.id })
        : rt("rt.memRule.unavailable"),
    };
  };
  return {
    list: () => gateway.list(),
    async invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
      const pauseSequence = options.debug?.pauseSequence();
      const marketRefusal = await options.marketGuard?.(call.name, signal);
      if (signal.aborted) return cancel();
      if (marketRefusal !== undefined) return { isError: true, content: marketRefusal };
      const refusal = await memoryRefusal(call);
      if (signal.aborted) return cancel();
      if (refusal) return refusal;
      const input = {
        tool: call.name,
        arguments: call.arguments,
        cwd: options.cwd,
        sessionId: options.sessionId,
      };
      for (const [index, hook] of forEvent("before_tool", call.name)) {
        const outcome = await observedHook(
          hook,
          index,
          { ...input, event: "before_tool" },
          options,
          signal,
        );
        if (signal.aborted) return cancel();
        if (outcome.code !== 0) {
          return {
            content: `A hook refused ${call.name}: ${outcome.stderr || hook.command}`,
            isError: true,
          };
        }
      }
      // Waiting at a debugger breakpoint (or just a slow hook) cannot pin
      // an earlier authorization or an earlier absence of a veto.
      if (pauseSequence !== undefined && options.debug?.pauseSequence() !== pauseSequence) {
        const refreshed = await options.marketGuardRecheck?.(call.name, signal);
        if (signal.aborted) return cancel();
        if (refreshed !== undefined) return { isError: true, content: refreshed };
        const latestMemory = await memoryRefusal(call);
        if (signal.aborted) return cancel();
        if (latestMemory) return latestMemory;
        if (options.beforeInvoke && !(await options.beforeInvoke(call.name))) {
          return { isError: true, content: "Denied by the current policy." };
        }
      }
      if (signal.aborted) return cancel();
      const liveRefusal = await options.recheckGuard?.(call.name);
      if (signal.aborted) return cancel();
      if (liveRefusal !== undefined) return { isError: true, content: liveRefusal };
      const result = await gateway.invoke(call, signal);
      for (const [index, hook] of forEvent("after_tool", call.name)) {
        const outcome = await observedHook(
          hook,
          index,
          {
            ...input,
            event: "after_tool",
            result: result.content.slice(0, 20_000),
            isError: result.isError,
          },
          options,
          signal,
        );
        if (outcome.code !== 0 && outcome.stderr !== "") {
          result.content = `${result.content}\n\n[A hook on ${call.name} reports: ${outcome.stderr}]`;
        }
        if (signal.aborted) break;
      }
      return result;
    },
  };
}
