import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { ToolCall, ToolGateway, ToolOutcome } from "@kaelvik/engine";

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

const EVENTS: readonly HookEvent[] = [
  "before_tool",
  "after_tool",
  "stop",
  "prompt",
  "session_start",
  "pre_compact",
  "subagent_stop",
];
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
      EVENTS.includes(hook.event as HookEvent) &&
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
function runHook(
  hook: Hook,
  input: HookInput,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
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
      // A run the person stops must not wait out a hook's time limit.
      ...(signal === undefined ? {} : { signal }),
    });
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: out.text(10_000), stderr: err.text(2000) });
    };
    const killTree = () => {
      if (child.pid === undefined) return;
      if (process.platform === "win32") {
        // The shell is what `child` is; only the tree form reaches what it started.
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }).on(
          "error",
          () => undefined,
        );
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    };
    const timer = setTimeout(() => {
      killTree();
      // Pipes inherited by a grandchild can hold `close` back even after the
      // tree is gone; the answer is due anyway.
      setTimeout(() => finish(1), 3_000).unref();
    }, TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", () => finish(1));
    child.on("close", (code) => finish(code ?? 1));
    // A hook that never reads its input closes the pipe early; the write
    // failing must not take the host down, the input is simply unheard.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(JSON.stringify(input));
  });
}

export interface HooksOptions {
  hooks: readonly Hook[];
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
  for (const hook of options.hooks) {
    if (hook.event !== event) continue;
    const outcome = await runHook(
      hook,
      { cwd: options.cwd, sessionId: options.sessionId, ...input, event },
      options.cwd,
      signal,
    ).catch(() => ({ code: 1, stdout: "", stderr: "could not start" }));
    options.record(`hook ${event}: ${hook.command}`, `exit ${outcome.code}`);
    outcomes.push({ hook, ...outcome });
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
  if (options.hooks.length === 0) return gateway;
  const forEvent = (event: HookEvent, name: string) =>
    options.hooks.filter((hook) => hook.event === event && matches(hook, name));
  return {
    list: () => gateway.list(),
    async invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
      const input = {
        tool: call.name,
        arguments: call.arguments,
        cwd: options.cwd,
        sessionId: options.sessionId,
      };
      for (const hook of forEvent("before_tool", call.name)) {
        const outcome = await runHook(
          hook,
          { ...input, event: "before_tool" },
          options.cwd,
          signal,
        ).catch(() => ({ code: 1, stderr: "could not start" }));
        options.record(`hook before_tool ${call.name}: ${hook.command}`, `exit ${outcome.code}`);
        if (outcome.code !== 0) {
          return {
            content: `A hook refused ${call.name}: ${outcome.stderr || hook.command}`,
            isError: true,
          };
        }
      }
      const result = await gateway.invoke(call, signal);
      for (const hook of forEvent("after_tool", call.name)) {
        const outcome = await runHook(
          hook,
          {
            ...input,
            event: "after_tool",
            result: result.content.slice(0, 20_000),
            isError: result.isError,
          },
          options.cwd,
          signal,
        ).catch(() => ({ code: 1, stderr: "could not start" }));
        options.record(`hook after_tool ${call.name}: ${hook.command}`, `exit ${outcome.code}`);
        if (outcome.code !== 0 && outcome.stderr !== "") {
          result.content = `${result.content}\n\n[A hook on ${call.name} reports: ${outcome.stderr}]`;
        }
      }
      return result;
    },
  };
}
