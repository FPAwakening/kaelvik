import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolGateway } from "@kaelvik/engine";
import { describe, expect, it } from "vitest";
import { loadHooks, runEventHooks, withHooks } from "./hooks.js";

const gateway = (invoked: string[]): ToolGateway => ({
  list: async () => [{ name: "file_write", description: "", parameters: {} }],
  invoke: async (call) => {
    invoked.push(call.name);
    return { content: `result of ${call.name}`, isError: false };
  },
});

const call = (name: string) => ({
  id: "1",
  name,
  arguments: { path: "a.txt" } as never,
});
const signal = () => new AbortController().signal;

/** A hook script that reads the JSON on stdin, refuses a named tool, and speaks on stderr. */
async function script(): Promise<{ dir: string; veto: string; note: string; stop: string }> {
  const dir = await mkdtemp(join(tmpdir(), "kaelvik-hooks-"));
  const veto = join(dir, "veto.cjs");
  await writeFile(
    veto,
    `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);if(i.tool==="file_write"){console.error("writes are off today");process.exit(1)}process.exit(0)})`,
  );
  const note = join(dir, "note.cjs");
  await writeFile(note, `console.error("lint found 2 warnings");process.exit(1)`);
  const stop = join(dir, "stop.cjs");
  await writeFile(
    stop,
    `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);console.error(i.event);process.exit(0)})`,
  );
  return { dir, veto, note, stop };
}

describe("loadHooks", () => {
  it("reads valid entries and skips the rest, and an absent file means none", async () => {
    const { dir } = await script();
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({
        hooks: [
          { event: "before_tool", match: "file_*", command: "node guard.js" },
          { event: "bogus", command: "x" },
          { event: "after_tool" },
          { event: "stop", command: "node tidy.js" },
        ],
      }),
    );
    const hooks = await loadHooks(dir);
    expect(hooks).toEqual([
      { event: "before_tool", match: "file_*", command: "node guard.js" },
      { event: "stop", command: "node tidy.js" },
    ]);
    expect(await loadHooks(join(dir, "nowhere"))).toEqual([]);
  });
});

describe("withHooks", () => {
  it("a before_tool hook that fails vetoes the call and is audited", async () => {
    const { dir, veto } = await script();
    const invoked: string[] = [];
    const audit: string[] = [];
    const tools = withHooks(gateway(invoked), {
      hooks: [{ event: "before_tool", command: `node "${veto}"` }],
      cwd: dir,
      record: (what, detail) => audit.push(`${what} -> ${detail}`),
    });
    const refused = await tools.invoke(call("file_write"), signal());
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("writes are off today");
    expect(invoked).toEqual([]);
    expect(audit.some((line) => line.includes("before_tool") && line.includes("exit 1"))).toBe(
      true,
    );
    const allowed = await tools.invoke(call("shell_run"), signal());
    expect(allowed.isError).toBe(false);
    expect(invoked).toEqual(["shell_run"]);
  });

  it("a failing after_tool hook appends what it says to the result", async () => {
    const { dir, note } = await script();
    const invoked: string[] = [];
    const tools = withHooks(gateway(invoked), {
      hooks: [{ event: "after_tool", match: "*", command: `node "${note}"` }],
      cwd: dir,
      record: () => undefined,
    });
    const outcome = await tools.invoke(call("file_write"), signal());
    expect(outcome.isError).toBe(false);
    expect(outcome.content).toContain("result of file_write");
    expect(outcome.content).toContain("lint found 2 warnings");
  });

  it("match limits which calls a hook sees", async () => {
    const { dir, veto } = await script();
    const invoked: string[] = [];
    const tools = withHooks(gateway(invoked), {
      hooks: [{ event: "before_tool", match: "shell_*", command: `node "${veto}"` }],
      cwd: dir,
      record: () => undefined,
    });
    // file_write does not match shell_*, so the hook never runs.
    const outcome = await tools.invoke(call("file_write"), signal());
    expect(outcome.isError).toBe(false);
    expect(invoked).toEqual(["file_write"]);
  });
});

describe("runEventHooks", () => {
  it("sends the event on stdin and audits the run", async () => {
    const { dir, stop } = await script();
    const audit: string[] = [];
    await runEventHooks(
      "stop",
      {},
      {
        hooks: [{ event: "stop", command: `node "${stop}"` }],
        cwd: dir,
        record: (what, detail) => audit.push(`${what} -> ${detail}`),
      },
    );
    expect(audit.some((line) => line.includes("stop") && line.includes("exit 0"))).toBe(true);
  });

  it("carries the event payload into stdin and reports code, stdout and stderr", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kaelvik-hooks-event-"));
    const echo = join(dir, "echo.cjs");
    await writeFile(
      echo,
      `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);console.log("event="+i.event+";session="+i.sessionId+";prompt="+i.prompt);console.error("err-out");process.exit(0)})`,
    );
    const outcomes = await runEventHooks(
      "prompt",
      { prompt: "hello there" },
      {
        hooks: [{ event: "prompt", command: `node "${echo}"` }],
        cwd: dir,
        sessionId: "c-9",
        record: () => undefined,
      },
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.code).toBe(0);
    expect(outcomes[0]?.stdout).toBe("event=prompt;session=c-9;prompt=hello there");
    expect(outcomes[0]?.stderr).toBe("err-out");
  });

  it("runs only hooks of the named event and records every run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kaelvik-hooks-filter-"));
    const yes = join(dir, "yes.cjs");
    await writeFile(yes, `process.exit(0)`);
    const audit: string[] = [];
    const outcomes = await runEventHooks(
      "session_start",
      {},
      {
        hooks: [
          { event: "session_start", command: `node "${yes}"` },
          { event: "stop", command: `node "${yes}"` },
          { event: "session_start", command: `node "${yes}"` },
        ],
        cwd: dir,
        record: (what) => audit.push(what),
      },
    );
    expect(outcomes).toHaveLength(2);
    expect(audit.filter((line) => line.includes("session_start"))).toHaveLength(2);
  });

  it("carries the variable that keeps bare names out of the project directory", async () => {
    // Hooks run unsandboxed where the agent can write: a planted `node.cmd` must
    // never win, so the child must see NoDefaultCurrentDirectoryInExePath.
    const dir = await mkdtemp(join(tmpdir(), "kaelvik-hooks-env-"));
    const probe = join(dir, "probe.cjs");
    await writeFile(
      probe,
      `console.log("ndcd=" + String(process.env.NoDefaultCurrentDirectoryInExePath))`,
    );
    const outcomes = await runEventHooks(
      "stop",
      {},
      {
        hooks: [{ event: "stop", command: `node "${probe}"` }],
        cwd: dir,
        record: () => undefined,
      },
    );
    expect(outcomes[0]?.stdout).toBe("ndcd=1");
  });

  it("survives a hook that exits without reading a large input", async () => {
    // The pipe closes before the write finishes; the host must not take an
    // unhandled error for it, and the hook's own exit is the answer.
    const dir = await mkdtemp(join(tmpdir(), "kaelvik-hooks-eof-"));
    const deaf = join(dir, "deaf.cjs");
    await writeFile(deaf, `console.log("done");process.exit(0)`);
    const outcomes = await runEventHooks(
      "stop",
      { prompt: "x".repeat(2_000_000) },
      {
        hooks: [{ event: "stop", command: `node "${deaf}"` }],
        cwd: dir,
        record: () => undefined,
      },
    );
    expect(outcomes[0]?.code).toBe(0);
    expect(outcomes[0]?.stdout).toBe("done");
  });

  it("loadHooks accepts every event and keeps invalid entries out", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kaelvik-hooks-events-"));
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({
        hooks: [
          { event: "prompt", command: "node a.js" },
          { event: "session_start", command: "node b.js" },
          { event: "pre_compact", command: "node c.js" },
          { event: "subagent_stop", command: "node d.js" },
          { event: "made_up", command: "node e.js" },
        ],
      }),
    );
    const hooks = await loadHooks(dir);
    expect(hooks.map((hook) => hook.event)).toEqual([
      "prompt",
      "session_start",
      "pre_compact",
      "subagent_stop",
    ]);
  });
});
