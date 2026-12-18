import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  exportReconciliationCsv,
  RECONCILIATION_MAX_BYTES,
  RECONCILIATION_MAX_ROWS,
  RECONCILIATION_SAMPLE,
  ReconciliationError,
  reconcile,
  reconcileCsv,
} from "./reconcile.ts";

const header = "orderId,amount\n";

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

/** assert.throws with the error's named properties checked after the fact. */
function throwsWith(action, properties) {
  let error;
  try {
    action();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof Error, "expected the action to throw");
  for (const [key, value] of Object.entries(properties))
    assert.strictEqual(error[key], value, `error.${key}`);
}

describe("two-table reconciliation", () => {
  it("replays the standalone fixture and changes only one status at five cents", () => {
    const fixture = new URL("./order-reconcile.sample.json", import.meta.url);
    const source = JSON.parse(readFileSync(fixture, "utf8"));
    const { orders, payments } = RECONCILIATION_SAMPLE;
    const strict = reconcileCsv(orders, payments);
    assert.deepEqual(strict, reconcile(source));
    const relaxed = reconcileCsv(orders, payments, "0.05");
    assert.deepEqual(relaxed, reconcile(source, "0.05"));
    assert.deepEqual(
      relaxed.rows,
      strict.rows.map((row) => (row.orderId === "SO-1002" ? { ...row, status: "matched" } : row)),
    );
    assert.deepEqual(relaxed.summary, { total: 7, matched: 2, discrepancies: 5 });
  });

  it("handles BOM, Chinese aliases, swapped headers, CRLF, escaped quotes and distinct zero-prefixed ids", () => {
    const orders =
      '\uFEFF"订单金额","订单号"\r\n9007199254740993.01,"001"\r\n2.1,"A,""B"\r\n5,1\r\n';
    const payments = 'order_id,amount\n"A,""B",2.10\n001,9007199254740993.00\n1,5.01';
    const report = reconcileCsv(orders, payments, "0");
    matchObject(report.rows, [
      { orderId: "001", status: "amount_mismatch", difference: "-0.01" },
      { orderId: "1", status: "amount_mismatch", difference: "0.01" },
      { orderId: 'A,"B', status: "matched", difference: "0.00" },
    ]);
    assert.equal(reconcileCsv(orders, payments, "0.01").summary.matched, 3);
  });

  it("keeps missing, repeated and one-sided duplicate rows actionable regardless of order or tolerance", () => {
    const left = ["A,5", "A,-3", "B,7", "D,6", "E,0"];
    const right = ["B,4", "B,3", "C,-5", "E,0.06"];
    const run = () => reconcileCsv(header + left.join("\n"), header + right.join("\n"), "0.05");
    const first = run();
    matchObject(first.rows, [
      {
        orderId: "A",
        status: "duplicate",
        orderAmounts: ["-3.00", "5.00"],
        paymentAmounts: [],
        difference: null,
      },
      { orderId: "B", status: "duplicate", paymentAmounts: ["3.00", "4.00"], difference: null },
      { orderId: "C", status: "missing_order", difference: null },
      { orderId: "D", status: "missing_payment", difference: null },
      { orderId: "E", status: "amount_mismatch", difference: "0.06" },
    ]);
    left.reverse();
    right.reverse();
    assert.deepEqual(run(), first);
  });

  it("rejects malformed records with a side and line, without echoing data", () => {
    for (const [input, code] of [
      ['"sensitive,10', "invalid_csv"],
      ['sensitive"X,10', "invalid_csv"],
      ['"sensitive"x,10', "invalid_csv"],
      ["sensitive,10,EUR", "invalid_csv"],
      ["sensitive", "invalid_csv"],
      [" sensitive,10", "invalid_order_id"],
      [",10", "invalid_order_id"],
      ["a\tb,10", "invalid_order_id"],
      ["sensitive,10.001", "invalid_amount"],
      ["sensitive,1e3", "invalid_amount"],
      ["sensitive,", "invalid_amount"],
      ["sensitive,NaN", "invalid_amount"],
    ]) {
      let error;
      try {
        reconcileCsv(header, `${header}ok,1\r\n${input}`);
      } catch (caught) {
        error = caught;
      }
      assert.ok(error instanceof Error, "expected the row to be rejected");
      assert.equal(error.code, code);
      assert.equal(error.side, "payments");
      assert.equal(error.line, 3);
      assert.ok(!error.message.includes("sensitive"), "never echoes data");
    }
  });

  it("rejects invalid headers, cross-side headers, and ambiguous tolerances", () => {
    for (const bad of [
      "",
      "amount,amount",
      "订单号,收款金额",
      "id,balance",
      "orderId,amount,currency",
    ]) {
      throwsWith(() => reconcileCsv(bad, header), {
        code: "invalid_header",
        side: "orders",
        line: 1,
      });
    }
    for (const bad of ["", " ", "-0.01", "0.005", "1e3", "001", "0x11", "+1", "1."]) {
      throwsWith(() => reconcileCsv(header, header, bad), { code: "invalid_tolerance" });
    }
  });

  it("enforces UTF-8 byte and row limits before building a report", () => {
    const tooLarge = "中".repeat(Math.ceil(RECONCILIATION_MAX_BYTES / 3));
    throwsWith(() => reconcileCsv(tooLarge, header), { code: "too_large" });
    const full = header + "1,1\n".repeat(RECONCILIATION_MAX_ROWS);
    assert.equal(reconcileCsv(full, header).rows[0]?.orderAmounts.length, RECONCILIATION_MAX_ROWS);
    throwsWith(() => reconcileCsv(`${full}1,1`, header), { code: "too_many_rows" });
  });
});

describe("selected CSV export", () => {
  it("keeps escaped and literal apostrophe IDs distinct", () => {
    const report = reconcileCsv(`${header}=1,2\n'=1,2`, header);
    const csv = exportReconciliationCsv(report, new Set(["=1", "'=1"]));
    assert.ok(csv.includes(`"'=1","missing_payment"`));
    assert.ok(csv.includes(`"''=1","missing_payment"`));
  });

  it("writes only selected discrepancies with explicit amounts, quoting, formula guards and stable order", () => {
    const ids = ["=1+2", "+abc", "-x", "@f", "＝1", 'Z,"Q', "001"];
    const input = ids.map((id) => `"${id.replaceAll('"', '""')}",1.00`).join("\n");
    const report = reconcileCsv(`${header + input}\nother,3\n001,2`, `${header}=1+2,0.90`);
    const csv = exportReconciliationCsv(report, new Set(ids));
    assert.equal(csv, exportReconciliationCsv(report, new Set(ids.reverse())));
    assert.match(
      csv,
      /^\uFEFF"orderId","status","orderAmounts","paymentAmounts","difference","currency","tolerance"\r\n/,
    );
    assert.equal(csv.split("\r\n").length, 2 + ids.length);
    assert.ok(!csv.includes("other"));
    assert.ok(csv.includes('"001","duplicate","1.00 | 2.00","","","CNY","0.00"'));
    assert.ok(csv.includes('"Z,""Q"'));
    for (const id of ["=1+2", "+abc", "-x", "@f", "＝1"]) assert.ok(csv.includes(`"'${id}"`));
    assert.ok(csv.includes('"amount_mismatch","1.00","0.90","-0.10","CNY","0.00"'));
  });

  it("fails closed for empty, stale, partly unknown or matched selections", () => {
    const { orders, payments } = RECONCILIATION_SAMPLE;
    const report = reconcileCsv(orders, payments, "0.05");
    for (const ids of [[], ["SO-1002"], ["SO-1003", "missing"], ["SO-1001", "SO-1003"]]) {
      assert.throws(() => exportReconciliationCsv(report, new Set(ids)), ReconciliationError);
    }
  });
});
