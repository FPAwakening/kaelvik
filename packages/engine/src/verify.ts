import type { ToolMessage } from "./types.js";

/** How one verification command ended. */
export type VerifyCommandStatus = "passed" | "failed" | "timeout" | "blocked";

/** One verification command as it ran, for the person and the record. */
export interface VerifyCommandResult {
  command: string;
  /** What it checks: "test", "lint", "typecheck", "build" or "custom". */
  kind: string;
  status: VerifyCommandStatus;
  /** Present when the command ran to an exit code. */
  exitCode?: number;
  ms: number;
  /** The command's output, shortened for display; never sent anywhere else. */
  output: string;
}

/**
 * What one verification round found. `final` is set when no further fix round
 * follows: it passed, it could not run, or the rounds are used up.
 */
export interface VerifyReport {
  status: "passed" | "failed" | "blocked";
  /** One-based: the first check after the agent's edits is round 1. */
  round: number;
  /** How many times a failure is handed back to the model for fixing. */
  maxRounds: number;
  commands: VerifyCommandResult[];
  final: boolean;
  /** Why it stopped, in the person's language, when it did not pass. */
  note?: string;
}

/** What a verifier reports while it works; the engine passes it on as `verify` events. */
export type VerifyProgress =
  | { phase: "start"; commands: string[] }
  | { phase: "command_start"; command: string; index: number; total: number }
  | { phase: "command_end"; result: VerifyCommandResult; index: number; total: number };

/** A verifier's answer: nothing to check, or a report and, on failure, what to tell the model. */
export type VerifyVerdict =
  | { status: "skipped" }
  | { status: "checked"; report: VerifyReport; feedback?: string };

/**
 * Checks the agent's work once it says it is done, so failures go back to it.
 * Supplied by the host: the engine itself never runs anything.
 */
export interface Verifier {
  /** How many times a failure is handed back to the model for fixing. */
  readonly maxRounds: number;
  check(request: {
    /** The round this check would be. */
    round: number;
    /** Tool results since the previous check (or the start of the run). */
    results: readonly ToolMessage[];
    signal: AbortSignal;
  }): AsyncGenerator<VerifyProgress, VerifyVerdict, void>;
}
