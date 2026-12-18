import type { ToolCall, ToolOutcome } from "./types.js";

/** When the same call giving the same result counts as going in circles. */
export interface RepeatLimits {
  /** From this many identical results on, the model is told with each one. */
  warnAt: number;
  /** At this many the run ends with reason "stalled". */
  stopAt: number;
}

export const DEFAULT_REPEAT_LIMITS: RepeatLimits = { warnAt: 3, stopAt: 5 };

/** Appended to a repeated result, so the model sees it where it is looking. */
export function repeatNotice(count: number, limits: RepeatLimits): string {
  return (
    `\n\n[Repeated call: this exact call has now returned this exact result ${count} times with nothing changed in between. ` +
    "Making it again will not give a different answer. Use what you already have, try a different approach, or tell the user what is blocking you. " +
    `The run stops at ${limits.stopAt}.]`
  );
}

/**
 * Counts how often one call has produced one result while nothing else
 * changed. A call that changes something and succeeds (an edit, a command)
 * starts the count again for everything but itself, so edit–test–edit–test is
 * never mistaken for a loop, while reading the same file, failing the same
 * edit or running the same command over and over is.
 */
export class RepeatWatch {
  readonly #seen = new Map<string, number>();
  /** What was already counted in the current turn. */
  #turn = new Set<string>();
  readonly #looks: (call: ToolCall) => boolean;

  /** `looks` says which calls change nothing; without it every call is taken to change something. */
  constructor(looks: (call: ToolCall) => boolean = () => false) {
    this.#looks = looks;
  }

  /** A new model turn begins: the model has seen every result so far. */
  nextTurn(): void {
    this.#turn = new Set();
  }

  /**
   * How many times this call has now given this result. Asked for several
   * times in one turn it counts once: the model must get to read a warning
   * before the run is stopped over it.
   */
  record(call: ToolCall, outcome: ToolOutcome): number {
    const key = `${call.name}\n${canonical(call.arguments)}\n${outcome.isError ? "e" : "o"}${fingerprint(outcome)}`;
    const count = (this.#seen.get(key) ?? 0) + (this.#turn.has(key) ? 0 : 1);
    this.#turn.add(key);
    if (!outcome.isError && !this.#looks(call)) this.#seen.clear();
    this.#seen.set(key, count);
    return count;
  }
}

/** JSON with object keys in order, so argument order does not hide a repeat. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Results can be large; two cheap hashes and the length stand in for the text. */
function fingerprint(outcome: ToolOutcome): string {
  const text = outcome.content;
  let a = 0x811c9dc5;
  let b = 5381;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193);
    b = (Math.imul(b, 33) + code) | 0;
  }
  const images = (outcome.images ?? []).map((image) => image.data.length).join(".");
  return `${text.length}:${a >>> 0}:${b >>> 0}:${images}`;
}
