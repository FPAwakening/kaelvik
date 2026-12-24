import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonical, fingerprint, prove } from "../apps/desktop/e2e/semantic-observation.mjs";
import {
  executeConformance,
  parseArguments,
  readObservations,
  runObservationFile,
} from "./bench/semantic-conformance.mjs";

const helper = new URL("../apps/desktop/e2e/semantic-observation.mjs", import.meta.url).href;
const id = "fixture.check";
const hash = "a".repeat(64);

function fixture(fn) {
  const temp = mkdtempSync(join(tmpdir(), "kaelvik-conformance-test-"));
  try {
    return fn(temp);
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
}

async function runSource(t, source) {
  const directory = mkdtempSync(join(tmpdir(), "kaelvik-conformance-run-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const file = join(directory, "synthetic.test.mjs");
  writeFileSync(
    file,
    `import {test} from "node:test"; import {prove} from ${JSON.stringify(helper)};\n${source}`,
  );
  return runObservationFile(file, [id], { cwd: directory });
}
const proof =
  'prove({id:"fixture.check",input:{command:"fixture"},expected:{steps:["read","review"],allowed:false},actual:{allowed:false,steps:["read","review"]}});';

test("canonical JSON keeps value, order, case, whitespace and presence distinctions", () => {
  assert.equal(canonical({ b: 1, a: false }), canonical({ a: false, b: 1 }));
  for (const [a, b] of [
    [
      ["a", "b"],
      ["b", "a"],
    ],
    [" a", "a"],
    ["a", "A"],
    [{ x: null }, {}],
    [1, "1"],
  ]) {
    assert.notEqual(fingerprint(a), fingerprint(b));
  }
  const sparse = [1, 2, 3];
  Reflect.deleteProperty(sparse, "1");
  for (const value of [
    undefined,
    NaN,
    Infinity,
    -0,
    new Date(),
    { a: undefined },
    sparse,
    { [Symbol("extra")]: true },
  ]) {
    assert.throws(() => canonical(value));
  }
  assert.throws(() => canonical(Object.defineProperty({}, "hidden", { value: 1 })));
});

test("verify directly without a report file", () => {
  const result = prove({
    id,
    input: { a: 1 },
    expected: { roles: ["user"] },
    actual: { roles: ["user"] },
  });
  assert.equal(result.equal, true);
  assert.throws(
    () => prove({ id, input: 1, expected: [1, 2], actual: [2, 1] }),
    /failed at \$\/0, \$\/1/,
  );
});

test("real runner requires matching evidence; no escaping by merely passing a test", async (t) => {
  const result = await runSource(t, `test("valid", () => { ${proof} });`);
  assert.equal(result.status, "passed");
  assert.equal(result.evidence.observations[0].id, id);
  assert.equal(result.evidence.observations[0].equal, true);
  const absent = await runSource(t, 'test("no observation", () => {});');
  assert.equal(absent.status, "missing-observations");
  const skip = await runSource(t, 'test("skip", {skip:true}, () => {});');
  assert.equal(skip.status, "incomplete");
});

test("fault injections show order and authorization changes rather than recording raw data", async (t) => {
  const failure = await runSource(
    t,
    'test("altered", () => { prove({id:"fixture.check",input:"fixture",expected:{allowed:false,order:["read","review"]},actual:{allowed:true,order:["review","read"],unexpected:"RAW_FIXTURE_SECRET"}}); });',
  );
  assert.notEqual(failure.status, "passed");
  assert.equal(failure.evidence.status, "semantic-difference");
  const row = failure.evidence.observations[0];
  assert.equal(row.equal, false);
  assert.deepEqual(row.differences.map((d) => d.path).slice(0, 3), [
    "$/allowed",
    "$/order/0",
    "$/order/1",
  ]);
  assert.ok(!JSON.stringify(failure).includes("RAW_FIXTURE_SECRET"));
  assert.equal(failure.test.summary.counts.failed, 1);
});

test("a swallowed observation mismatch still fails gate", async (t) => {
  const r = await runSource(
    t,
    'test("swallowed", () => { try { prove({id:"fixture.check",input:0,expected:false,actual:true}); } catch {} });',
  );
  assert.equal(r.test.status, "passed");
  assert.equal(r.status, "semantic-difference");
});

test("duplicate, unknown, extra fields and truncated reports fail closed", () =>
  fixture((dir) => {
    const file = join(dir, "evidence.jsonl");
    const valid = {
      id,
      normalizer: "canonical-json-v1",
      inputHash: hash,
      expectedHash: hash,
      actualHash: hash,
      equal: true,
      differences: [],
    };
    for (const rows of [
      [valid, valid],
      [{ ...valid, id: "fixture.other" }],
      [{ ...valid, raw: "do-not-copy" }],
      [{ ...valid, equal: false }],
      [{ ...valid, differences: [{}] }],
    ]) {
      writeFileSync(file, rows.map((x) => JSON.stringify(x)).join("\n"));
      assert.equal(readObservations(file, [id]).status, "invalid-observations");
      assert.ok(!JSON.stringify(readObservations(file, [id])).includes("do-not-copy"));
    }
    writeFileSync(file, JSON.stringify(valid).slice(0, -1));
    assert.equal(readObservations(file, [id]).status, "invalid-observations");
    writeFileSync(file, JSON.stringify(valid));
    assert.equal(
      readObservations(file, [id, "fixture.required"]).status,
      "incomplete-observations",
    );
    assert.ok(readFileSync(file).length > 0);
  }));

test("gate rejects drift, cancelled and missing builds or repeat observations", async () => {
  let changed = 0;
  const artifacts = () => ({ sha256: hash, files: {} });
  const observation = (inputHash) => ({ id, inputHash, expectedHash: hash, equal: true });
  const condition = (value) => ({ status: "passed", evidence: { observations: [value] } });
  const manifest = { fixture: ["check"] };
  const good = { manifest, fingerprint: artifacts, run: async () => condition(observation(hash)) };
  assert.equal((await executeConformance({ ...good, repeat: 2 })).summary.passedGate, true);
  assert.equal(
    (
      await executeConformance({
        ...good,
        fingerprint: () => ({ sha256: String(changed++), files: {} }),
      })
    ).summary.passedGate,
    false,
  );
  assert.equal(
    (
      await executeConformance({
        ...good,
        fingerprint: () => {
          throw new Error();
        },
      })
    ).summary.passedGate,
    false,
  );
  const c = new AbortController();
  c.abort();
  assert.equal((await executeConformance({ ...good, signal: c.signal })).summary.passedGate, false);
  let sequence = 0;
  const drift = await executeConformance({
    ...good,
    repeat: 2,
    run: async () => condition(observation(String(sequence++))),
  });
  assert.equal(drift.summary.passedGate, false);
  assert.deepEqual(drift.inconsistentCases, [id]);
  assert.equal(
    (
      await executeConformance({
        ...good,
        run: async () => ({ status: "passed", evidence: { observations: [] } }),
      })
    ).summary.passedGate,
    false,
  );
});

test("CLI requires a new report file option and an explicit bounded repeat count", () => {
  assert.deepEqual(parseArguments(["--out", "tmp.json"]), { out: "tmp.json", repeat: 1 });
  assert.deepEqual(parseArguments(["--repeat", "2", "--out", "tmp.json"]), {
    out: "tmp.json",
    repeat: 2,
  });
  for (const args of [
    [],
    ["--out"],
    ["--repeat", "0", "--out", "x"],
    ["--repeat", "6", "--out", "x"],
    ["--out", "a", "--out", "b"],
    ["--suite", "x"],
  ])
    assert.throws(() => parseArguments(args));
});

test("standalone command genuinely exits nonzero, emits failed report and never overwrites it", () =>
  fixture((dir) => {
    const bench = join(dir, "scripts", "bench");
    mkdirSync(bench, { recursive: true });
    for (const name of ["semantic-conformance.mjs", "stability.mjs"]) {
      writeFileSync(join(bench, name), readFileSync(new URL(`./bench/${name}`, import.meta.url)));
    }
    const output = join(dir, "failure.json");
    const command = [join(bench, "semantic-conformance.mjs"), "--out", output];
    const first = spawnSync(process.execPath, command, { encoding: "utf8", cwd: dir });
    assert.equal(first.status, 1);
    const report = readFileSync(output, "utf8");
    assert.equal(JSON.parse(report).summary.passedGate, false);
    assert.match(first.stdout, /gate FAIL/);
    const second = spawnSync(process.execPath, command, { encoding: "utf8", cwd: dir });
    assert.equal(second.status, 2);
    assert.equal(readFileSync(output, "utf8"), report);
  }));
