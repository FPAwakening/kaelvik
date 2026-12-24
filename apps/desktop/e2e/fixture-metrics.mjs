import { appendFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

/** Numeric observations of loopback fixture transport only; never request content. */
export function fixtureRequestMetrics(response) {
  const file = process.env.KAELVIK_STABILITY_METRICS_FILE;
  if (!file) return { firstEvent() {}, usage() {} };
  const started = performance.now();
  let firstEventMs = null;
  let promptTokens = 0;
  let completionTokens = 0;
  let recorded = false;
  const record = (finished) => {
    if (recorded) return;
    recorded = true;
    appendFileSync(
      file,
      `${JSON.stringify({
        durationMs: performance.now() - started,
        firstEventMs,
        status: response.headersSent ? response.statusCode : 0,
        finished,
        promptTokens,
        completionTokens,
      })}\n`,
      "utf8",
    );
  };
  response.once("finish", () => record(true));
  response.once("close", () => record(response.writableFinished));
  return {
    firstEvent() {
      if (firstEventMs === null) firstEventMs = performance.now() - started;
    },
    usage(input, output) {
      promptTokens = input;
      completionTokens = output;
    },
  };
}
