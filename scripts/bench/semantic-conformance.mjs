import { createHash } from "node:crypto";
import {
  closeSync,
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
import { fileURLToPath, pathToFileURL } from "node:url";
import { artifactFingerprint, fixtureEnvironment, runNodeTest } from "./stability.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const directory = join(root, "apps/desktop/e2e");
const HASH = /^[0-9a-f]{64}$/;
const MAX_REPORT = 1_048_576;

// This fixed manifest is the set of required observations, not a discovery of whatever happened to run.
export const required = Object.freeze({
  "mcp-hooks": [
    "before-tool-equivalence",
    "hook-revoked",
    "mcp-allowed-equivalence",
    "mcp-refused-equivalence",
    "mcp-restricted",
    "mcp-revoked-during-approval",
    "mcp-untrusted-output",
  ],
  specialists: [
    "read-only-equivalence",
    "revoked-specialist",
    "sop-equivalence",
    "sop-cancel-revoke",
  ],
  memory: ["context-partial-recovery", "confirmed-deny-rule", "horon-selection-revocation"],
  integrations: ["market.signature-off", "market.lifecycle", "magpie.catalog", "magpie.managed"],
});

function keys(value, expected) {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === expected.length &&
    expected.every((key) => Object.hasOwn(value, key))
  );
}

function isHash(value) {
  return typeof value === "string" && HASH.test(value);
}

function descriptor(value) {
  return (
    keys(value, ["type", "sha256"]) &&
    (value.type === "missing"
      ? value.sha256 === null
      : ["null", "array", "object", "string", "number", "boolean"].includes(value.type) &&
        isHash(value.sha256))
  );
}

export function readObservations(file, ids) {
  if (!existsSync(file)) return { status: "missing-observations", observations: [], missing: ids };
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_REPORT) throw new Error();
    const raw = readFileSync(file, "utf8");
    if (Buffer.byteLength(raw) > MAX_REPORT || !raw.trim()) throw new Error();
    const seen = new Set();
    const records = raw
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const o = JSON.parse(line);
        if (
          !keys(o, [
            "id",
            "normalizer",
            "inputHash",
            "expectedHash",
            "actualHash",
            "equal",
            "differences",
          ]) ||
          typeof o.id !== "string" ||
          !ids.includes(o.id) ||
          seen.has(o.id) ||
          o.normalizer !== "canonical-json-v1" ||
          !isHash(o.inputHash) ||
          !isHash(o.expectedHash) ||
          !isHash(o.actualHash) ||
          typeof o.equal !== "boolean" ||
          o.equal !== (o.expectedHash === o.actualHash) ||
          !Array.isArray(o.differences) ||
          o.differences.length > 40 ||
          (o.equal ? o.differences.length !== 0 : o.differences.length === 0)
        )
          throw new Error();
        const differences = o.differences.map((d) => {
          if (
            !keys(d, ["path", "expected", "actual"]) ||
            typeof d.path !== "string" ||
            d.path.length > 2600 ||
            !/^\$(?:\/[a-zA-Z0-9_-]+)*$/.test(d.path) ||
            !descriptor(d.expected) ||
            !descriptor(d.actual) ||
            (d.expected.type === d.actual.type && d.expected.sha256 === d.actual.sha256)
          )
            throw new Error();
          return {
            path: d.path,
            expected: { type: d.expected.type, sha256: d.expected.sha256 },
            actual: { type: d.actual.type, sha256: d.actual.sha256 },
          };
        });
        seen.add(o.id);
        return {
          id: o.id,
          normalizer: o.normalizer,
          inputHash: o.inputHash,
          expectedHash: o.expectedHash,
          actualHash: o.actualHash,
          equal: o.equal,
          differences,
        };
      });
    const missing = ids.filter((id) => !seen.has(id));
    return {
      status: records.some((o) => !o.equal)
        ? "semantic-difference"
        : missing.length
          ? "incomplete-observations"
          : "passed",
      observations: records,
      missing,
    };
  } catch {
    // A malformed stream is never forwarded or accepted as evidence.
    return { status: "invalid-observations", observations: [], missing: ids };
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function semanticArtifacts() {
  const present = Object.keys(required).map(
    (suite) => `apps/desktop/e2e/conformance-${suite}.test.mjs`,
  );
  for (const name of present)
    if (!lstatSync(join(root, name)).isFile()) throw new Error("Missing fixture");
  const { files } = artifactFingerprint();
  function walk(relative) {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      const file = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) files[file] = sha256(readFileSync(join(root, file)));
      else throw new Error("Unexpected build entry");
    }
  }
  for (const name of ["agent-runtime", "engine", "extensions", "i18n", "protocol"])
    walk(`packages/${name}/dist`);
  for (const name of [
    "scripts/bench/semantic-conformance.mjs",
    "package.json",
    "pnpm-lock.yaml",
    "apps/desktop/package.json",
    "apps/desktop/node_modules/electron/package.json",
  ])
    files[name] = sha256(readFileSync(join(root, name)));
  const ordered = Object.fromEntries(
    Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return {
    desktopVersion: JSON.parse(readFileSync(join(root, "apps/desktop/package.json"), "utf8"))
      .version,
    sha256: sha256(JSON.stringify(ordered)),
    files: ordered,
  };
}

export async function runObservationFile(file, ids, { run = runNodeTest, signal, cwd } = {}) {
  const temporary = mkdtempSync(join(tmpdir(), "kaelvik-conformance-"));
  const observationFile = join(temporary, "observations.jsonl");
  try {
    let test;
    try {
      test = await run(file, {
        signal,
        cwd,
        env: { ...fixtureEnvironment(), KAELVIK_CONFORMANCE_OBSERVATIONS: observationFile },
      });
    } catch {
      test = { status: "runner-error", summary: null, tests: [] };
    }
    const evidence = readObservations(observationFile, ids);
    const status = test.status !== "passed" ? test.status : evidence.status;
    return { status, test, evidence };
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}

export function parseArguments(args) {
  const options = { repeat: 1 };
  const seen = new Set();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (seen.has(key) || !value || value.startsWith("--"))
      throw new Error("Invalid conformance options");
    seen.add(key);
    if (key === "--out") options.out = value;
    else if (key === "--repeat" && /^[1-5]$/.test(value)) options.repeat = Number(value);
    else throw new Error("Invalid conformance options");
  }
  if (!options.out)
    throw new Error(
      "Usage: node scripts/bench/semantic-conformance.mjs --out NEW_FILE [--repeat 1..5]",
    );
  return options;
}

export async function executeConformance({
  signal,
  onProgress,
  run = runObservationFile,
  fingerprint = semanticArtifacts,
  manifest = required,
  repeat = 1,
} = {}) {
  const start = new Date().toISOString();
  const suites = Object.entries(manifest);
  let artifacts = null;
  try {
    if (
      Number.isInteger(repeat) &&
      repeat >= 1 &&
      repeat <= 5 &&
      suites.length &&
      suites.every(([, ids]) => ids.length && new Set(ids).size === ids.length)
    )
      artifacts = fingerprint();
  } catch {
    /* fail closed on missing build */
  }
  const results = [];
  if (artifacts) {
    for (let iteration = 1; iteration <= repeat; iteration++)
      for (const [suite, ids] of suites) {
        if (signal?.aborted) break;
        const file = `conformance-${suite}.test.mjs`;
        let result;
        try {
          result = await run(
            join(directory, file),
            ids.map((id) => `${suite}.${id}`),
            { signal },
          );
        } catch {
          result = { status: "runner-error", test: null, evidence: null };
        }
        const row = { iteration, suite, file, ...result };
        results.push(row);
        onProgress?.(row);
      }
  }
  let unchanged = false;
  if (artifacts) {
    try {
      unchanged = artifacts.sha256 === fingerprint().sha256;
    } catch {
      /* unreadable build after run */
    }
  }
  const planned = suites.reduce((n, [, ids]) => n + ids.length, 0) * repeat;
  const plannedSuites = suites.length * repeat;
  const observations = results.flatMap((row) => row.evidence?.observations ?? []);
  const passed = observations.filter((row) => row.equal).length;
  const first = new Map();
  const inconsistent = new Set();
  for (const o of observations) {
    const signature = [o.inputHash, o.expectedHash].join(":");
    if (!first.has(o.id)) first.set(o.id, signature);
    else if (first.get(o.id) !== signature) inconsistent.add(o.id);
  }
  return {
    schemaVersion: 1,
    kind: "kaelvik-semantic-conformance",
    model: "isolated-scripted-fixture",
    startedAt: start,
    finishedAt: new Date().toISOString(),
    platform: process.platform,
    architecture: process.arch,
    node: process.version,
    normalization: "canonical-json-v1",
    artifacts,
    artifactsUnchanged: unchanged,
    manifest,
    repeat,
    inconsistentCases: [...inconsistent].sort(),
    cancelled: signal?.aborted === true,
    summary: {
      plannedSuites,
      completedSuites: results.length,
      passedSuites: results.filter((row) => row.status === "passed").length,
      plannedObservations: planned,
      observed: observations.length,
      matchingObservations: passed,
      passedGate:
        !!artifacts &&
        unchanged &&
        !signal?.aborted &&
        planned > 0 &&
        passed === planned &&
        observations.length === planned &&
        results.length === plannedSuites &&
        !inconsistent.size &&
        results.every((row) => row.status === "passed"),
    },
    pending: [
      "natural-language-equivalence",
      "unseen-third-party-versions",
      "live-model-quality",
      "other-platforms",
    ],
    results,
  };
}

async function main(args) {
  let options;
  try {
    options = parseArguments(args);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  let fd;
  try {
    fd = openSync(options.out, "wx", 0o600);
  } catch {
    console.error("Cannot create report; choose a new file in an existing directory.");
    return 2;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const report = await executeConformance({
      signal: controller.signal,
      repeat: options.repeat,
      onProgress: (row) => {
        console.log(
          `${row.iteration} ${row.suite}: ${row.status}; evidence=${row.evidence?.observations.length ?? 0}`,
        );
      },
    });
    writeFileSync(fd, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    const s = report.summary;
    console.log(
      `Conformance: ${s.matchingObservations}/${s.plannedObservations} matched; gate ${s.passedGate ? "PASS" : "FAIL"}`,
    );
    return s.passedGate ? 0 : 1;
  } catch {
    console.error("Conformance interrupted before a complete report was produced.");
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
