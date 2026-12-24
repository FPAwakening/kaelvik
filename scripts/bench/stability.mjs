import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const reporter = join(root, "scripts/bench/stability-reporter.mjs");
const e2e = join(root, "apps/desktop/e2e");
const LIMIT_MS = 600_000;
const MAX_REPORT_BYTES = 2 * 1024 * 1024;
const TEST_COUNTS = ["tests", "passed", "failed", "cancelled", "skipped", "todo", "suites"];

export const suites = Object.freeze({
  "group-chat": [
    "group-chat",
    "group-resilience",
    "group-audit",
    "group-history",
    "group-dependencies",
    "group-meeting-link",
  ],
  verify: ["verify", "subagents-verify"],
  spending: ["spending"],
  persistence: ["pause", "stalled", "send-persist", "stability-recovery"],
  security: ["trust", "masking", "org"],
  market: ["market-community-roundtrip", "market-runtime"],
  context: ["horon-context", "context-inspect", "sessions-long"],
  meetings: ["meeting-context", "meeting-interrupt", "meeting-writable"],
  projects: ["projects-concurrency", "parallel"],
  review: ["review-parallel", "review-rollback"],
  hooks: ["hooks-agents", "memory-rules"],
  "market-developer": ["market-dev", "market-dev-live", "market-author"],
  "horon-sync": ["horon-sync"],
  interaction: ["attachments", "browser"],
});
const p0 = ["group-chat", "verify", "spending", "persistence", "security", "market", "context"];
export const profiles = Object.freeze({ p0, extended: Object.keys(suites) });

export function parseArgs(args) {
  const options = { profile: "p0", repeat: 1, list: false };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (!["--profile", "--repeat", "--out", "--suite", "--list"].includes(key) || seen.has(key))
      throw new Error("Unknown or repeated option");
    seen.add(key);
    if (key === "--list") {
      options.list = true;
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error("Missing option value");
    if (key === "--profile") {
      if (!Object.hasOwn(profiles, value)) throw new Error("Unknown profile");
      options.profile = value;
    } else if (key === "--repeat") {
      if (!/^(?:[1-9]|1[0-9]|20)$/.test(value)) throw new Error("Repeat must be 1 through 20");
      options.repeat = Number(value);
    } else if (key === "--out") {
      options.out = value;
    } else {
      options.selected = value.split(",");
      if (
        options.selected.some((id) => !Object.hasOwn(suites, id)) ||
        new Set(options.selected).size !== options.selected.length
      )
        throw new Error("Unknown or repeated suite");
    }
  }
  if (!options.list && !options.out)
    throw new Error("--out is required; specify a new report file");
  options.selected ??= profiles[options.profile];
  if (options.selected.some((id) => !profiles[options.profile].includes(id)))
    throw new Error("Selected suite is not in this profile");
  return options;
}

// Do not inherit model endpoints, NODE_OPTIONS, custom E2E launchers, logs, API keys, or proxies.
const environmentKeys = new Set([
  "PATH",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "HOME",
  "TMP",
  "TEMP",
  "TMPDIR",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "SHELL",
]);
export function fixtureEnvironment(source = process.env) {
  return {
    ...Object.fromEntries(
      Object.entries(source).filter(([key]) => environmentKeys.has(key.toUpperCase())),
    ),
    KAELVIK_E2E_FRESH: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function integer(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
function duration(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function readResult(raw) {
  try {
    const data = JSON.parse(raw);
    const { summary, tests } = data;
    const count = summary?.counts;
    if (
      data.schemaVersion !== 1 ||
      typeof summary?.success !== "boolean" ||
      !duration(summary.durationMs) ||
      !count ||
      TEST_COUNTS.some((key) => !integer(count[key])) ||
      !Array.isArray(tests) ||
      tests.some(
        (test, i) =>
          test.ordinal !== i + 1 ||
          typeof test.synthetic !== "boolean" ||
          !/^[a-f0-9]{16}$/.test(test.nameHash) ||
          (test.line !== null && !integer(test.line)) ||
          (test.column !== null && !integer(test.column)) ||
          !duration(test.durationMs) ||
          !["pass", "fail", "skip", "todo"].includes(test.status),
      )
    )
      return undefined;
    if (
      count.tests !== tests.length ||
      count.tests !== count.passed + count.failed + count.cancelled + count.skipped + count.todo ||
      count.passed !== tests.filter((test) => test.status === "pass").length ||
      count.skipped !== tests.filter((test) => test.status === "skip").length ||
      count.todo !== tests.filter((test) => test.status === "todo").length ||
      count.failed + count.cancelled !== tests.filter((test) => test.status === "fail").length
    )
      return undefined;
    // Reconstruct the report; unexpected JSON keys/values never reach it.
    return {
      summary: {
        success: summary.success,
        durationMs: summary.durationMs,
        counts: Object.fromEntries(TEST_COUNTS.map((key) => [key, count[key]])),
      },
      tests: tests.map(({ ordinal, synthetic, nameHash, line, column, durationMs, status }) => ({
        ordinal,
        synthetic,
        nameHash,
        line,
        column,
        durationMs,
        status,
      })),
    };
  } catch {
    return undefined;
  }
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    // Use the OS-provided executable, never the repository or a shell-selected binary.
    const program = join(
      process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows",
      "System32/taskkill.exe",
    );
    const killer = spawn(program, ["/F", "/T", "/PID", String(child.pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => child.kill());
    killer.on("close", (code) => {
      if (code !== 0 && child.exitCode === null) child.kill();
    });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

export function readFixtureMetrics(file) {
  if (!existsSync(file)) return { state: "notInstrumented", requests: [] };
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_REPORT_BYTES) throw new Error();
    const raw = readFileSync(file, "utf8");
    if (Buffer.byteLength(raw) > MAX_REPORT_BYTES) throw new Error();
    const lines = raw.trim() ? raw.trim().split(/\r?\n/) : [];
    if (lines.length > 10000) throw new Error();
    const requests = lines.map((line) => {
      const row = JSON.parse(line);
      if (
        !duration(row.durationMs) ||
        (row.firstEventMs !== null &&
          (!duration(row.firstEventMs) || row.firstEventMs > row.durationMs)) ||
        !integer(row.status) ||
        (row.status !== 0 && (row.status < 100 || row.status > 599)) ||
        typeof row.finished !== "boolean" ||
        !integer(row.promptTokens) ||
        row.promptTokens > 100_000_000 ||
        !integer(row.completionTokens) ||
        row.completionTokens > 100_000_000
      )
        throw new Error();
      const { durationMs, firstEventMs, status, finished, promptTokens, completionTokens } = row;
      return { durationMs, firstEventMs, status, finished, promptTokens, completionTokens };
    });
    return { state: "instrumented", requests };
  } catch {
    return { state: "invalid", requests: [] };
  }
}
function metricsSummary(runs) {
  const requests = runs.flatMap((run) => run.fixtureMetrics?.requests ?? []);
  const first = requests.map((row) => row.firstEventMs).filter(duration);
  const elapsed = requests.map((row) => row.durationMs);
  return {
    instrumentedRuns: runs.filter((run) => run.fixtureMetrics?.state === "instrumented").length,
    nonInstrumentedRuns: runs.filter((run) => run.fixtureMetrics?.state === "notInstrumented")
      .length,
    invalidRuns: runs.filter((run) => run.fixtureMetrics?.state === "invalid").length,
    requests: requests.length,
    finished: requests.filter((row) => row.finished).length,
    interrupted: requests.filter((row) => !row.finished && row.status < 400).length,
    httpErrors: requests.filter((row) => row.status >= 400).length,
    promptTokens: requests.reduce((n, row) => n + row.promptTokens, 0),
    completionTokens: requests.reduce((n, row) => n + row.completionTokens, 0),
    p50FirstEventMs: percentile(first, 0.5),
    p95FirstEventMs: percentile(first, 0.95),
    p50DurationMs: percentile(elapsed, 0.5),
    p95DurationMs: percentile(elapsed, 0.95),
  };
}

/** Only the fixed manifest calls this with an E2E path; exported separately for isolated runner tests. */
export function runNodeTest(
  file,
  { timeoutMs = LIMIT_MS, signal, env = fixtureEnvironment(), cwd = root } = {},
) {
  return new Promise((done) => {
    const start = performance.now();
    let stdout = "";
    let issue;
    let settled = false;
    let watchdog;
    let child;
    const metricsDir = mkdtempSync(join(tmpdir(), "kaelvik-stability-"));
    const metricsFile = join(metricsDir, "metrics.jsonl");
    const finish = (code = null, exitSignal = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(watchdog);
      signal?.removeEventListener("abort", cancel);
      const result = readResult(stdout);
      const fixtureMetrics = readFixtureMetrics(metricsFile);
      try {
        rmSync(metricsDir, { recursive: true, force: true });
      } catch {
        /* no report data is lost */
      }
      let status = issue ?? (fixtureMetrics.state === "invalid" ? "invalid-metrics" : undefined);
      if (!status) {
        if (!result) status = "invalid-report";
        else if (code !== 0 || exitSignal || !result.summary.success) status = "failed";
        else if (!result.summary.counts.tests || result.tests.every((test) => test.synthetic))
          status = "zero-tests";
        else if (
          result.summary.counts.skipped ||
          result.summary.counts.todo ||
          result.summary.counts.cancelled
        )
          status = "incomplete";
        else if (result.summary.counts.passed !== result.summary.counts.tests) status = "failed";
        else status = "passed";
      }
      done({
        status,
        wallDurationMs: performance.now() - start,
        exitCode: Number.isSafeInteger(code) ? code : null,
        signalled: exitSignal !== null,
        fixtureMetrics,
        ...(result ?? { summary: null, tests: [] }),
      });
    };
    const stop = (reason) => {
      if (settled || issue) return;
      issue = reason;
      if (child) {
        killTree(child);
        // A lost descendant may retain stdout even after the runner is dead.
        watchdog = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          finish();
        }, 10_000);
      } else {
        finish();
      }
    };
    const cancel = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    if (signal?.aborted) {
      cancel();
      return;
    }
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      child = spawn(
        process.execPath,
        ["--test", "--test-concurrency=1", "--test-reporter", pathToFileURL(reporter).href, file],
        {
          cwd,
          env: { ...env, KAELVIK_STABILITY_METRICS_FILE: metricsFile },
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        if (issue) return;
        stdout += chunk;
        if (Buffer.byteLength(stdout) > MAX_REPORT_BYTES) stop("oversize-report");
      });
      child.on("error", () => {
        issue ??= "spawn-error";
        finish();
      });
      child.on("close", (code, exitSignal) => finish(code, exitSignal));
    } catch {
      issue = "spawn-error";
      finish();
    }
  });
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1];
}

function aggregate(runs, planned) {
  const passed = runs.filter((run) => run.status === "passed").length;
  const counts = Object.fromEntries(TEST_COUNTS.map((key) => [key, 0]));
  const statuses = {};
  for (const run of runs) {
    statuses[run.status] = (statuses[run.status] ?? 0) + 1;
    if (run.summary) {
      for (const key of TEST_COUNTS) counts[key] += run.summary.counts[key];
    }
  }
  const durations = runs.map((run) => run.wallDurationMs).filter(duration);
  return {
    planned,
    completed: runs.length,
    passed,
    stabilityRate: planned ? passed / planned : null,
    passedGate: planned > 0 && runs.length === planned && passed === planned,
    statuses,
    counts,
    fixtureMetrics: metricsSummary(runs),
    p50DurationMs: percentile(durations, 0.5),
    p95DurationMs: percentile(durations, 0.95),
  };
}

export function summarize(runs, selected, repeat) {
  const workloads = selected.flatMap((suite) =>
    suites[suite].map((file) => {
      const samples = runs.filter((run) => run.suite === suite && run.file === `${file}.test.mjs`);
      return { suite, file: `${file}.test.mjs`, ...aggregate(samples, repeat) };
    }),
  );
  const bySuite = selected.map((suite) => ({
    suite,
    ...aggregate(
      runs.filter((run) => run.suite === suite),
      suites[suite].length * repeat,
    ),
  }));
  return {
    ...aggregate(runs, workloads.length * repeat),
    workloads,
    bySuite,
  };
}

export function preflight(selected) {
  const required = [
    "apps/desktop/out/main/index.js",
    "apps/desktop/out/preload/index.cjs",
    "apps/desktop/out/renderer/index.html",
    `target/debug/kaelvik-core${process.platform === "win32" ? ".exe" : ""}`,
    "apps/desktop/node_modules/electron/package.json",
    ...selected.flatMap((suite) =>
      suites[suite].map((file) => `apps/desktop/e2e/${file}.test.mjs`),
    ),
  ];
  return required.filter((file) => !existsSync(join(root, file)));
}

function hashFile(relative) {
  return createHash("sha256")
    .update(readFileSync(join(root, relative)))
    .digest("hex");
}

export function artifactFingerprint() {
  const files = {};
  function walk(relative) {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      const file = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) files[file] = hashFile(file);
    }
  }
  walk("apps/desktop/out");
  // Freeze the assertions and fixture wire behavior as well as the binaries under test.
  for (const entry of readdirSync(e2e, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".mjs")) {
      const file = `apps/desktop/e2e/${entry.name}`;
      files[file] = hashFile(file);
    }
  }
  walk("apps/desktop/e2e/fixtures");
  for (const file of ["scripts/bench/stability.mjs", "scripts/bench/stability-reporter.mjs"])
    files[file] = hashFile(file);
  const core = `target/debug/kaelvik-core${process.platform === "win32" ? ".exe" : ""}`;
  files[core] = hashFile(core);
  const ordered = Object.fromEntries(
    Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return {
    sha256: createHash("sha256").update(JSON.stringify(ordered)).digest("hex"),
    files: ordered,
  };
}

export async function executeBenchmark(
  options,
  {
    signal,
    run = runNodeTest,
    check = preflight,
    fingerprint = artifactFingerprint,
    onProgress,
  } = {},
) {
  const start = new Date();
  const runs = [];
  const missing = check(options.selected);
  let artifacts = null;
  if (!missing.length) {
    try {
      artifacts = fingerprint();
    } catch {
      /* missing or unreadable build */
    }
  }
  const available = !missing.length && artifacts !== null;
  if (available) {
    for (let repeat = 1; repeat <= options.repeat; repeat++) {
      for (const suite of options.selected) {
        for (const file of suites[suite]) {
          if (signal?.aborted) break;
          let result;
          try {
            result = await run(join(e2e, `${file}.test.mjs`), { signal });
          } catch {
            result = {
              status: "runner-error",
              wallDurationMs: null,
              exitCode: null,
              signalled: false,
              fixtureMetrics: { state: "notInstrumented", requests: [] },
              summary: null,
              tests: [],
            };
          }
          const observed = { suite, file: `${file}.test.mjs`, repeat, ...result };
          runs.push(observed);
          onProgress?.(observed);
        }
      }
    }
  }
  let unchanged = false;
  if (available) {
    try {
      unchanged = artifacts.sha256 === fingerprint().sha256;
    } catch {
      /* changed build */
    }
  }
  const summary = summarize(runs, options.selected, options.repeat);
  return {
    schemaVersion: 1,
    kind: "kaelvik-stability-benchmark",
    startedAt: start.toISOString(),
    finishedAt: new Date().toISOString(),
    platform: process.platform,
    architecture: process.arch,
    node: process.version,
    model: "isolated-scripted-fixture",
    profile: options.profile,
    repetition: options.repeat,
    selected: options.selected,
    preflight: { ok: available, missing, build: "pnpm build && cargo build -p kaelvik-core" },
    artifacts,
    artifactsUnchanged: unchanged,
    cancelled: signal?.aborted === true,
    summary: {
      ...summary,
      passedGate: available && unchanged && !signal?.aborted && summary.passedGate,
    },
    runs,
  };
}

function usage() {
  return "Usage: node scripts/bench/stability.mjs [--profile p0|extended] [--repeat 1..20] --out NEW_FILE [--suite ID[,ID]] [--list]";
}

async function main(args) {
  let options;
  try {
    options = parseArgs(args);
  } catch (error) {
    console.error(error.message);
    console.error(usage());
    return 2;
  }
  if (options.list) {
    console.log(JSON.stringify({ profiles, suites }, null, 2));
    return 0;
  }
  let fd;
  try {
    fd = openSync(options.out, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch {
    console.error("Cannot create report; the path must be new and its parent must exist.");
    return 2;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const report = await executeBenchmark(options, {
      signal: controller.signal,
      onProgress: (workload) => {
        console.error(
          [
            workload.repeat,
            workload.suite,
            workload.file,
            workload.status,
            workload.wallDurationMs === null ? "n/a" : `${Math.round(workload.wallDurationMs)}ms`,
          ].join(" "),
        );
      },
    });
    writeFileSync(fd, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    if (!report.preflight.ok) {
      console.error(
        "Preflight missing required build or fixture files. Run pnpm build && cargo build -p kaelvik-core first.",
      );
      console.error(report.preflight.missing.join("\n"));
    }
    console.log(
      `Workloads: ${report.summary.passed}/${report.summary.planned} passed; gate ${report.summary.passedGate ? "PASS" : "FAIL"}`,
    );
    return report.summary.passedGate ? 0 : 1;
  } catch {
    console.error("Benchmark failed before completing the report.");
    return 1;
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    closeSync(fd);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
