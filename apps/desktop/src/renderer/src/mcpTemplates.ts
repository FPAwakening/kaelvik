import type { MessageKey } from "@kaelvik/i18n";

/** Ready-made settings for common MCP servers, filled into a new entry for the person to finish. */
export interface McpTemplate {
  id: string;
  label: MessageKey;
  name: string;
  commandLine: MessageKey;
  /** `NAME=value` lines; a value in 「」 is for the person to replace. */
  env: MessageKey | "";
  /** What it needs before it works. */
  note: MessageKey;
}

export const MCP_TEMPLATES: readonly McpTemplate[] = [
  {
    id: "filesystem",
    label: "mcp.tpl.filesystem.label",
    name: "filesystem",
    commandLine: "mcp.tpl.filesystem.command",
    env: "",
    note: "mcp.tpl.filesystem.note",
  },
  {
    id: "fetch",
    label: "mcp.tpl.fetch.label",
    name: "fetch",
    commandLine: "mcp.tpl.fetch.command",
    env: "",
    note: "mcp.tpl.fetch.note",
  },
  {
    id: "memory",
    label: "mcp.tpl.memory.label",
    name: "memory",
    commandLine: "mcp.tpl.memory.command",
    env: "",
    note: "mcp.tpl.memory.note",
  },
  {
    id: "sqlite",
    label: "mcp.tpl.sqlite.label",
    name: "sqlite",
    commandLine: "mcp.tpl.sqlite.command",
    env: "",
    note: "mcp.tpl.sqlite.note",
  },
  {
    id: "github",
    label: "mcp.tpl.github.label",
    name: "github",
    commandLine: "mcp.tpl.github.command",
    env: "mcp.tpl.github.env",
    note: "mcp.tpl.github.note",
  },
  {
    id: "http-local",
    label: "mcp.tpl.local.label",
    name: "local-http",
    commandLine: "mcp.tpl.local.command",
    env: "",
    note: "mcp.tpl.local.note",
  },
];

/** Whether a value still has a placeholder from a template left in it. */
export function hasPlaceholder(text: string): boolean {
  return /「[^」]*」/.test(text);
}

/** The name for a server from a template, unique among those already there. */
export function templateName(template: McpTemplate, taken: readonly string[]): string {
  let name = template.name;
  for (let n = 2; taken.includes(name); n++) name = `${template.name}-${n}`;
  return name;
}
