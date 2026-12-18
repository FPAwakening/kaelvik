// @ts-check
// Standalone first-party example, not an executable extension. The repository's
// Node >=22.19 reads the same erasable TypeScript source as the desktop build.
import { readFileSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { RECONCILIATION_MAX_BYTES, reconcile, reconcileCsv } from "./reconcile.ts";

export { reconcile, reconcileCsv };

/** @param {string} path */
function readCsv(path) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > RECONCILIATION_MAX_BYTES) {
    throw new Error("Expected a regular CSV file of at most 2 MiB.");
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
}

function run() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tolerance: { type: "string" },
      orders: { type: "string" },
      payments: { type: "string" },
    },
  });
  if (values.orders !== undefined || values.payments !== undefined) {
    if (!values.orders || !values.payments || positionals.length) {
      throw new Error(
        "Provide --orders orders.csv and --payments payments.csv together, without JSON.",
      );
    }
    return reconcileCsv(readCsv(values.orders), readCsv(values.payments), values.tolerance);
  }
  if (positionals.length > 1) throw new Error("Expected one input file or - for stdin.");
  const file = positionals[0] ?? new URL("./order-reconcile.sample.json", import.meta.url);
  const input = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8"));
  return reconcile(input, values.tolerance);
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(run(), null, 2));
  } catch (error) {
    // JSON.parse errors can quote the original data.
    console.error(error instanceof SyntaxError ? "Invalid JSON." : String(error));
    process.exitCode = 1;
  }
}
