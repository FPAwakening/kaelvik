import { readFile, stat, writeFile } from "node:fs/promises";
import {
  buildHandoff,
  HandoffError,
  type HandoffFile,
  MAX_HANDOFF_BYTES,
  NoRepository,
  packWork,
  parseHandoff,
  unpackWork,
} from "@kaelvik/agent-runtime";
import type { Message } from "@kaelvik/engine";
import { t } from "./i18n.js";
import type { Worktree, Worktrees } from "./worktrees.js";

/**
 * The desktop's side of handing a conversation to a colleague (ADR 0062):
 * writing the file from a conversation and its checkout or worktree, and
 * taking one over into a worktree of this project. The packing, redaction
 * and checks live in `@kaelvik/agent-runtime` (`handoff.ts`).
 */

/** What the person is told after a handoff file is written. */
export interface HandedOver {
  path: string;
  messages: number;
  secrets: number;
  protectedCalls: number;
  images: number;
  withheld: string[];
  commits: boolean;
  uncommitted: boolean;
}

export async function writeHandoff(input: {
  path: string;
  title: string;
  note?: string;
  from: string;
  messages: readonly Message[];
  /** The directory the conversation works in: its worktree, or the project's checkout. */
  dir: string;
  /** The worktree's starting commit, when the conversation has one. */
  fallbackBase?: string;
  patterns: readonly string[];
}): Promise<HandedOver> {
  let packed: Awaited<ReturnType<typeof packWork>> | undefined;
  try {
    packed = await packWork(input.dir, {
      patterns: input.patterns,
      ...(input.fallbackBase === undefined ? {} : { fallbackBase: input.fallbackBase }),
    });
  } catch (error) {
    // Outside a repository the conversation still goes, on its own.
    if (!(error instanceof NoRepository)) throw error;
  }
  const file = buildHandoff({
    title: input.title,
    note: input.note ?? "",
    from: input.from,
    messages: input.messages,
    patterns: input.patterns,
    ...(packed === undefined ? {} : { git: packed.git }),
    ...(packed?.repository === undefined ? {} : { repository: packed.repository }),
  });
  const text = JSON.stringify(file);
  if (text.length > MAX_HANDOFF_BYTES) {
    throw new HandoffError(t("main.handoff.tooBig"));
  }
  await writeFile(input.path, text, { mode: 0o600 });
  return {
    path: input.path,
    messages: file.messages.length,
    secrets: file.redaction.secrets,
    protectedCalls: file.redaction.protectedCalls,
    images: file.redaction.images,
    withheld: packed?.git.withheld ?? [],
    commits: packed !== undefined && packed.git.head !== packed.git.base,
    uncommitted: packed?.git.snapshot ?? false,
  };
}

export async function readHandoff(path: string): Promise<HandoffFile> {
  const size = (await stat(path)).size;
  if (size > MAX_HANDOFF_BYTES) throw new HandoffError(t("main.handoff.notFile"));
  const parsed = parseHandoff(await readFile(path, "utf8"));
  if (typeof parsed === "string") throw new HandoffError(parsed);
  return parsed;
}

/** Unpacks the file's work into a new worktree of `workspace` for conversation `session`. */
export function takeOver(
  worktrees: Worktrees,
  workspace: string,
  session: string,
  file: HandoffFile,
): Promise<Worktree> {
  return worktrees.adopt(workspace, session, async (place) => {
    const unpacked = await unpackWork(workspace, file, place);
    return { base: unpacked.base };
  });
}
