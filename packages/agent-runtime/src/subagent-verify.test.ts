import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCall, ToolMessage, ToolOutcome, VerifyVerdict } from "@kaelvik/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSubagentVerifier, dependencySetup } from "./subagent-verify.js";
import { DEFAULT_VERIFY, type VerifyRunner } from "./verify.js";

const SIGNAL = new AbortController().signal;
const edited = (path: string): ToolMessage => ({
  role: "tool",
  toolCallId: path,
  toolName: "file_write",
  content: "ok",
  isError: false,
  details: { review: { path } },
});

function fakeRunner(outputs: ToolOutcome[]) {
  const calls: { call: ToolCall; preapproved?: boolean; verification?: boolean }[] = [];
  const runner: VerifyRunner = {
    async invoke(call, _signal, options) {
      calls.push({ call, ...options });
      return outputs.shift() ?? { content: "exit code 0\n", isError: false };
    },
  };
  return { runner, calls };
}

async function finish(
  generator: AsyncGenerator<unknown, VerifyVerdict, void>,
): Promise<VerifyVerdict> {
  for (;;) {
    const step = await generator.next();
    if (step.done === true) return step.value;
  }
}

let dir: string;
let workspace: string;
let root: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kaelvik-sav-"));
  workspace = join(dir, "ws");
  root = join(dir, "tree");
  mkdirSync(join(workspace, "node_modules"), { recursive: true });
  mkdirSync(root, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("dependency setup for a subagent's worktree", () => {
  it("installs offline, without scripts, from the lockfile at its root", () => {
    writeFileSync(join(root, "pnpm-lock.yaml"), "");
    expect(dependencySetup({ workspace, root })).toBe(
      "pnpm install --frozen-lockfile --offline --ignore-scripts",
    );
    rmSync(join(root, "pnpm-lock.yaml"));
    writeFileSync(join(root, "package-lock.json"), "{}");
    expect(dependencySetup({ workspace, root })).toContain("npm ci --offline --ignore-scripts");
    rmSync(join(root, "package-lock.json"));
    writeFileSync(join(root, "yarn.lock"), "");
    expect(dependencySetup({ workspace, root })).toContain(
      "yarn install --frozen-lockfile --offline",
    );
  });

  it("does nothing when the worktree has them, the workspace has none, or there is no lockfile", () => {
    expect(dependencySetup({ workspace, root })).toBeUndefined();
    writeFileSync(join(root, "pnpm-lock.yaml"), "");
    mkdirSync(join(root, "node_modules"));
    expect(dependencySetup({ workspace, root })).toBeUndefined();
    rmSync(join(root, "node_modules"), { recursive: true });
    rmSync(join(workspace, "node_modules"), { recursive: true });
    expect(dependencySetup({ workspace, root })).toBeUndefined();
  });
});

describe("a subagent's verifier", () => {
  const settings = { ...DEFAULT_VERIFY, commands: ["make check"] };

  it("installs dependencies once before the first check, then runs the checks", async () => {
    writeFileSync(join(root, "pnpm-lock.yaml"), "");
    const { runner, calls } = fakeRunner([]);
    const verifier = createSubagentVerifier({ tree: { workspace, root }, runner, settings });
    if (verifier === undefined) throw new Error("expected a verifier");
    // Nothing changed yet: no setup, nothing run.
    expect(await finish(verifier.check({ round: 1, results: [], signal: SIGNAL }))).toEqual({
      status: "skipped",
    });
    expect(calls).toHaveLength(0);
    const verdict = await finish(
      verifier.check({ round: 1, results: [edited("a.ts")], signal: SIGNAL }),
    );
    expect(verdict.status).toBe("checked");
    expect(calls.map((item) => item.call.arguments.command)).toEqual([
      "pnpm install --frozen-lockfile --offline --ignore-scripts",
      "make check",
    ]);
    // Confined and audited like any check; never preapproved beyond the person's setting.
    expect(calls.every((item) => item.verification === true && item.preapproved === true)).toBe(
      true,
    );
    await finish(verifier.check({ round: 2, results: [edited("b.ts")], signal: SIGNAL }));
    expect(calls.map((item) => item.call.arguments.command)).toEqual([
      "pnpm install --frozen-lockfile --offline --ignore-scripts",
      "make check",
      "make check",
    ]);
  });

  it("reports a failed install as unable to run, not as the subagent's failure", async () => {
    writeFileSync(join(root, "pnpm-lock.yaml"), "");
    const { runner, calls } = fakeRunner([
      { content: "exit code 1\nERR_PNPM_NO_OFFLINE_TARBALL missing", isError: false },
    ]);
    const records: string[] = [];
    const verifier = createSubagentVerifier({
      tree: { workspace, root },
      runner,
      settings,
      record: (command, decision) => records.push(`${command} ${decision}`),
    });
    const verdict = await finish(
      verifier?.check({ round: 1, results: [edited("a.ts")], signal: SIGNAL }) as never,
    );
    expect(verdict.status).toBe("checked");
    if (verdict.status !== "checked") return;
    expect(verdict.report.status).toBe("blocked");
    expect(verdict.report.final).toBe(true);
    expect(verdict.feedback).toBeUndefined();
    expect(verdict.report.note).toContain("没能离线安装依赖");
    expect(calls).toHaveLength(1);
    expect(records).toEqual(["pnpm install --frozen-lockfile --offline --ignore-scripts failed"]);
  });

  it("is absent when the person or the worktree's project file turns verification off", () => {
    const { runner } = fakeRunner([]);
    expect(
      createSubagentVerifier({
        tree: { workspace, root },
        runner,
        settings: { ...settings, enabled: false },
      }),
    ).toBeUndefined();
    mkdirSync(join(root, ".kaelvik"));
    writeFileSync(join(root, ".kaelvik", "verify.json"), JSON.stringify({ enabled: false }));
    expect(createSubagentVerifier({ tree: { workspace, root }, runner, settings })).toBeUndefined();
  });

  it("never lets the worktree's project file widen the rounds", () => {
    const { runner } = fakeRunner([]);
    mkdirSync(join(root, ".kaelvik"));
    writeFileSync(join(root, ".kaelvik", "verify.json"), JSON.stringify({ maxRounds: 9 }));
    const verifier = createSubagentVerifier({
      tree: { workspace, root },
      runner,
      settings: { ...settings, maxRounds: 2 },
    });
    expect(verifier?.maxRounds).toBe(2);
  });
});
