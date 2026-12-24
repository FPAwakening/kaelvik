import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import {
  executeBenchmark,
  fixtureEnvironment,
  parseArgs,
  readFixtureMetrics,
  runNodeTest,
  summarize,
} from "./bench/stability.mjs";

const temp = mkdtempSync(join(tmpdir(), "kaelvik-benchmark-tests-"));
after(() => rmSync(temp, { recursive: true, force: true }));
const fixture = (name, source) => {
  const file = join(temp, `${name}.test.mjs`);
  writeFileSync(file, source, "utf8");
  return file;
};
const test = (body) => `import { it } from "node:test";\n${body}`;
const command = ["scripts/bench/stability.mjs"];
const options = parseArgs(["--suite", "spending", "--repeat", "2", "--out", "never-created.json"]);

it("strictly accepts manifest suites, profiles and duplicates no work", () => {
  assert.deepEqual(parseArgs(["--list"]).selected, [
    "group-chat",
    "verify",
    "spending",
    "persistence",
    "security",
    "market",
    "context",
  ]);
  assert.deepEqual(
    parseArgs(["--profile", "extended", "--suite", "review", "--out", "report"]).selected,
    ["review"],
  );
  for (const args of [
    [],
    ["--out", "report", "--suite", "../secret"],
    ["--out", "report", "--suite", "group-chat,group-chat"],
    ["--out", "report", "--profile", "__proto__"],
    ["--out", "report", "--suite", "constructor"],
    ["--out", "report", "--suite", "review"],
    ["--out", "report", "--repeat", "0"],
    ["--out", "report", "--repeat", "1;extra"],
    ["--out", "report", "--repeat", "21"],
    ["--out", "report", "--repeat", "1", "--repeat", "2"],
    ["--out", "report", "--test-reporter", "anything"],
  ])
    assert.throws(() => parseArgs(args));
});

it("drops inherited API credentials, proxy, arbitrary runner and NODE_OPTIONS", () => {
  const env = fixtureEnvironment({
    PATH: "allowed",
    NODE_OPTIONS: "--import malware.mjs",
    OPENAI_API_KEY: "private",
    HTTPS_PROXY: "private",
    KAELVIK_E2E_APP: "other.exe",
    KAELVIK_STABILITY_METRICS_FILE: "other.jsonl",
    KAELVIK_CORE_BIN: "other-core.exe",
  });
  assert.equal(env.PATH, "allowed");
  for (const key of [
    "NODE_OPTIONS",
    "OPENAI_API_KEY",
    "HTTPS_PROXY",
    "KAELVIK_E2E_APP",
    "KAELVIK_STABILITY_METRICS_FILE",
    "KAELVIK_CORE_BIN",
  ])
    assert.equal(env[key], undefined);
  assert.equal(env.KAELVIK_E2E_FRESH, "1");
});

it("reports actual passing tests with numeric timings and no captured logs", async () => {
  const file = fixture(
    "pass",
    test('it("sensitive test label", () => console.log("secret-from-fixture"));'),
  );
  const result = await runNodeTest(file);
  assert.equal(result.status, "passed");
  assert.equal(result.summary.counts.passed, 1);
  assert.equal(result.tests.length, 1);
  assert.equal(result.tests[0].synthetic, false);
  assert.equal(result.fixtureMetrics.state, "notInstrumented");
  assert.ok(result.wallDurationMs >= 0);
  assert.doesNotMatch(
    JSON.stringify(result),
    /secret-from-fixture|sensitive test label|kaelvik-benchmark-tests/,
  );
});

it("rejects zero tests including Node's synthetic file-level pass", async () => {
  const result = await runNodeTest(fixture("empty", ""));
  assert.equal(result.status, "zero-tests");
  assert.equal(
    result.tests.every((row) => row.synthetic),
    true,
  );
});

it("rejects failed, skipped, todo, missing, and a forced process exit", async () => {
  const fail = await runNodeTest(
    fixture("fail", test('it("fail", () => { throw new Error("token=private-unredacted") });')),
  );
  assert.equal(fail.status, "failed");
  assert.equal(fail.summary.counts.failed, 1);
  assert.doesNotMatch(JSON.stringify(fail), /token=private-unredacted/);
  const skip = await runNodeTest(
    fixture("skip", test('it("ok", () => {}); it("skip", {skip:true}, () => {});')),
  );
  assert.equal(skip.status, "incomplete");
  assert.equal(skip.summary.counts.skipped, 1);
  const todo = await runNodeTest(fixture("todo", test('it("future", {todo:true}, () => {});')));
  assert.equal(todo.status, "incomplete");
  assert.notEqual((await runNodeTest(join(temp, "missing.test.mjs"))).status, "passed");
  assert.notEqual((await runNodeTest(fixture("exit", "process.exit(3);"))).status, "passed");
});

it("timeouts and cancellation fail closed", async () => {
  const file = fixture(
    "stalled",
    test('it("stall", async () => { await new Promise(resolve => setTimeout(resolve, 20000)); });'),
  );
  const result = await runNodeTest(file, { timeoutMs: 300 });
  assert.equal(result.status, "timeout");
  const controller = new AbortController();
  controller.abort();
  const cancelled = await runNodeTest(file, { signal: controller.signal });
  assert.equal(cancelled.status, "cancelled");
});

it("collects numeric fixture metrics and rejects malformed or out-of-bounds values", async () => {
  const write = (value) =>
    fixture(
      "metrics",
      `import { it } from "node:test"; import {writeFileSync} from "node:fs"; it("metrics",()=>{writeFileSync(process.env.KAELVIK_STABILITY_METRICS_FILE,${JSON.stringify(value)});});`,
    );
  const line = JSON.stringify({
    durationMs: 20,
    firstEventMs: 10,
    status: 200,
    promptTokens: 4,
    completionTokens: 8,
    finished: true,
    hidden: "sensitive-data",
  });
  const run = await runNodeTest(write(line));
  assert.equal(run.status, "passed");
  assert.equal(run.fixtureMetrics.state, "instrumented");
  assert.equal(run.fixtureMetrics.requests.length, 1);
  assert.doesNotMatch(JSON.stringify(run), /sensitive-data|KAELVIK_STABILITY_METRICS_FILE/);
  const invalid = await runNodeTest(write('{"durationMs": -2}'));
  assert.equal(invalid.status, "invalid-metrics");
  const oversize = join(temp, "oversize.jsonl");
  writeFileSync(oversize, "x".repeat(2 * 1024 * 1024 + 1));
  assert.deepEqual(readFixtureMetrics(oversize), { state: "invalid", requests: [] });
});

it("only all scheduled repeated workloads can pass; missing and changed build fail", async () => {
  const fake = async () => ({
    status: "passed",
    wallDurationMs: 10,
    summary: {
      counts: {
        tests: 1,
        passed: 1,
        failed: 0,
        cancelled: 0,
        skipped: 0,
        todo: 0,
        suites: 0,
      },
    },
    tests: [],
    fixtureMetrics: {
      state: "instrumented",
      requests: [
        {
          durationMs: 20,
          firstEventMs: 5,
          status: 200,
          promptTokens: 3,
          completionTokens: 4,
          finished: true,
        },
      ],
    },
  });
  const deps = { run: fake, check: () => [], fingerprint: () => ({ sha256: "stable", files: {} }) };
  const report = await executeBenchmark(options, deps);
  assert.equal(report.summary.passedGate, true);
  assert.equal(report.summary.planned, 2);
  assert.equal(report.summary.stabilityRate, 1);
  assert.equal(report.summary.fixtureMetrics.requests, 2);
  assert.equal(report.summary.fixtureMetrics.promptTokens, 6);
  assert.equal(report.summary.fixtureMetrics.p95FirstEventMs, 5);
  const partial = summarize(report.runs.slice(0, 1), options.selected, options.repeat);
  assert.equal(partial.passedGate, false);
  assert.equal(partial.stabilityRate, 0.5);
  const absent = await executeBenchmark(options, { ...deps, check: () => ["missing build"] });
  assert.equal(absent.summary.passedGate, false);
  assert.equal(absent.runs.length, 0);
  let version = 0;
  const changed = await executeBenchmark(options, {
    ...deps,
    fingerprint: () => ({ sha256: String(++version) }),
  });
  assert.equal(changed.summary.passedGate, false);
  assert.equal(changed.artifactsUnchanged, false);
});

it("never overwrites an existing report and validates list without a report", () => {
  const path = join(temp, "existing.json");
  writeFileSync(path, "old content");
  const response = spawnSync(process.execPath, [...command, "--out", path, "--suite", "spending"], {
    encoding: "utf8",
  });
  assert.equal(response.status, 2);
  assert.equal(readFileSync(path, "utf8"), "old content");
  const list = spawnSync(process.execPath, [...command, "--list"], { encoding: "utf8" });
  assert.equal(list.status, 0);
  assert.ok(JSON.parse(list.stdout).profiles.p0.length > 0);
});
