// This subpath is shared by the renderer, the export boundary and the standalone
// CLI. No filesystem, network, Electron or Node-only imports.
export const RECONCILIATION_MAX_BYTES = 2 * 1024 * 1024;
export const RECONCILIATION_MAX_ROWS = 10_000;
export const RECONCILIATION_MAX_ID_LENGTH = 128;

export const RECONCILIATION_SAMPLE = {
  orders:
    "订单号,金额\nSO-1001,355.20\nSO-1002,15.30\nSO-1003,78.00\nSO-1004,80.90\nSO-1006,29.00\nSO-1006,29.00\nSO-1007,8.00\n",
  payments:
    "订单号,金额\nSO-1001,355.20\nSO-1002,15.35\nSO-1003,77.94\nSO-1005,33.10\nSO-1006,29.00\nSO-1007,4.00\nSO-1007,4.00\n",
} as const;

export type ReconciliationStatus =
  | "matched"
  | "amount_mismatch"
  | "duplicate"
  | "missing_order"
  | "missing_payment";
export interface ReconciliationRow {
  orderId: string;
  status: ReconciliationStatus;
  orderAmounts: string[];
  paymentAmounts: string[];
  /** Signed payment minus order, or null when the pair isn't one-to-one. */
  difference: string | null;
}
export interface ReconciliationReport {
  currency: "CNY";
  tolerance: string;
  summary: { total: number; matched: number; discrepancies: number };
  rows: ReconciliationRow[];
}
export type ReconciliationSide = "orders" | "payments";
export type ReconciliationErrorCode =
  | "too_large"
  | "too_many_rows"
  | "invalid_csv"
  | "invalid_header"
  | "invalid_order_id"
  | "invalid_amount"
  | "invalid_tolerance"
  | "invalid_selection"
  | "invalid_input";

export class ReconciliationError extends Error {
  readonly code: ReconciliationErrorCode;
  readonly side?: ReconciliationSide;
  readonly line?: number;

  constructor(
    code: ReconciliationErrorCode,
    side?: ReconciliationSide,
    line?: number,
    label?: string,
  ) {
    // Only locations and error codes. Never quote the caller's ledger in a diagnostic.
    const location = label ?? (side ? side + (line ? `:${line}` : "") : "");
    super(location ? `${location}: ${code}` : code);
    this.name = "ReconciliationError";
    this.code = code;
    if (side !== undefined) this.side = side;
    if (line !== undefined) this.line = line;
  }
}

type Ledger = Map<string, bigint[]>;

function cents(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !/^-?(?:0|[1-9]\d{0,27})(?:\.\d{1,2})?$/.test(value))
    return undefined;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(2, "0"));
}

function money(amount: bigint): string {
  const digits = (amount < 0n ? -amount : amount).toString().padStart(3, "0");
  return `${amount < 0n ? "-" : ""}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

function limitCents(value: string): bigint {
  const limit = cents(value);
  if (limit === undefined || value.startsWith("-"))
    throw new ReconciliationError("invalid_tolerance");
  return limit;
}

function append(
  ledger: Ledger,
  orderId: unknown,
  amount: unknown,
  side: ReconciliationSide,
  line: number,
  json = false,
) {
  const label = json ? `${side}[${line - 1}]` : undefined;
  if (
    typeof orderId !== "string" ||
    !orderId ||
    orderId.length > RECONCILIATION_MAX_ID_LENGTH ||
    orderId.trim() !== orderId ||
    /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFD]/u.test(orderId)
  ) {
    throw new ReconciliationError("invalid_order_id", side, line, label);
  }
  const value = cents(amount);
  // The original JSON CLI requires exactly two decimals. CSV also accepts 5 or 5.1.
  if (value === undefined || (json && !/\.\d{2}$/.test(String(amount)))) {
    throw new ReconciliationError("invalid_amount", side, line, label);
  }
  const values = ledger.get(orderId) ?? [];
  values.push(value);
  ledger.set(orderId, values);
}

function record(value: unknown, keys: string[], label: string) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  ) {
    throw new ReconciliationError("invalid_input", undefined, undefined, label);
  }
  return value as Record<string, unknown>;
}

function jsonLedger(rows: unknown, side: ReconciliationSide): Ledger {
  if (!Array.isArray(rows)) throw new ReconciliationError("invalid_input", side);
  if (rows.length > RECONCILIATION_MAX_ROWS) throw new ReconciliationError("too_many_rows", side);
  const ledger: Ledger = new Map();
  for (const [index, row] of rows.entries()) {
    const { orderId, amount } = record(row, ["orderId", "amount"], `${side}[${index}]`);
    append(ledger, orderId, amount, side, index + 1, true);
  }
  return ledger;
}

// Both fields are single-line: line breaks and control characters are invalid in
// order IDs and numeric values. Quoted commas and escaped double quotes are data.
function pair(text: string): [string, string] | undefined {
  if (text.length > 512) return;
  const fields = /^(?:"((?:[^"]|"")*)"|([^",]*)),(?:"((?:[^"]|"")*)"|([^",]*))$/.exec(text);
  if (!fields) return;
  return [
    (fields[1] ?? fields[2] ?? "").replaceAll('""', '"'),
    (fields[3] ?? fields[4] ?? "").replaceAll('""', '"'),
  ];
}

function headerOrder(columns: [string, string], side: ReconciliationSide): 0 | 1 {
  const ids = ["订单号", "订单编号", "orderid", "order_id", "order id"];
  const amounts = ["金额", "amount", side === "orders" ? "订单金额" : "收款金额"];
  const first = columns[0].trim().toLowerCase();
  const second = columns[1].trim().toLowerCase();
  if (ids.includes(first) && amounts.includes(second)) return 0;
  if (ids.includes(second) && amounts.includes(first)) return 1;
  throw new ReconciliationError("invalid_header", side, 1);
}

function csvLedger(text: string, side: ReconciliationSide): Ledger {
  if (typeof text !== "string") throw new ReconciliationError("invalid_input", side);
  if (
    text.length > RECONCILIATION_MAX_BYTES ||
    new TextEncoder().encode(text).length > RECONCILIATION_MAX_BYTES
  ) {
    throw new ReconciliationError("too_large", side);
  }
  const ledger: Ledger = new Map();
  let idColumn: 0 | 1 | undefined;
  let line = 0;
  // Iterate instead of splitting an entire file of newlines before applying the row cap.
  for (const match of text.replace(/^\uFEFF/, "").matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)) {
    if (!match[0]) break;
    line++;
    if (line > RECONCILIATION_MAX_ROWS + 1)
      throw new ReconciliationError("too_many_rows", side, line);
    const fields = pair(match[1] ?? "");
    if (!fields)
      throw new ReconciliationError(line === 1 ? "invalid_header" : "invalid_csv", side, line);
    if (line === 1) idColumn = headerOrder(fields, side);
    else if (idColumn !== undefined)
      append(ledger, fields[idColumn], fields[1 - idColumn], side, line);
  }
  if (idColumn === undefined) throw new ReconciliationError("invalid_header", side, 1);
  return ledger;
}

function amounts(values: bigint[]) {
  // The two ledgers are fresh per run; duplicate rows must never be silently netted.
  return values.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(money);
}

function compare(orders: Ledger, payments: Ledger, limit: bigint): ReconciliationReport {
  const ids = new Set([...orders.keys(), ...payments.keys()]);
  const rows: ReconciliationRow[] = [];
  for (const orderId of [...ids].sort()) {
    const left = orders.get(orderId) ?? [];
    const right = payments.get(orderId) ?? [];
    let status: ReconciliationStatus;
    let difference = null;
    if (left.length > 1 || right.length > 1) status = "duplicate";
    else if (left[0] === undefined) status = "missing_order";
    else if (right[0] === undefined) status = "missing_payment";
    else {
      const delta = right[0] - left[0];
      difference = money(delta);
      status = delta < -limit || delta > limit ? "amount_mismatch" : "matched";
    }
    rows.push({
      orderId,
      status,
      orderAmounts: amounts(left),
      paymentAmounts: amounts(right),
      difference,
    });
  }
  const matched = rows.filter((row) => row.status === "matched").length;
  return {
    currency: "CNY",
    tolerance: money(limit),
    summary: { total: rows.length, matched, discrepancies: rows.length - matched },
    rows,
  };
}

/** Existing JSON fixture/CLI adapter; amounts are exact decimal strings. */
export function reconcile(input: unknown, tolerance = "0.00"): ReconciliationReport {
  const source = record(input, ["currency", "orders", "payments"], "input");
  if (source.currency !== "CNY")
    throw new ReconciliationError("invalid_input", undefined, undefined, "currency");
  const limit = limitCents(tolerance);
  return compare(
    jsonLedger(source.orders, "orders"),
    jsonLedger(source.payments, "payments"),
    limit,
  );
}

export function reconcileCsv(
  ordersCsv: string,
  paymentsCsv: string,
  tolerance = "0.00",
): ReconciliationReport {
  const limit = limitCents(tolerance);
  return compare(csvLedger(ordersCsv, "orders"), csvLedger(paymentsCsv, "payments"), limit);
}

function csvLine(cells: string[]): string {
  return cells.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(",");
}

/** Use only with a freshly recomputed report, never renderer-supplied rows. */
export function exportReconciliationCsv(
  report: ReconciliationReport,
  selected: ReadonlySet<string>,
): string {
  if (!selected.size || selected.size > report.summary.discrepancies)
    throw new ReconciliationError("invalid_selection");
  const lines = [
    csvLine([
      "orderId",
      "status",
      "orderAmounts",
      "paymentAmounts",
      "difference",
      "currency",
      "tolerance",
    ]),
  ];
  for (const row of report.rows) {
    if (!selected.has(row.orderId)) continue;
    if (row.status === "matched") throw new ReconciliationError("invalid_selection");
    // Quoting alone does not prevent spreadsheet formula evaluation. Only the ID
    // is free text: other cells are normalized decimals or controlled constants.
    // Escape the escape marker too, so "=1" and "'=1" cannot collapse into one ID.
    const id = /^['=+@＝＋＠－-]/u.test(row.orderId) ? `'${row.orderId}` : row.orderId;
    lines.push(
      csvLine([
        id,
        row.status,
        row.orderAmounts.join(" | "),
        row.paymentAmounts.join(" | "),
        row.difference ?? "",
        report.currency,
        report.tolerance,
      ]),
    );
  }
  if (lines.length !== selected.size + 1) throw new ReconciliationError("invalid_selection");
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}
