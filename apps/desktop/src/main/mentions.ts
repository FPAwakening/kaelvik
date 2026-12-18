import { stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { ToolCall, ToolOutcome } from "@kaelvik/engine";
import type { Attachment } from "../shared.js";
import { t } from "./i18n.js";

/** The most files one message may `@name`. */
const MAX_MENTIONS = 4;
const MAX_MENTION_CHARS = 200_000;

/** How a mentioned file is read: the security core's own `file_read`, with its path rules, protections, approvals and audit. */
export interface MentionReader {
  invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome>;
}

export interface Mentions {
  attachments: Attachment[];
  /** Files that exist but were not attached, and why, for the person to see. */
  refused: { name: string; reason: string }[];
}

/** The `@name`s in a message, in order, each once, at most a few. */
export function mentionedNames(raw: string): string[] {
  const names: string[] = [];
  for (const match of raw.matchAll(/@([^\s@，。；：、！？）】」]+)/g)) {
    const name = (match[1] ?? "").replace(/[,.;:!?)\]'"]+$/, "");
    if (name === "" || names.includes(name)) continue;
    names.push(name);
    if (names.length >= MAX_MENTIONS) break;
  }
  return names;
}

/**
 * The files `@name`d in a message, attached like picked text files. Each one
 * is read through the security core exactly as the agent's own `file_read`
 * would be, so a protected file such as `.env` is refused (and the refusal
 * audited) instead of being read here behind the core's back. A word that is
 * not a file in the workspace, an e-mail address say, is left alone.
 */
export async function readMentions(
  raw: string,
  workspace: string | undefined,
  reader: MentionReader,
  signal: AbortSignal,
): Promise<Mentions> {
  const found: Mentions = { attachments: [], refused: [] };
  if (workspace === undefined) return found;
  const root = resolve(workspace);
  for (const name of mentionedNames(raw)) {
    const full = resolve(join(root, name));
    if (full !== root && !full.startsWith(root + sep)) {
      found.refused.push({ name, reason: t("main.mention.outside") });
      continue;
    }
    // Only whether it is a file is looked at here; its content comes from the core.
    const isFile = await stat(full).then(
      (info) => info.isFile(),
      () => false,
    );
    if (!isFile) continue;
    const outcome = await reader
      .invoke(
        { id: `mention-${found.attachments.length}`, name: "file_read", arguments: { path: name } },
        signal,
      )
      .catch((error: unknown) => ({
        content: error instanceof Error ? error.message : String(error),
        isError: true,
      }));
    if (outcome.isError) {
      found.refused.push({ name, reason: outcome.content.split("\n")[0]?.slice(0, 200) ?? "" });
      continue;
    }
    found.attachments.push({
      kind: "file",
      name,
      text: outcome.content.slice(0, MAX_MENTION_CHARS),
    });
  }
  return found;
}

/** The notice shown when some `@name`d files were not attached. */
export function refusedNotice(refused: Mentions["refused"]): string {
  return t("main.mention.refused", {
    list: refused.map((item) => `${item.name}（${item.reason}）`).join("；"),
  });
}
