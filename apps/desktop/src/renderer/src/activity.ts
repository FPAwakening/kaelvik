import type { MessageKey } from "@kaelvik/i18n";

/** What the status line under a live turn says the agent is doing right now. */
export interface Activity {
  key: MessageKey;
  /** What it is being done to: a path, a command, an address. */
  target?: string;
  /** How many things are happening at once, for the wording that counts them. */
  count?: number;
}

/** As much of a transcript item as the status line needs. */
export interface ActivityItem {
  kind: string;
  /** A tool's name. */
  name?: string;
  target?: string;
  /** A tool's "running", an approval's "pending". */
  state?: string;
}

const READING = new Set(["file_read", "shell_output", "browser_read", "browser_console"]);
const SEARCHING = new Set([
  "file_list",
  "file_find",
  "file_search",
  "symbol_search",
  "repo_outline",
  "codebase_search",
  "go_to_definition",
  "find_references",
  "hover",
  "workspace_symbols",
  "diagnostics",
  "tool_search",
  "web_search",
]);
const EDITING = new Set([
  "file_edit",
  "file_write",
  "file_delete",
  "rename_symbol",
  "code_action",
  "remember",
  "subagent_merge",
]);
const DELEGATING = new Set(["explore", "subagent", "delegate"]);

function verb(tool: string): MessageKey {
  if (tool === "shell_run" || tool === "shell_exec" || tool === "shell_type") {
    return "run.activity.running";
  }
  if (READING.has(tool)) return "run.activity.reading";
  if (SEARCHING.has(tool)) return "run.activity.searching";
  if (EDITING.has(tool)) return "run.activity.editing";
  if (DELEGATING.has(tool)) return "run.activity.delegating";
  if (tool.startsWith("browser_") || tool === "web_fetch" || tool.startsWith("visual_")) {
    return "run.activity.browsing";
  }
  return "run.activity.tool";
}

/**
 * Reads the live turn's items and names the one thing worth saying: a
 * question waiting for the person comes first, then what is running, then
 * what the model is doing. Once every tool has answered the model has the
 * word again, so that is waiting for it.
 */
export function activityOf(items: readonly ActivityItem[]): Activity {
  const asked = items.findLast((item) => item.kind === "approval" && item.state === "pending");
  if (asked !== undefined) {
    return {
      key: "run.activity.approval",
      ...(asked.target === undefined ? {} : { target: asked.target }),
    };
  }
  const running = items.filter((item) => item.kind === "tool" && item.state === "running");
  if (running.length > 1) return { key: "run.activity.parallel", count: running.length };
  const only = running[0];
  if (only !== undefined) {
    return {
      key: verb(only.name ?? ""),
      ...(only.target === undefined || only.target === "" ? {} : { target: only.target }),
    };
  }
  const last = items.at(-1);
  if (last?.kind === "thinking") return { key: "run.activity.thinking" };
  if (last?.kind === "assistant") return { key: "run.activity.writing" };
  return { key: "run.activity.waiting" };
}
