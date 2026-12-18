import type { ToolCall, ToolDefinition, ToolGateway, ToolOutcome } from "@kaelvik/engine";

/** What `limited` needs of the security core. */
export interface HostLimits {
  /** The core's own tools, as it offers them right now. */
  list(): Promise<readonly ToolDefinition[]>;
  /** Which of the host's tools the core lets it offer; with `record`, refusals are audited. */
  hostTools(names: readonly string[], record?: boolean): Promise<string[]>;
  /** Who can approve a refusal, when the signed policy names anyone (FR-AC-11). */
  approvers?(): Promise<string[]>;
  /** Marks that outside content just entered the conversation; high-risk calls drop to asks for a bounded window (FR-SE-03). */
  untrusted?(source: string): Promise<void>;
}

/** Host tools whose results are outside content the model must not act on unchecked. */
const OUTSIDE = /^(web_fetch|web_search|browser_|mcp_|kb_search)/;

/**
 * Puts every tool the host adds (the task list, web pages, subagents,
 * external servers) under the same limits as the core's own: the mode, the
 * step of a procedure, and the person's role. The core decides; this only
 * asks it and obeys. It must be the outermost wrapper, so nothing added
 * beneath it escapes.
 */
export function limited(tools: ToolGateway, core: HostLimits): ToolGateway {
  const own = async () => new Set((await core.list()).map((tool) => tool.name));
  return {
    async list(): Promise<readonly ToolDefinition[]> {
      const [all, cores] = await Promise.all([tools.list(), own()]);
      const added = all.filter((tool) => !cores.has(tool.name)).map((tool) => tool.name);
      const permitted = new Set(await core.hostTools(added));
      return all.filter((tool) => cores.has(tool.name) || permitted.has(tool.name));
    },
    async invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
      // The core's own tools are checked by the core when they run.
      if (!(await own()).has(call.name)) {
        const permitted = await core.hostTools([call.name], true);
        if (!permitted.includes(call.name)) {
          const names = (await core.approvers?.().catch(() => [])) ?? [];
          const ask = names.length === 0 ? "" : ` You can ask ${names.join(" or ")} to approve it.`;
          return {
            content: `Denied by policy: ${call.name} is not allowed in the current mode or step, or by your role in this project.${ask}`,
            isError: true,
          };
        }
      }
      const outcome = await tools.invoke(call, signal);
      // Outside content entered the transcript: tell the core so the calls
      // that follow it ask the person instead of running quietly (FR-SE-03).
      if (!outcome.isError && OUTSIDE.test(call.name)) {
        const source = call.name.startsWith("browser_")
          ? "browser"
          : call.name.startsWith("mcp_")
            ? "mcp"
            : call.name;
        await core.untrusted?.(source).catch(() => undefined);
      }
      return outcome;
    },
  };
}
