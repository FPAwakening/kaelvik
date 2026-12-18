import type { AgentEvent } from "@kaelvik/engine";

/** Where one run's time went, in milliseconds, and how much it did. */
export interface RunTiming {
  /** From the start of the run to its end. */
  totalMs: number;
  /** Waiting for the model's first word, summed over its requests. */
  waitMs: number;
  /** The model reasoning before it answered. */
  thinkMs: number;
  /** The model writing its answer and its tool calls. */
  outputMs: number;
  /** Tools running, a stretch with several at once counted once. Includes waiting for the person's approval. */
  toolMs: number;
  /** Requests the model answered. */
  modelCalls: number;
  toolCalls: number;
}

/**
 * Watches a run's events and says where the time went. It only reads the
 * events the engine already emits; a clock is passed in so tests need not wait.
 */
export class RunMeter {
  readonly #now: () => number;
  readonly #started: number;
  #turnAt: number | undefined;
  #thinkAt: number | undefined;
  #textAt: number | undefined;
  #toolsAt: number | undefined;
  #running = 0;
  #timing: RunTiming = {
    totalMs: 0,
    waitMs: 0,
    thinkMs: 0,
    outputMs: 0,
    toolMs: 0,
    modelCalls: 0,
    toolCalls: 0,
  };

  constructor(now: () => number = Date.now) {
    this.#now = now;
    this.#started = now();
  }

  observe(event: AgentEvent): void {
    const at = this.#now();
    switch (event.type) {
      case "turn_start":
      case "retry":
        // A retry voids what was streamed: the wait starts again.
        this.#turnAt = at;
        this.#thinkAt = undefined;
        this.#textAt = undefined;
        break;
      case "thinking_delta":
        this.#thinkAt ??= at;
        break;
      case "text_delta":
        this.#textAt ??= at;
        break;
      case "assistant_message": {
        if (this.#turnAt === undefined) break;
        const first = Math.min(this.#thinkAt ?? at, this.#textAt ?? at);
        this.#timing.waitMs += first - this.#turnAt;
        if (this.#thinkAt !== undefined) {
          this.#timing.thinkMs += (this.#textAt ?? at) - this.#thinkAt;
        }
        // A reply that streamed no text was tool calls only; its time is the wait or the reasoning.
        this.#timing.outputMs += at - (this.#textAt ?? at);
        this.#timing.modelCalls += 1;
        this.#turnAt = undefined;
        break;
      }
      case "tool_start":
        if (this.#running++ === 0) this.#toolsAt = at;
        this.#timing.toolCalls += 1;
        break;
      case "tool_end":
        if (--this.#running === 0 && this.#toolsAt !== undefined) {
          this.#timing.toolMs += at - this.#toolsAt;
          this.#toolsAt = undefined;
        }
        break;
      default:
        break;
    }
  }

  /** The figures so far; after `run_end`, the run's. */
  timing(): RunTiming {
    return { ...this.#timing, totalMs: this.#now() - this.#started };
  }
}
