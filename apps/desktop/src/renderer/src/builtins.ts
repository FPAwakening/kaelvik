/** Commands the app answers itself, typed as `/name` in the composer. */
import type { MessageKey } from "@kaelvik/i18n";

export interface Builtin {
  name: string;
}

export const BUILTINS: readonly Builtin[] = [
  { name: "clear" },
  { name: "compact" },
  { name: "context" },
  { name: "model" },
  { name: "plan" },
  { name: "undo" },
  { name: "review" },
  { name: "init" },
  { name: "cost" },
  { name: "help" },
];

/** What each built-in is called in the suggestions and in /help. */
export const BUILTIN_DESC: Record<string, MessageKey> = {
  clear: "builtin.clear.desc",
  compact: "builtin.compact.desc",
  context: "ctxArchive.desc",
  model: "builtin.model.desc",
  plan: "builtin.plan.desc",
  undo: "builtin.undo.desc",
  review: "builtin.review.desc",
  init: "builtin.init.desc",
  cost: "builtin.cost.desc",
  help: "builtin.help.desc",
};

/** What the agent is asked to do for the commands that are really requests. */
export const BUILTIN_PROMPT_KEYS: Record<string, MessageKey> = {
  review: "builtin.review.prompt",
  init: "builtin.init.prompt",
};

/**
 * Reads a `/name args` line as a built-in command. A command the person or
 * project has defined under the same name wins, so their own prompt still runs.
 */
export function parseBuiltin(
  text: string,
  custom: ReadonlySet<string>,
): { name: string; args: string } | undefined {
  const match = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (match === null) return undefined;
  const name = (match[1] ?? "").toLowerCase();
  if (
    (custom.has(name) && name !== "context") ||
    !BUILTINS.some((command) => command.name === name)
  )
    return undefined;
  return { name, args: (match[2] ?? "").trim() };
}

/** Picks the model a `/model name` means: an exact name, else the only one containing it. */
export function pickModelByName<T extends { id: string; name: string }>(
  models: readonly T[],
  query: string,
): T | undefined {
  const wanted = query.trim().toLowerCase();
  if (wanted === "") return undefined;
  const exact = models.find(
    (model) => model.name.toLowerCase() === wanted || model.id.toLowerCase() === wanted,
  );
  if (exact !== undefined) return exact;
  const partial = models.filter((model) => model.name.toLowerCase().includes(wanted));
  return partial.length === 1 ? partial[0] : undefined;
}
