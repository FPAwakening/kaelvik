/**
 * The plaintext format older command-line versions kept for `--resume`. New
 * conversations live in the core's encrypted store (ADR 0060); this module
 * remains so those files can be read once and migrated. The writer is kept as
 * the format's compatibility fixture.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Message } from "@kaelvik/engine";

export interface SavedSession {
  workspace: string;
  savedAt: string;
  messages: Message[];
}

export function sessionPath(home: string, workspace: string): string {
  const id = createHash("sha256").update(workspace).digest("hex").slice(0, 16);
  return join(home, "sessions", `${id}.json`);
}

/** Writes beside the target and renames over it, so a crash never leaves half a file. */
export function saveSession(path: string, workspace: string, messages: readonly Message[]): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const body: SavedSession = {
    workspace,
    savedAt: new Date().toISOString(),
    messages: [...messages],
  };
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(body), { mode: 0o600 });
  renameSync(temporary, path);
}

/** The saved messages for this project, or undefined when there are none usable. */
export function loadSession(path: string, workspace: string): Message[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { workspace: saved, messages } = parsed as Partial<SavedSession>;
  if (saved !== workspace || !Array.isArray(messages)) return undefined;
  const valid = messages.every(
    (message) =>
      typeof message === "object" &&
      message !== null &&
      ["user", "assistant", "tool"].includes((message as { role?: unknown }).role as string),
  );
  return valid ? messages : undefined;
}

/** What `--output json` prints once the task is over: one object, nothing else on stdout. */
export interface JsonResult {
  result: string;
  reason: string;
  error?: string | undefined;
  steps: number;
  seconds: number;
  changed: string[];
  usage?: unknown;
  /** How the automatic verification of the agent's edits came out, when one ran. */
  verification?: unknown;
  /** Writable subagents started by this task: outcome and file list only, never their output. */
  subagents?: unknown[];
}

export function jsonResult(result: JsonResult): string {
  return JSON.stringify(result);
}
