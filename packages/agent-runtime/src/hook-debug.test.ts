import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ToolGateway } from "@kaelvik/engine";
import { afterEach, describe, expect, it } from "vitest";
import { describeHookInput, HOOK_EVENTS, HookDebugRegistry } from "./hook-debug.js";
import { type Hook, runEventHooks, withHooks } from "./hooks.js";

const directories: string[] = [];
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "kaelvik-hook-debug-"));
  directories.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});
const scope = { project: "project-a", sessionId: "session-a" };
const elsewhere = { project: "project-b", sessionId: "session-a" };
const secret = "fixture-secret-never-in-debug-log";
const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await sleep(20);
  }
  throw new Error("debugger did not reach expected state");
};
const record = () => {};

describe("live hook debugging", () => {
  it("observes a real configured hook only after an explicit attach and continue, then replays metadata only", async () => {
    const dir = await fixture();
    const marker = join(dir, "executed.txt");
    const command = join(dir, "prompt.cjs");
    await writeFile(
      command,
      `require("node:fs").appendFileSync(${JSON.stringify(marker)},"once");console.log(${JSON.stringify(secret)});`,
    );
    const hook: Hook = { event: "prompt", command: `"${process.execPath}" "${command}"` };
    const controller = new AbortController();
    const registry = new HookDebugRegistry();
    expect(registry.attach(scope, ["prompt"], false).attached).toBe(false);
    expect(registry.attach(scope, ["prompt"], true).attached).toBe(true);
    const debug = registry.begin(
      scope,
      () => true,
      () => controller.abort(),
    );
    const running = runEventHooks(
      "prompt",
      { prompt: secret, cwd: dir, arguments: { [secret]: secret } },
      { hooks: [hook], cwd: dir, sessionId: scope.sessionId, record, debug },
      controller.signal,
    );
    await waitFor(() => registry.state(scope, true).traces[0]?.status === "waiting");
    const trace = registry.state(scope, true).traces[0];
    expect(trace).toMatchObject({
      event: "prompt",
      source: "configured",
      input: { promptChars: secret.length, argumentCount: 1 },
    });
    expect(existsSync(marker)).toBe(false);
    registry.resume(elsewhere, trace?.id, "continue", true);
    expect(registry.state(scope, true).traces[0]?.status).toBe("waiting");
    registry.clear(scope, true);
    expect(registry.state(scope, true).traces).toHaveLength(1);
    registry.resume(scope, trace?.id, "continue", true);
    expect((await running)[0]?.stdout).toBe(secret);
    expect(existsSync(marker)).toBe(true);
    const finished = registry.state(scope, true).traces[0];
    expect(finished).toMatchObject({
      id: trace?.id,
      runId: trace?.runId,
      status: "passed",
      output: { code: 0, stdoutChars: secret.length },
    });
    expect(finished?.durationMs).toBeGreaterThanOrEqual(0);
    const replay = registry.replay(scope, trace?.id, true);
    expect(replay.traces).toHaveLength(2);
    expect(replay.traces[1]).toMatchObject({
      status: "replayed",
      replayOf: trace?.id,
      replayStatus: "passed",
    });
    const contents = JSON.stringify(replay);
    expect(contents).not.toContain(secret);
    expect(contents).not.toContain(command);
    expect(contents).not.toContain(scope.sessionId);
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(marker, "utf8")).toBe("once");
    debug.finish();
  });

  it("times out an actual before_tool boundary and never starts its command or tool", async () => {
    const dir = await fixture();
    const marker = join(dir, "never.txt");
    const script = join(dir, "before.cjs");
    await writeFile(script, `require("node:fs").writeFileSync(${JSON.stringify(marker)},"ran");`);
    const controller = new AbortController();
    const registry = new HookDebugRegistry(30);
    registry.attach(scope, ["before_tool"], true);
    let invoked = 0;
    const gateway: ToolGateway = {
      list: async () => [],
      invoke: async () => {
        invoked++;
        return { content: "ran", isError: false };
      },
    };
    const debug = registry.begin(
      scope,
      () => true,
      () => controller.abort(),
    );
    const wrapped = withHooks(gateway, {
      hooks: [{ event: "before_tool", command: `"${process.execPath}" "${script}"` }],
      cwd: dir,
      record,
      debug,
    });
    const outcome = await wrapped.invoke(
      { name: "file_read", id: "1", arguments: { privateKey: secret } },
      controller.signal,
    );
    expect(outcome.isError).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(invoked).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(registry.state(scope, true).traces[0]).toMatchObject({
      status: "timeout",
      input: { tool: "file_read", argumentCount: 1 },
    });
    debug.finish();
  });

  it("revalidates veto-only guards after a breakpoint rather than letting a continue bypass them", async () => {
    const dir = await fixture();
    const script = join(dir, "check.cjs");
    await writeFile(script, "process.exit(0)");
    let invoked = 0;
    let denied = false;
    const gateway: ToolGateway = {
      list: async () => [],
      invoke: async () => {
        invoked++;
        return { content: "ran", isError: false };
      },
    };
    const registry = new HookDebugRegistry();
    const controller = new AbortController();
    registry.attach(scope, ["before_tool"], true);
    const debug = registry.begin(
      scope,
      () => true,
      () => controller.abort(),
    );
    const wrapped = withHooks(gateway, {
      hooks: [{ event: "before_tool", command: `"${process.execPath}" "${script}"` }],
      cwd: dir,
      record,
      debug,
      marketGuard: async () => undefined,
      marketGuardRecheck: async () => (denied ? "A newly authorized guard refused" : undefined),
    });
    const running = wrapped.invoke(
      { name: "file_read", id: "1", arguments: {} },
      controller.signal,
    );
    await waitFor(() => registry.state(scope, true).traces[0]?.status === "waiting");
    denied = true;
    registry.resume(scope, registry.state(scope, true).traces[0]?.id, "continue", true);
    expect(await running).toMatchObject({
      isError: true,
      content: "A newly authorized guard refused",
    });
    expect(invoked).toBe(0);
    expect(registry.state(scope, true).traces[0]?.status).toBe("passed");
  });

  it("marks cancellation at an after_tool breakpoint without running another hook or pretending to undo the call", async () => {
    const dir = await fixture();
    const script = join(dir, "after.cjs");
    await writeFile(script, "console.log('should not run')");
    let invoked = 0;
    const registry = new HookDebugRegistry();
    const controller = new AbortController();
    registry.attach(scope, ["after_tool"], true);
    const debug = registry.begin(
      scope,
      () => true,
      () => controller.abort(),
    );
    const gateway: ToolGateway = {
      list: async () => [],
      invoke: async () => {
        invoked++;
        return { content: secret, isError: false };
      },
    };
    const wrapped = withHooks(gateway, {
      hooks: [{ event: "after_tool", command: `"${process.execPath}" "${script}"` }],
      cwd: dir,
      record,
      debug,
    });
    const running = wrapped.invoke(
      { name: "file_read", id: "1", arguments: {} },
      controller.signal,
    );
    await waitFor(() => registry.state(scope, true).traces[0]?.status === "waiting");
    registry.resume(scope, registry.state(scope, true).traces[0]?.id, "cancel", true);
    await running;
    expect(invoked).toBe(1);
    expect(controller.signal.aborted).toBe(true);
    expect(registry.state(scope, true).traces[0]).toMatchObject({
      status: "cancelled",
      input: { resultChars: secret.length },
    });
    expect(JSON.stringify(registry.state(scope, true))).not.toContain(secret);
    debug.finish();
  });

  it("applies an independently authorized live veto even without debugger attachment, without extra tool permission calls", async () => {
    let calls = 0;
    let checks = 0;
    const gateway: ToolGateway = {
      list: async () => [],
      invoke: async () => {
        calls++;
        return { content: "ok", isError: false };
      },
    };
    const wrapped = withHooks(gateway, {
      hooks: [],
      cwd: "",
      record,
      marketGuard: async () => undefined,
      recheckGuard: async () => "new live guard veto",
      beforeInvoke: async () => {
        checks++;
        return true;
      },
    });
    expect(
      await wrapped.invoke(
        { id: "1", name: "file_read", arguments: {} },
        new AbortController().signal,
      ),
    ).toMatchObject({ isError: true, content: "new live guard veto" });
    expect(calls).toBe(0);
    expect(checks).toBe(0);
  });

  it("cancels a pending trace on dynamic authorization revocation and cannot recover it from another scope", async () => {
    const registry = new HookDebugRegistry();
    const controller = new AbortController();
    let allowed = true;
    registry.attach(scope, ["stop"], true);
    const debug = registry.begin(
      scope,
      () => allowed,
      () => controller.abort(),
    );
    const ready = debug.before(
      { event: "stop", source: "configured", hookId: "configured:1", input: {} },
      controller.signal,
    );
    await waitFor(() => registry.state(scope, true).traces[0]?.status === "waiting");
    allowed = false;
    expect((await ready).proceed).toBe(false);
    expect(controller.signal.aborted).toBe(true);
    expect(registry.state(scope, false)).toEqual({
      allowed: false,
      attached: false,
      breakpoints: [],
      traces: [],
    });
    expect(registry.state(elsewhere, true).traces).toEqual([]);
  });

  it("accepts only defined events and always exposes structured, bounded input", () => {
    expect(HOOK_EVENTS).toHaveLength(7);
    expect(
      describeHookInput({
        event: "before_tool",
        tool: `mcp__${secret}`,
        arguments: { [secret]: secret },
        result: "x".repeat(1_100_000),
        cwd: "PRIVATE-PATH",
      }),
    ).toEqual({ tool: "mcp", argumentKind: "object", argumentCount: 1, resultChars: 1_000_000 });
  });

  it("captures all seven actual hook event boundaries under one run id", async () => {
    const dir = await fixture();
    const file = join(dir, "hook.cjs");
    await writeFile(
      file,
      "process.stdin.resume();process.stdin.on('end',()=>console.log('fixture-output'))",
    );
    const hooks: Hook[] = HOOK_EVENTS.map((event) => ({
      event,
      command: `"${process.execPath}" "${file}"`,
    }));
    const controller = new AbortController();
    const registry = new HookDebugRegistry();
    registry.attach(scope, [], true);
    const debug = registry.begin(
      scope,
      () => true,
      () => controller.abort(),
    );
    const options = { hooks, cwd: dir, record, debug };
    await runEventHooks("session_start", {}, options, controller.signal);
    await runEventHooks("prompt", { prompt: secret }, options, controller.signal);
    const wrapped = withHooks(
      { list: async () => [], invoke: async () => ({ content: secret, isError: false }) },
      options,
    );
    await wrapped.invoke({ id: "read", name: "file_read", arguments: {} }, controller.signal);
    await runEventHooks("pre_compact", {}, options, controller.signal);
    await runEventHooks(
      "subagent_stop",
      { task: secret, result: secret, isError: false },
      options,
      controller.signal,
    );
    await runEventHooks("stop", {}, options, controller.signal);
    const traces = registry.state(scope, true).traces;
    expect(traces.map((t) => t.event)).toEqual(HOOK_EVENTS);
    expect(new Set(traces.map((t) => t.runId)).size).toBe(1);
    expect(new Set(traces.map((t) => t.id)).size).toBe(7);
    expect(
      traces.every(
        (t) => t.status === "passed" && t.output?.stdoutChars === "fixture-output".length,
      ),
    ).toBe(true);
    expect(JSON.stringify(traces)).not.toContain(secret);
    debug.finish();
  });

  it("cancels the running configured hook and its child process before a delayed side effect", async () => {
    const dir = await fixture();
    const ready = join(dir, "child-ready");
    const late = join(dir, "child-late");
    const parent = join(dir, "parent.cjs");
    const child = join(dir, "child.cjs");
    await writeFile(
      child,
      `const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(ready)},"ready");setTimeout(()=>fs.writeFileSync(${JSON.stringify(late)},"late"),1500);`,
    );
    await writeFile(
      parent,
      `require("node:child_process").spawn(process.execPath,[${JSON.stringify(child)}],{stdio:"ignore",windowsHide:true});setInterval(()=>{},1000);`,
    );
    const controller = new AbortController();
    const registry = new HookDebugRegistry();
    registry.attach(scope, [], true);
    const debug = registry.begin(
      scope,
      () => true,
      () => controller.abort(),
    );
    const running = runEventHooks(
      "prompt",
      { prompt: "test" },
      {
        hooks: [{ event: "prompt", command: `"${process.execPath}" "${parent}"` }],
        cwd: dir,
        record,
        debug,
      },
      controller.signal,
    );
    await waitFor(() => existsSync(ready));
    controller.abort();
    const outcome = await running;
    expect(outcome[0]?.code).toBe(1);
    expect(registry.state(scope, true).traces[0]?.status).toBe("cancelled");
    await sleep(1700);
    expect(existsSync(late)).toBe(false);
    debug.finish();
  });
});
