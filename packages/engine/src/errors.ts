export interface ModelErrorDetails {
  status?: number;
  /** True when trying the same request again may succeed: rate limits, server faults, dropped connections. */
  retryable?: boolean;
  /** How long the server asked callers to wait before trying again. */
  retryAfterMs?: number;
  /** The request did not fit the model's context window. */
  contextLength?: boolean;
}

export class ModelError extends Error {
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  readonly contextLength: boolean;

  constructor(message: string, details: ModelErrorDetails = {}) {
    super(message);
    this.name = "ModelError";
    this.status = details.status;
    this.retryable = details.retryable ?? false;
    this.retryAfterMs = details.retryAfterMs;
    this.contextLength = details.contextLength ?? false;
  }
}

/** Whether provider error text explicitly says the input exceeded the context window. */
export function mentionsContextLength(detail: string): boolean {
  const text = detail.toLowerCase();
  return [
    "context_length_exceeded",
    "maximum context length",
    "prompt is too long",
    "input is too long",
    "too many tokens",
    "context length",
    "context window",
  ].some((phrase) => text.includes(phrase));
}
