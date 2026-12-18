import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildMarket, generateSigningKey } from "../../packages/extensions/dist/index.js";
import { RECONCILIATION_SAMPLE } from "./reconcile.ts";

const script = join(import.meta.dirname, "order-reconcile.mjs");
const fixture = join(import.meta.dirname, "order-reconcile.sample.json");

function run(args, input) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    input: JSON.stringify(input),
  });
}

function report(args, input) {
  const result = run(args, input);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

/** Recursive partial match: every leaf in `expected` must equal the actual leaf. */
function matchObject(actual, expected, path = "root") {
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path}: expected an array`);
    assert.equal(actual.length, expected.length, `${path}: length`);
    expected.forEach((item, index) => {
      matchObject(actual[index], item, `${path}[${index}]`);
    });
    return;
  }
  if (expected !== null && typeof expected === "object") {
    assert.ok(actual !== null && typeof actual === "object", `${path}: expected an object`);
    for (const [key, value] of Object.entries(expected))
      matchObject(actual[key], value, `${path}.${key}`);
    return;
  }
  assert.strictEqual(actual, expected, path);
}

describe("read-only order reconciliation example", () => {
  it("reads two named UTF-8 CSV files without mutating them and rejects invalid byte sequences", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kaelvik-reconcile-cli-"));
    try {
      const orders = join(dir, "orders.csv");
      const payments = join(dir, "payments.csv");
      const args = ["--orders", orders, "--payments", payments, "--tolerance", "0.05"];
      const text = `\uFEFF${RECONCILIATION_SAMPLE.orders.replaceAll("\n", "\r\n")}`;
      await writeFile(orders, text);
      await writeFile(payments, RECONCILIATION_SAMPLE.payments);
      assert.deepEqual(report(args), report(["--tolerance", "0.05"]));
      assert.equal(await readFile(orders, "utf8"), text);
      assert.equal(await readFile(payments, "utf8"), RECONCILIATION_SAMPLE.payments);
      assert.equal((await readdir(dir)).length, 2);
      assert.equal(run(["--orders", orders]).status, 1);
      assert.equal(run([...args, fixture]).status, 1);
      await writeFile(orders, new Uint8Array([0xff, 0xc0]));
      const invalid = run(args);
      assert.equal(invalid.status, 1);
      assert.equal(invalid.stdout, "");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("builds a signed v1 Skill without shipping executable files", async () => {
    const out = await mkdtemp(join(tmpdir(), "kaelvik-reconcile-"));
    try {
      const id = "kaelvik.skill-order-reconcile";
      const index = await buildMarket({
        packages: [join(import.meta.dirname, "packages", id)],
        out,
        name: "Example",
        key: { id: "test", privateKey: generateSigningKey().privateKey },
      });
      matchObject(index.extensions, [{ id, type: "skill" }]);
      const dir = join(out, "extensions", id, "1.0.0");
      assert.deepEqual((await readdir(dir)).sort(), ["SKILL.md", "manifest.json"]);
      const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
      matchObject(manifest, { manifestVersion: 1, permissions: ["agent.skill"] });
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  });

  it("changes exactly one id at the inclusive five-cent boundary without editing the input", async () => {
    const before = await readFile(fixture, "utf8");
    const strict = report([]);
    const relaxed = report([fixture, "--tolerance", "0.05"]);
    assert.deepEqual(strict.summary, { total: 7, matched: 1, discrepancies: 6 });
    assert.deepEqual(relaxed.summary, { total: 7, matched: 2, discrepancies: 5 });
    assert.deepEqual(
      strict.rows.map((row) => row.status),
      [
        "matched",
        "amount_mismatch",
        "amount_mismatch",
        "missing_payment",
        "missing_order",
        "duplicate",
        "duplicate",
      ],
    );
    assert.deepEqual(
      relaxed.rows,
      strict.rows.map((row) => (row.orderId === "SO-1002" ? { ...row, status: "matched" } : row)),
    );
    assert.equal(relaxed.rows[1]?.difference, "0.05");
    assert.equal(relaxed.rows[2]?.difference, "-0.06");
    assert.equal(await readFile(fixture, "utf8"), before);
  });

  it("keeps large amounts exact, distinguishes leading-zero ids and never nets duplicates", () => {
    const orders = [
      { orderId: "1", amount: "9007199254740993.01" },
      { orderId: "01", amount: "10.00" },
      { orderId: "01", amount: "20.00" },
    ];
    const payments = [
      { orderId: "1", amount: "9007199254740993.00" },
      { orderId: "01", amount: "30.00" },
    ];
    const first = report(["-"], { currency: "CNY", orders, payments });
    matchObject(first.rows, [
      { orderId: "01", status: "duplicate", difference: null, orderAmounts: ["10.00", "20.00"] },
      { orderId: "1", status: "amount_mismatch", difference: "-0.01" },
    ]);
    assert.deepEqual(
      report(["-"], { currency: "CNY", orders: orders.reverse(), payments: payments.reverse() }),
      first,
    );
  });

  it("rejects ambiguous amounts, bad ids, mixed currencies and negative tolerances without a partial report", () => {
    const row = { orderId: "01", amount: "3.00" };
    const input = { currency: "CNY", orders: [row], payments: [row] };
    for (const payment of [
      { ...row, amount: 3.01 },
      { ...row, amount: "3.001" },
      { ...row, orderId: " " },
      { ...row, currency: "USD" },
    ]) {
      const result = run(["-"], { ...input, payments: [row, payment] });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.includes("payments[1]"));
    }
    const result = run(["-", "--tolerance=-0.01"], input);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes("tolerance"));
  });
});
