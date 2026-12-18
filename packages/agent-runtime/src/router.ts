import type { ModelClient } from "@kaelvik/engine";

export interface Route {
  /** "simple": the quick model can do it. "complex": it needs the strong one. */
  level: "simple" | "complex";
  /** One short sentence saying why, shown to the person. */
  reason: string;
}

const INSTRUCTIONS = `You decide which model should handle a software task. The latest message is what is being judged; earlier exchanges, when given, only supply its context — a short follow-up like "yes, do that" inherits the difficulty of what it refers to. Reply with one line of JSON and nothing else: {"level":"simple"|"complex","reason":"<one short sentence in the user's language>"}.
"simple": a question answered by reading a little, a small well-defined edit, a rename, running a command, explaining a snippet.
"complex": a bug whose cause is unknown, a change across several files, design or architecture, anything needing careful reasoning, or anything you are unsure about.`;

/**
 * Asks the quick model how hard a request is. It never blocks the work: on
 * any failure, a slow answer or an unreadable one, the request is treated as
 * complex, because sending easy work to the strong model only costs money
 * while sending hard work to the quick one costs correctness.
 */
export async function classify(
  model: ModelClient,
  request: string,
  signal: AbortSignal,
  context: string[] = [],
): Promise<Route> {
  const fallback = (reason: string): Route => ({ level: "complex", reason });
  const limit = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  let text = "";
  try {
    for await (const event of model.stream(
      {
        system: INSTRUCTIONS,
        messages: [
          {
            role: "user",
            content:
              context.length === 0
                ? request.slice(0, 4000)
                : `${context.map((item) => item.slice(0, 500)).join("\n---\n")}\n===\n${request.slice(0, 4000)}`,
          },
        ],
        tools: [],
      },
      limit,
    )) {
      if (event.type === "text_delta") text += event.text;
    }
  } catch {
    return fallback("无法判断任务难度，按复杂任务处理");
  }
  const json = /\{[^{}]*\}/.exec(text)?.[0];
  if (json === undefined) return fallback("无法判断任务难度，按复杂任务处理");
  try {
    const parsed = JSON.parse(json) as { level?: unknown; reason?: unknown };
    if (parsed.level !== "simple" && parsed.level !== "complex") {
      return fallback("无法判断任务难度，按复杂任务处理");
    }
    const reason = typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 120) : "";
    return {
      level: parsed.level,
      reason: reason === "" ? (parsed.level === "simple" ? "简单任务" : "复杂任务") : reason,
    };
  } catch {
    return fallback("无法判断任务难度，按复杂任务处理");
  }
}
