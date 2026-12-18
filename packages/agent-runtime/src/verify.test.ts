import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  ToolCall,
  ToolMessage,
  ToolOutcome,
  VerifyProgress,
  VerifyVerdict,
} from "@kaelvik/engine";
import { afterEach, describe, expect, it } from "vitest";
import { CoreGateway } from "./core-gateway.js";
import {
  changedFiles,
  condense,
  createVerifier,
  DEFAULT_VERIFY,
  effectiveVerify,
  loadProjectVerify,
  normalizeVerifySettings,
  parseShellOutput,
  planVerification,
  type VerifyRunner,
  verificationMarkdown,
} from "./verify.js";

const roots: string[] = [];
function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "kaelvik-verify-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const edited = (path: string): ToolMessage => ({
  role: "tool",
  toolCallId: path,
  toolName: "file_edit",
  content: "ok",
  isError: false,
  details: { review: { snapshot: "s", path } },
});

const commandsOf = (root: string, changed: string[], settings = DEFAULT_VERIFY) =>
  planVerification(root, changed, settings, loadProjectVerify(root), { platform: "linux" }).map(
    (item) => item.command,
  );

describe("planVerification", () => {
  it("narrows a vitest package to the tests related to the changed files", () => {
    const root = project({
      "pnpm-lock.yaml": "",
      "package.json": JSON.stringify({ scripts: { test: "pnpm -r test" } }),
      "packages/a/package.json": JSON.stringify({
        scripts: { typecheck: "tsc --noEmit", lint: "biome check .", test: "vitest run" },
      }),
      "packages/a/src/x.ts": "",
    });
    expect(commandsOf(root, ["packages/a/src/x.ts", "README.md"])).toEqual([
      "pnpm --dir packages/a run typecheck",
      "pnpm --dir packages/a run lint",
      "cd packages/a && pnpm exec vitest related --run src/x.ts",
    ]);
    expect(
      commandsOf(root, ["packages/a/src/x.ts"], { ...DEFAULT_VERIFY, scope: "all" }),
    ).toContain("pnpm --dir packages/a run test");
  });

  it("never lets a file's name be read as shell: sh gets single quotes", () => {
    const root = project({
      "pnpm-lock.yaml": "",
      "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
    });
    expect(commandsOf(root, ["src/a$(touch pwned).ts", "src/b`id`.ts", "src/it's.ts"])).toEqual([
      "pnpm exec vitest related --run 'src/a$(touch pwned).ts' 'src/b`id`.ts' 'src/it'\\''s.ts'",
    ]);
  });

  it("uses jest's related tests and skips npm's placeholder test script", () => {
    const jest = project({
      "package.json": JSON.stringify({ scripts: { test: "jest" } }),
      "src/a.js": "",
    });
    expect(commandsOf(jest, ["src/a.js"])).toEqual([
      "npx --no-install jest --findRelatedTests src/a.js --passWithNoTests",
    ]);
    const placeholder = project({
      "package.json": JSON.stringify({
        scripts: { test: 'echo "Error: no test specified" && exit 1' },
      }),
    });
    expect(commandsOf(placeholder, ["index.js"])).toEqual([]);
  });

  it("runs a whole script when the package's configuration changed", () => {
    const root = project({
      "yarn.lock": "",
      "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
    });
    expect(commandsOf(root, ["package.json"])).toEqual(["yarn run test"]);
  });

  it("tests only the Rust crate that changed", () => {
    const root = project({
      "Cargo.toml": '[workspace]\nmembers = ["crates/core"]\n',
      "crates/core/Cargo.toml": '[package]\nname = "my-core"\nversion = "0.1.0"\n',
    });
    expect(commandsOf(root, ["crates/core/src/lib.rs"])).toEqual(["cargo test -p my-core"]);
    expect(
      commandsOf(root, ["crates/core/src/lib.rs"], { ...DEFAULT_VERIFY, scope: "all" }),
    ).toEqual(["cargo test"]);
  });

  it("finds a Python module's tests and falls back to the whole suite", () => {
    const root = project({
      "pyproject.toml": "[tool.pytest.ini_options]\n",
      "tests/test_calc.py": "",
    });
    expect(commandsOf(root, ["calc.py"])).toEqual(["python3 -m pytest -q -x tests/test_calc.py"]);
    expect(commandsOf(root, ["other.py"])).toEqual(["python3 -m pytest -q -x"]);
    expect(commandsOf(root, ["tests/test_calc.py"])).toEqual([
      "python3 -m pytest -q -x tests/test_calc.py",
    ]);
  });

  it("tests the Go packages that changed", () => {
    const root = project({ "go.mod": "module x\n" });
    expect(commandsOf(root, ["pkg/a/a.go", "pkg/b/b.go", "main.go"])).toEqual([
      "go test ./pkg/a ./pkg/b .",
    ]);
    expect(commandsOf(root, ["go.mod"])).toEqual(["go test ./..."]);
  });

  it("falls back to a Makefile's test target", () => {
    const root = project({ Makefile: "build:\n\tcc x.c\ntest: build\n\t./x --test\n" });
    expect(commandsOf(root, ["x.c"])).toEqual(["make test"]);
  });

  it("prefers the person's commands, then the project file's, with {files} filled in", () => {
    const root = project({
      ".kaelvik/verify.json": JSON.stringify({ commands: ["./check.sh {files}"], maxRounds: 1 }),
      "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
    });
    const fromProject = planVerification(
      root,
      ["a b.ts"],
      DEFAULT_VERIFY,
      loadProjectVerify(root),
      { platform: "win32" },
    );
    expect(fromProject).toEqual([
      { command: './check.sh "a b.ts"', kind: "custom", source: "project" },
    ]);
    expect(commandsOf(root, ["a b.ts"])).toEqual(["./check.sh 'a b.ts'"]);
    const mine = planVerification(
      root,
      ["a.ts"],
      { ...DEFAULT_VERIFY, commands: ["make ci"] },
      loadProjectVerify(root),
    );
    expect(mine).toEqual([{ command: "make ci", kind: "custom", source: "settings" }]);
  });

  it("plans nothing when nothing changed or nothing applies", () => {
    const root = project({ "README.md": "" });
    expect(commandsOf(root, [])).toEqual([]);
    expect(commandsOf(root, ["README.md"])).toEqual([]);
  });
});

describe("settings", () => {
  it("keeps sane values and drops the rest", () => {
    expect(
      normalizeVerifySettings({
        maxRounds: 99,
        timeoutSeconds: 1,
        scope: "x",
        commands: [" a ", 3, ""],
      }),
    ).toEqual({
      ...DEFAULT_VERIFY,
      commands: ["a"],
    });
    expect(normalizeVerifySettings({ enabled: false, maxRounds: 0 })).toMatchObject({
      enabled: false,
      maxRounds: 0,
    });
  });

  it("lets the project switch verification off or lower the rounds, never raise them", () => {
    expect(effectiveVerify(DEFAULT_VERIFY, { enabled: false }).enabled).toBe(false);
    expect(effectiveVerify(DEFAULT_VERIFY, { maxRounds: 1 }).maxRounds).toBe(1);
    expect(effectiveVerify({ ...DEFAULT_VERIFY, maxRounds: 2 }, { maxRounds: 9 }).maxRounds).toBe(
      2,
    );
    expect(effectiveVerify({ ...DEFAULT_VERIFY, enabled: false }, { enabled: true }).enabled).toBe(
      false,
    );
  });
});

describe("output handling", () => {
  it("reads the core's exit line", () => {
    expect(parseShellOutput("exit code 2\nboom")).toEqual({
      exitCode: 2,
      timedOut: false,
      body: "boom",
    });
    expect(parseShellOutput("timed out after 5 seconds\n…").timedOut).toBe(true);
  });

  it("keeps the error lines and the end of long output", () => {
    const noise = Array.from({ length: 400 }, (_, index) => `ok line ${index}`);
    noise[120] = "\u001b[31mFAIL src/a.test.ts > adds\u001b[0m";
    noise[121] = "AssertionError: expected 3 to be 4";
    const short = condense(noise.join("\n"), 1500);
    expect(short.length).toBeLessThanOrEqual(1500);
    expect(short).toContain("FAIL src/a.test.ts > adds");
    expect(short).toContain("expected 3 to be 4");
    expect(short).toContain("ok line 399");
    expect(short).not.toContain("\u001b[");
  });

  it("collects files from edits and from what commands changed", () => {
    const ran: ToolMessage = {
      role: "tool",
      toolCallId: "r",
      toolName: "shell_run",
      content: "exit code 0",
      isError: false,
      details: { changed: [{ path: "gen\\out.ts", kind: "added" }] },
    };
    expect(changedFiles([edited("a.ts"), ran, { ...edited("bad.ts"), isError: true }])).toEqual([
      "a.ts",
      "gen/out.ts",
    ]);
  });

  it("counts a merged subagent's files as the run's changes", () => {
    const merged: ToolMessage = {
      role: "tool",
      toolCallId: "m",
      toolName: "subagent_merge",
      content: "Merged 2 file(s)",
      isError: false,
      details: { reviews: [{ path: "src\\x.ts", snapshot: "s1" }, { path: "y.ts" }] },
    };
    // A finished delegate's files are still in its worktree: they do not count yet.
    const delegated: ToolMessage = {
      role: "tool",
      toolCallId: "d",
      toolName: "delegate",
      content: "[delegate sa-1]",
      isError: false,
      details: { subagent: { files: [{ path: "z.ts" }] } },
    };
    expect(changedFiles([merged, delegated])).toEqual(["src/x.ts", "y.ts"]);
  });
});

/** A runner that answers each command from a queue of outputs and remembers how it was asked. */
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

async function drain(generator: AsyncGenerator<VerifyProgress, VerifyVerdict, void>) {
  const steps: VerifyProgress[] = [];
  for (;;) {
    const next = await generator.next();
    if (next.done === true) return { steps, verdict: next.value };
    steps.push(next.value);
  }
}

const signal = new AbortController().signal;

describe("createVerifier", () => {
  const root = () =>
    project({ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) });

  it("fails with feedback, then passes once fixed", async () => {
    const { runner, calls } = fakeRunner([
      { content: "exit code 1\nFAIL a.test.ts\nexpected 1 to be 2", isError: false },
      { content: "exit code 0\nall good", isError: false },
    ]);
    const records: string[] = [];
    const verifier = createVerifier({
      root: root(),
      runner,
      settings: DEFAULT_VERIFY,
      record: (command, decision) => records.push(`${command}:${decision}`),
    });
    const first = await drain(verifier.check({ round: 1, results: [edited("a.ts")], signal }));
    expect(first.steps.map((step) => step.phase)).toEqual([
      "start",
      "command_start",
      "command_end",
    ]);
    expect(first.verdict).toMatchObject({
      status: "checked",
      report: { status: "failed", final: false },
    });
    const feedback = first.verdict.status === "checked" ? (first.verdict.feedback ?? "") : "";
    expect(feedback).toContain("Automatic verification failed");
    expect(feedback).toContain("expected 1 to be 2");
    expect(feedback).toContain("Do not delete, skip or weaken tests");
    const second = await drain(verifier.check({ round: 2, results: [edited("a.ts")], signal }));
    expect(second.verdict).toMatchObject({
      status: "checked",
      report: { status: "passed", final: true },
    });
    expect(calls[0]).toMatchObject({
      call: {
        name: "shell_run",
        arguments: { command: "npx --no-install vitest related --run a.ts", timeout_seconds: 600 },
      },
      preapproved: true,
      verification: true,
    });
    expect(records).toEqual([
      "npx --no-install vitest related --run a.ts:failed",
      "npx --no-install vitest related --run a.ts:passed",
    ]);
  });

  it("stops once the rounds are used up", async () => {
    const failing = { content: "exit code 1\nnope", isError: false };
    const { runner } = fakeRunner([failing, failing]);
    const verifier = createVerifier({
      root: root(),
      runner,
      settings: { ...DEFAULT_VERIFY, maxRounds: 1 },
    });
    const first = await drain(verifier.check({ round: 1, results: [edited("a.ts")], signal }));
    expect(first.verdict).toMatchObject({ report: { final: false } });
    const second = await drain(verifier.check({ round: 2, results: [edited("b.ts")], signal }));
    expect(second.verdict).toMatchObject({
      status: "checked",
      report: { status: "failed", final: true, note: "已自动修复 1 轮，验证仍未通过，已停下。" },
    });
    expect(second.verdict).not.toHaveProperty("feedback");
  });

  it("checks every file the run changed, not only the latest fix", async () => {
    const { runner, calls } = fakeRunner([{ content: "exit code 1\nx", isError: false }]);
    const verifier = createVerifier({ root: root(), runner, settings: DEFAULT_VERIFY });
    await drain(verifier.check({ round: 1, results: [edited("a.ts")], signal }));
    await drain(verifier.check({ round: 2, results: [edited("b.ts")], signal }));
    expect(calls[1]?.call.arguments.command).toBe(
      "npx --no-install vitest related --run a.ts b.ts",
    );
  });

  it("reports a failure the model left alone without running again", async () => {
    const { runner, calls } = fakeRunner([{ content: "exit code 1\nx", isError: false }]);
    const verifier = createVerifier({ root: root(), runner, settings: DEFAULT_VERIFY });
    await drain(verifier.check({ round: 1, results: [edited("a.ts")], signal }));
    const again = await drain(verifier.check({ round: 2, results: [], signal }));
    expect(calls).toHaveLength(1);
    expect(again.verdict).toMatchObject({ report: { status: "failed", final: true, round: 2 } });
  });

  it("stops at a command that could not run, without asking the model to fix it", async () => {
    const { runner } = fakeRunner([{ content: "Denied by policy: shell_run", isError: true }]);
    const verifier = createVerifier({ root: root(), runner, settings: DEFAULT_VERIFY });
    const { verdict } = await drain(
      verifier.check({ round: 1, results: [edited("a.ts")], signal }),
    );
    expect(verdict).toMatchObject({ report: { status: "blocked", final: true } });
    expect(verdict.status === "checked" && verdict.report.note).toContain("Denied by policy");
  });

  it("does not hand a timeout to the model", async () => {
    const { runner } = fakeRunner([{ content: "timed out after 600 seconds\n", isError: false }]);
    const verifier = createVerifier({ root: root(), runner, settings: DEFAULT_VERIFY });
    const { verdict } = await drain(
      verifier.check({ round: 1, results: [edited("a.ts")], signal }),
    );
    expect(verdict).toMatchObject({ report: { status: "failed", final: true } });
    expect(verdict).not.toHaveProperty("feedback");
  });

  it("never preapproves the commands the project file names", async () => {
    const dir = project({ ".kaelvik/verify.json": JSON.stringify({ commands: ["./ci.sh"] }) });
    const { runner, calls } = fakeRunner([]);
    const verifier = createVerifier({
      root: dir,
      runner,
      settings: DEFAULT_VERIFY,
      project: loadProjectVerify(dir) ?? {},
    });
    await drain(verifier.check({ round: 1, results: [edited("a.ts")], signal }));
    expect(calls[0]).toMatchObject({
      call: { arguments: { command: "./ci.sh" } },
      preapproved: false,
    });
  });

  it("does nothing when switched off or when nothing changed", async () => {
    const { runner, calls } = fakeRunner([]);
    const off = createVerifier({
      root: root(),
      runner,
      settings: { ...DEFAULT_VERIFY, enabled: false },
    });
    expect(
      (await drain(off.check({ round: 1, results: [edited("a.ts")], signal }))).verdict,
    ).toEqual({
      status: "skipped",
    });
    const on = createVerifier({ root: root(), runner, settings: DEFAULT_VERIFY });
    expect((await drain(on.check({ round: 1, results: [], signal }))).verdict).toEqual({
      status: "skipped",
    });
    expect(calls).toEqual([]);
  });

  it("summarizes a report as Markdown", () => {
    const text = verificationMarkdown({
      status: "failed",
      round: 4,
      maxRounds: 3,
      final: true,
      note: "已自动修复 3 轮，验证仍未通过，已停下。",
      commands: [
        {
          command: "pnpm test",
          kind: "test",
          status: "failed",
          exitCode: 1,
          ms: 1500,
          output: "secret output",
        },
      ],
    });
    expect(text).toContain("**自动验证：未通过**");
    expect(text).toContain("❌ `pnpm test` · 1.5 秒");
    // Output stays out of anything that leaves the machine.
    expect(text).not.toContain("secret output");
  });
});

const BINARY = resolve(
  import.meta.dirname,
  "../../../target/debug",
  process.platform === "win32" ? "kaelvik-core.exe" : "kaelvik-core",
);

describe("verification through the security core", () => {
  it("runs a check through the core, preapproved only where it is confined, and records it", async () => {
    const workspace = project({
      "package.json": JSON.stringify({ scripts: { test: 'node -e "process.exit(3)"' } }),
    });
    const asked: { confined: boolean; verification?: boolean }[] = [];
    const gateway = new CoreGateway({
      binary: BINARY,
      workspace,
      auditLog: join(workspace, "..", `${workspace.split(/[\\/]/).at(-1)}-audit.jsonl`),
      approve: async (request) => {
        asked.push({
          confined: request.confined,
          ...(request.verification === undefined ? {} : { verification: request.verification }),
        });
        return true;
      },
    });
    roots.push(join(workspace, "..", `${workspace.split(/[\\/]/).at(-1)}-audit.jsonl`));
    try {
      const verifier = createVerifier({
        root: workspace,
        runner: gateway,
        settings: { ...DEFAULT_VERIFY, commands: ['node -e "process.exit(3)"'] },
        record: (command, decision, detail) =>
          void gateway.recordVerification(command, decision, detail).catch(() => undefined),
      });
      const { verdict } = await drain(
        verifier.check({ round: 1, results: [edited("index.js")], signal }),
      );
      expect(verdict).toMatchObject({ report: { status: "failed", commands: [{ exitCode: 3 }] } });
      // Asked only where the core could not confine the command; then the card says it is a check.
      for (const request of asked) expect(request).toEqual({ confined: false, verification: true });
      await gateway.policy();
      const log = readFileSync(
        join(workspace, "..", `${workspace.split(/[\\/]/).at(-1)}-audit.jsonl`),
        "utf8",
      );
      expect(log).toContain('"tool":"shell_run"');
      expect(log).toMatch(/"decision":"failed".*"tool":"verify"/);
    } finally {
      await gateway.close();
    }
  });
});
