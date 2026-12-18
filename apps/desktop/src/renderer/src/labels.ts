/**
 * What the conversation's labels are called in the word list: the maps a row,
 * a card or a pill look its text up in, and the helpers that resolve them.
 * Values are message keys; components resolve them with their own `t`.
 */
import type { MessageKey, Translate } from "@kaelvik/i18n";
import type { IconName } from "./Icon.js";

/** What a command may reach, by how firmly the list holds on this machine. */
export const NETWORK_KEYS = {
  open: "net.open",
  enforced: "net.enforced",
  advisory: "net.advisory",
} as const satisfies Record<string, MessageKey>;

export function networkText(t: Translate, network: keyof typeof NETWORK_KEYS): string {
  return t(NETWORK_KEYS[network]);
}

export const CHECK_KEYS: Record<string, MessageKey> = {
  "credential scan": "check.credentialScan",
};

/** What the signed-in person may have the agent do in this project. */
export const ROLE_KEYS = {
  maintainer: "role.maintainer",
  developer: "role.developer",
  reader: "role.reader",
  none: "role.none",
} as const satisfies Record<string, MessageKey>;

/** What each tool that may ask for confirmation is called on the confirmation card. */
const TOOL_TITLE_KEYS: Record<string, MessageKey> = {
  shell_run: "gate.tool.shell_run",
  shell_exec: "gate.tool.shell_exec",
  shell_type: "gate.tool.shell_type",
  ask_question: "gate.tool.ask_question",
  git_submit: "gate.tool.git_submit",
  file_edit: "gate.tool.file_edit",
  file_write: "gate.tool.file_write",
  file_delete: "gate.tool.file_delete",
  file_read: "gate.tool.file_read",
  subagent_merge: "gate.tool.subagent_merge",
  remember: "gate.tool.remember",
  visual_baseline: "gate.tool.visual_baseline",
};

/** What each step in the work log is called; the tool's own name is kept in the tooltip. */
const ROW_TITLE_KEYS: Record<string, MessageKey> = {
  shell_run: "row.tool.shell_run",
  shell_exec: "row.tool.shell_exec",
  shell_type: "row.tool.shell_type",
  ask_question: "row.tool.ask_question",
  git_submit: "row.tool.git_submit",
  file_edit: "row.tool.file_edit",
  file_write: "row.tool.file_write",
  file_delete: "row.tool.file_delete",
  file_read: "row.tool.file_read",
  file_list: "row.tool.file_list",
  file_find: "row.tool.file_find",
  file_search: "row.tool.file_search",
  shell_output: "row.tool.shell_output",
  shell_stop: "row.tool.shell_stop",
  todo_write: "row.tool.todo_write",
  web_fetch: "row.tool.web_fetch",
  web_search: "row.tool.web_search",
  explore: "row.tool.explore",
  subagent: "row.tool.subagent",
  delegate: "row.tool.delegate",
  subagent_merge: "row.tool.subagent_merge",
  subagent_discard: "row.tool.subagent_discard",
  remember: "row.tool.remember",
  skill: "row.tool.skill",
  tool_search: "row.tool.tool_search",
  browser_open: "row.tool.browser_open",
  browser_read: "row.tool.browser_read",
  browser_screenshot: "row.tool.browser_screenshot",
  browser_click: "row.tool.browser_click",
  browser_type: "row.tool.browser_type",
  browser_console: "row.tool.browser_console",
  browser_close: "row.tool.browser_close",
  browser_viewport: "row.tool.browser_viewport",
  browser_scroll: "row.tool.browser_scroll",
  browser_hover: "row.tool.browser_hover",
  browser_key: "row.tool.browser_key",
  browser_wait_for: "row.tool.browser_wait_for",
  visual_check: "row.tool.visual_check",
  visual_baseline: "row.tool.visual_baseline",
};

const ROW_ICONS: Record<string, IconName> = {
  shell_run: "terminal",
  shell_exec: "terminal",
  shell_type: "terminal",
  ask_question: "warn",
  shell_output: "terminal",
  shell_stop: "terminal",
  file_read: "eye",
  file_list: "folder",
  file_find: "search",
  file_search: "search",
  file_edit: "pen",
  file_write: "pen",
  file_delete: "x",
  web_fetch: "open",
  web_search: "search",
  explore: "search",
  subagent: "branch",
  delegate: "branch",
  subagent_merge: "branch",
  subagent_discard: "branch",
  browser_open: "open",
  browser_read: "eye",
  browser_screenshot: "camera",
  browser_click: "open",
  browser_type: "pen",
  browser_console: "terminal",
  browser_close: "x",
  tool_search: "search",
  skill: "spark",
  git_submit: "branch",
};

export function rowIcon(tool: string): IconName {
  if (tool.startsWith("mcp__")) return "grid";
  return ROW_ICONS[tool] ?? "clock";
}

export function rowTitle(t: Translate, tool: string): string {
  if (tool.startsWith("mcp__")) {
    const [, server, name] = tool.split("__");
    return name === undefined
      ? t("row.tool.mcp", { server: server ?? "" })
      : t("row.tool.mcp.named", { server: server ?? "", name });
  }
  const key = ROW_TITLE_KEYS[tool];
  return key === undefined ? tool : t(key);
}

/** The security core explains itself in English; the card speaks the person's language. */
const REASON_KEYS: Record<string, MessageKey> = {
  "changing a file needs your confirmation": "gate.reason.fileChange",
  "running a command needs your confirmation": "gate.reason.command",
  // Kept so a core built before this wording change still shows an accurate card.
  "commands are not sandboxed yet and run with your permissions": "gate.reason.command",
  "calls a tool of an external MCP server": "gate.reason.mcp",
};

export function toolTitle(t: Translate, tool: string): string {
  if (tool.startsWith("mcp__")) return t("gate.tool.mcp");
  const key = TOOL_TITLE_KEYS[tool];
  return key === undefined ? tool : t(key);
}

export function reasonText(t: Translate, tool: string, reason: string): string {
  if (tool === "shell_run" || tool === "shell_exec" || tool === "shell_type") {
    return t("gate.reason.command");
  }
  const key = REASON_KEYS[reason];
  if (key !== undefined) return t(key);
  return /^[\x20-\x7e]*$/.test(reason) ? t("gate.reason.generic") : reason;
}

export const FILE_TOOLS = new Set([
  "file_edit",
  "file_write",
  "file_delete",
  "file_read",
  "remember",
]);

/** How a stored confirmation was answered, as the settled card says it. */
export const CONFIRMED_KEYS: Record<string, MessageKey> = {
  session: "confirm.note.session",
  always: "confirm.note.always",
  standing: "confirm.note.standing",
  preapproved: "confirm.note.preapproved",
};

export const SUBAGENT_STATE_KEYS: Record<string, MessageKey> = {
  starting: "sub.state.starting",
  running: "sub.state.running",
  ready: "sub.state.ready",
  failed: "sub.state.failed",
  merged: "sub.state.merged",
  conflict: "sub.state.conflict",
  discarded: "sub.state.discarded",
};

/** How a subagent's own checks in its worktree came out: the text and its tone. */
export const SUBAGENT_VERIFY: Record<string, [MessageKey, string]> = {
  passed: ["sub.verify.passed", "ok"],
  failed: ["sub.verify.failed", "deny"],
  blocked: ["sub.verify.blocked", "ask"],
};

export const SUBAGENT_TAGS: Record<string, string> = {
  running: "ask",
  starting: "ask",
  ready: "ok",
  merged: "ok",
  conflict: "deny",
  failed: "deny",
};

/** The tag a work-log row carries for how the call ended: tone and text key. */
export const TOOL_STATE: Record<string, [string, MessageKey]> = {
  running: ["ask", "row.state.running"],
  ok: ["ok", "row.state.ok"],
  error: ["deny", "row.state.error"],
};

export const VERIFY_STATE: Record<string, [string, MessageKey]> = {
  running: ["", "verify.state.running"],
  passed: ["ok", "verify.state.passed"],
  retrying: ["ask", "verify.state.retrying"],
  failed: ["deny", "verify.state.failed"],
  blocked: ["deny", "verify.state.blocked"],
};

export const VERIFY_ROW_KEYS: Record<string, MessageKey> = {
  running: "verify.row.running",
  passed: "verify.row.passed",
  failed: "verify.row.failed",
  timeout: "verify.row.timeout",
  blocked: "verify.row.blocked",
};

const SETTLED_KEYS: Record<string, MessageKey> = {
  rolled_back: "change.settled.rolled_back",
  conflict: "change.settled.conflict",
  unknown: "change.settled.unknown",
  denied: "change.settled.denied",
};

/** A change's settled state, for the review page's label callback. */
export function settledText(t: Translate, settled: string): string {
  const key = SETTLED_KEYS[settled];
  return key === undefined ? settled : t(key);
}
