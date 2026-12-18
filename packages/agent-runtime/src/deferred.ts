import type { Message, ToolCall, ToolDefinition, ToolGateway, ToolOutcome } from "@kaelvik/engine";

/** The tool that finds and activates deferred tools. */
export const TOOL_SEARCH: ToolDefinition = {
  name: "tool_search",
  description:
    "Find tools that are not currently shown and activate them for this conversation. Use it when the task needs a capability you do not have in the tool list: browser control, visual regression checks against baseline screenshots, web access, repository or semantic code search, language-server navigation, background command output, subagents, project memory, or an external MCP tool. Activated tools can be called from your next reply. Pass names when you know them exactly; otherwise use a short query. If you already know a hidden tool and its arguments exactly, you may call it directly; it will be activated for later replies. Activation only reveals the tool — every use is still checked by policy and approval rules.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "What you need to do, or part of a tool name or description.",
      },
      names: {
        type: "array",
        items: { type: "string" },
        description: "Exact tool names to activate when known.",
      },
    },
  },
};

/** Tools ordinary coding work needs every turn; everything else starts deferred. */
export const ALWAYS_VISIBLE = [
  "file_read",
  "file_list",
  "file_search",
  "file_find",
  "file_edit",
  "file_delete",
  "file_write",
  "shell_run",
  "shell_exec",
  "shell_type",
  "ask_question",
  "git_submit",
  "todo_write",
  // A project or personal skill is already advertised by name in the prompt;
  // hiding its tiny reader would only add a round trip to every matching task.
  "skill",
] as const;

/** Deferred tools that are useful only as a family. */
const FAMILIES: Record<string, readonly string[]> = {
  browser: [
    "browser_open",
    "browser_read",
    "browser_screenshot",
    "browser_click",
    "browser_type",
    "browser_console",
    "browser_close",
    "browser_viewport",
    "browser_scroll",
    "browser_hover",
    "browser_key",
    "browser_wait_for",
  ],
  visual: ["visual_check", "visual_baseline"],
  language: [
    "go_to_definition",
    "find_references",
    "hover",
    "workspace_symbols",
    "diagnostics",
    "rename_symbol",
    "code_action",
  ],
  jobs: ["shell_output", "shell_stop"],
  delegate: ["delegate", "subagent_merge", "subagent_discard"],
};

const FAMILY_OF = new Map(
  Object.values(FAMILIES).flatMap((names) => names.map((name) => [name, names] as const)),
);

const ACTIVATED_LINE = /^(?:Activated|Already active): ([^.\n]+)\./;

/**
 * Rebuilds a conversation's activation list from its stored messages, so a
 * reopened conversation still offers the tools its transcript says were
 * activated. Replays in order: `tool_search` results contribute their
 * Activated/Already active lines, and direct calls to non-visible tools
 * contribute their families, the same LRU list the runtime keeps.
 */
export function replayedTools(
  history: readonly Message[],
  options: { maxActive?: number } = {},
): string[] {
  const maxActive = Math.max(1, options.maxActive ?? 12);
  const active: string[] = [];
  const always = new Set<string>([...ALWAYS_VISIBLE, TOOL_SEARCH.name]);
  const activate = (names: readonly string[]) => {
    for (const name of names) {
      const at = active.indexOf(name);
      if (at >= 0) active.splice(at, 1);
      active.push(name);
    }
    active.splice(0, Math.max(0, active.length - maxActive));
  };
  for (const message of history) {
    if (message.role === "tool" && message.toolName === TOOL_SEARCH.name) {
      for (const line of message.content.split("\n")) {
        const hit = ACTIVATED_LINE.exec(line);
        if (hit !== null) {
          activate(
            (hit[1] ?? "")
              .split(",")
              .map((name) => name.trim())
              .filter((name) => name !== ""),
          );
        }
      }
    }
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "tool_call" && !always.has(part.name) && !active.includes(part.name)) {
          // An exact call to a deferred tool activates its family; a call to a
          // name the catalog does not carry ends up filtered out on listing.
          activate(familyOf(part.name));
        }
      }
    }
  }
  return active;
}

export interface DeferredToolsOptions {
  /** Additional tools never to defer. */
  always?: readonly string[];
  /** How many deferred tools may be active at once; oldest ones drop out beyond it. */
  maxActive?: number;
  /**
   * Activation state, least recently activated first. Passed in by a host that
   * rebuilds its tool chain per run so activation still belongs to the conversation.
   * The wrapper mutates this array.
   */
  active?: string[];
}

const normalize = (text: string) => text.toLowerCase();
const tokens = (text: string) =>
  normalize(text)
    .split(/[^a-z0-9_]+/)
    .filter(Boolean);

/** The activation decision for one family member; unrelated tools with the same score stay separate. */
function familyOf(name: string): readonly string[] {
  return FAMILY_OF.get(name) ?? [name];
}

/**
 * Hides seldom-used tools behind `tool_search`. This is a context-management
 * layer, not a security boundary: activation only controls what the model is
 * offered, while execution still goes through the underlying gateway and the
 * permission wrappers outside it.
 */
export function withDeferredTools(
  gateway: ToolGateway,
  options: DeferredToolsOptions = {},
): ToolGateway {
  const always = new Set<string>([...ALWAYS_VISIBLE, TOOL_SEARCH.name, ...(options.always ?? [])]);
  const maxActive = Math.max(1, options.maxActive ?? 12);
  /** Active deferred tools, least recently activated first. */
  const active = options.active ?? [];

  const catalog = async () => {
    const all = await gateway.list();
    const visible = all.filter((tool) => always.has(tool.name));
    const deferred = all.filter((tool) => !always.has(tool.name));
    return { all, visible, deferred };
  };

  const activate = (names: readonly string[]) => {
    const activated: string[] = [];
    for (const name of names) {
      const at = active.indexOf(name);
      if (at >= 0) active.splice(at, 1);
      else activated.push(name);
      active.push(name);
    }
    const dropped = active.splice(0, Math.max(0, active.length - maxActive));
    return { activated, dropped };
  };

  const score = (tool: ToolDefinition, query: string) => {
    const needle = normalize(query.trim());
    if (needle === "") return 0;
    const name = normalize(tool.name);
    const description = normalize(tool.description);
    let value = 0;
    if (name.includes(needle)) value += 10;
    if (description.includes(needle)) value += 4;
    for (const token of tokens(needle)) {
      if (name.includes(token)) value += 3;
      if (description.includes(token)) value += 1;
    }
    return value;
  };

  const search = async (args: Record<string, unknown>): Promise<ToolOutcome> => {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    const requested = Array.isArray(args.names)
      ? args.names.filter((name): name is string => typeof name === "string" && name !== "")
      : [];
    if (query === "" && requested.length === 0) {
      return { content: "tool_search needs a query or exact names.", isError: true };
    }
    const { visible, deferred } = await catalog();
    const byName = new Map(deferred.map((tool) => [tool.name, tool]));
    const already = requested.filter((name) => visible.some((tool) => tool.name === name));
    const chosen = new Set<string>();
    const unknown: string[] = [];

    for (const name of requested) {
      if (byName.has(name)) {
        for (const member of familyOf(name)) if (byName.has(member)) chosen.add(member);
      } else if (!already.includes(name)) {
        unknown.push(name);
      }
    }

    if (query !== "") {
      const ranked = deferred
        .map((tool) => ({ tool, value: score(tool, query) }))
        .filter((hit) => hit.value > 0)
        .sort((a, b) => b.value - a.value || a.tool.name.localeCompare(b.tool.name));
      // Exact or near-exact name hits are intentional; otherwise take a small top set.
      const take = ranked.some((hit) => normalize(hit.tool.name) === normalize(query)) ? 1 : 3;
      for (const hit of ranked.slice(0, take)) {
        for (const member of familyOf(hit.tool.name)) if (byName.has(member)) chosen.add(member);
      }
    }

    if (chosen.size === 0) {
      if (unknown.length === 0 && already.length > 0) {
        return {
          content: `Already visible: ${already.join(", ")}. No activation was needed.`,
          isError: false,
        };
      }
      const hint = deferred
        .slice(0, 12)
        .map((tool) => tool.name)
        .join(", ");
      return {
        content: `No deferred tool matched${query === "" ? "" : ` "${query}"`}.${unknown.length > 0 ? ` Unknown: ${unknown.join(", ")}.` : ""} Deferred tools include: ${hint}${deferred.length > 12 ? ", …" : ""}.`,
        isError: true,
      };
    }

    const { activated, dropped } = activate([...chosen]);
    const lines = [
      activated.length > 0
        ? `Activated: ${activated.join(", ")}. These tools are available from your next reply.`
        : "These tools were already active.",
    ];
    if (activated.length !== chosen.size) {
      const again = [...chosen].filter((name) => !activated.includes(name));
      if (again.length > 0) lines.push(`Already active: ${again.join(", ")}.`);
    }
    if (already.length > 0) lines.push(`Already visible: ${already.join(", ")}.`);
    if (unknown.length > 0) lines.push(`Unknown: ${unknown.join(", ")}.`);
    if (dropped.length > 0) {
      lines.push(`No longer shown because the activation budget is full: ${dropped.join(", ")}.`);
    }
    lines.push("Activation does not approve anything; policy and confirmations still apply.");
    return { content: lines.join("\n"), isError: false };
  };

  return {
    async list(): Promise<readonly ToolDefinition[]> {
      const { visible, deferred } = await catalog();
      const byName = new Map(deferred.map((tool) => [tool.name, tool]));
      const activated = new Set(active);
      const shown = active.flatMap((name) => {
        const tool = byName.get(name);
        return tool === undefined ? [] : [tool];
      });
      const hidden = deferred
        .filter((tool) => !activated.has(tool.name))
        .map((tool) => ({ ...tool, deferred: true as const }));
      return [...visible, ...shown, TOOL_SEARCH, ...hidden];
    },
    async invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
      if (call.name === TOOL_SEARCH.name) return search(call.arguments);
      const { all, visible } = await catalog();
      if (
        always.has(call.name) ||
        active.includes(call.name) ||
        visible.some((tool) => tool.name === call.name)
      ) {
        return gateway.invoke(call, signal);
      }
      if (all.some((tool) => tool.name === call.name)) {
        // Exact use shows the caller already knows the tool. Permit it through the
        // same underlying checks, and make its schema visible for later turns.
        activate(familyOf(call.name).filter((name) => all.some((tool) => tool.name === name)));
        return gateway.invoke(call, signal);
      }
      return {
        content: `Unknown tool "${call.name}". If it is a deferred capability, activate it with tool_search first.`,
        isError: true,
      };
    },
  };
}
