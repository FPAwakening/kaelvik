import { createHash } from "node:crypto";
import { resolve } from "node:path";

// Only test identities and numeric outcomes are emitted, never test output or error objects.
export default async function* stabilityReporter(source) {
  const tests = [];
  let summary;
  for await (const { type, data } of source) {
    if ((type === "test:pass" || type === "test:fail") && data.details?.type !== "suite") {
      tests.push({
        ordinal: tests.length + 1,
        synthetic: typeof data.file === "string" && resolve(data.name) === resolve(data.file),
        nameHash: createHash("sha256").update(data.name).digest("hex").slice(0, 16),
        line: Number.isSafeInteger(data.line) ? data.line : null,
        column: Number.isSafeInteger(data.column) ? data.column : null,
        durationMs: data.details?.duration_ms ?? null,
        status: data.skip ? "skip" : data.todo ? "todo" : type === "test:pass" ? "pass" : "fail",
      });
    }
    if (type === "test:summary" && data.file === undefined) {
      summary = {
        success: data.success,
        durationMs: data.duration_ms,
        counts: Object.fromEntries(
          ["tests", "passed", "failed", "cancelled", "skipped", "todo", "suites"].map((key) => [
            key,
            data.counts?.[key],
          ]),
        ),
      };
    }
  }
  yield `${JSON.stringify({ schemaVersion: 1, tests, summary })}\n`;
}
