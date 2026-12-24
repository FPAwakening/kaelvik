import type { AgentSpec, McpClient } from "@kaelvik/agent-runtime";
import { describeHookInput, type HookDebugObserver, mcpToolName } from "@kaelvik/agent-runtime";
import type { ToolDefinition } from "@kaelvik/engine";
import { evaluateMarketHook, type McpReferenceEntry } from "@kaelvik/extensions";
import type { PolicyInfo } from "../shared.js";
import type { Conversation } from "./context.js";
import { t } from "./i18n.js";
import type { Market, RuntimeIdentity } from "./market.js";

export function sameEntry(
  selected: RuntimeIdentity | null,
  entry: RuntimeIdentity | null | undefined,
): boolean {
  return selected === null
    ? entry === null
    : selected.id === entry?.id && selected.digest === entry?.digest;
}

export function matchesMcp(
  entry: McpReferenceEntry,
  client: McpClient,
  tool: ToolDefinition,
): boolean {
  return client.running && client.spec.id === entry.serverId && entry.tools.includes(tool.name);
}

/** The referenced tools must resolve uniquely using their actual model-facing names. */
export function mcpAvailable(entry: McpReferenceEntry, clients: readonly McpClient[]): boolean {
  const all = clients
    .filter((client) => client.running)
    .flatMap((client) =>
      client.tools.map((tool) => ({
        client,
        tool,
        name: mcpToolName(client.spec.name, tool.name),
      })),
    );
  return entry.tools.every((name) => {
    const found = all.filter(
      ({ client, tool }) => tool.name === name && matchesMcp(entry, client, tool),
    );
    return found.length === 1 && all.filter((item) => item.name === found[0]?.name).length === 1;
  });
}

export async function selectedMcp(market: Market, c: Conversation, policy: PolicyInfo) {
  const selected = await market.runtimeSelection(c.project, c.id, "mcp");
  if (selected === null) return { selected, entry: undefined };
  const entry = (await market.activeRuntime("mcp", policy)).find((item) =>
    sameEntry(selected, item),
  );
  return { selected, entry };
}

/** Metadata for authoring a reference. Never start a connection or return configuration details. */
export async function referenceMetadata(
  configured: readonly { id: string; name: string }[],
  clients: readonly McpClient[],
  hostTools: (names: readonly string[]) => Promise<string[]>,
) {
  const candidates = clients
    .filter((client) => client.running)
    .flatMap((client) =>
      client.tools.map((tool) => ({
        client,
        tool,
        name: mcpToolName(client.spec.name, tool.name),
      })),
    );
  const allowed = new Set(await hostTools(["mcp", ...candidates.map((entry) => entry.name)]));
  const counts = new Map<string, number>();
  for (const entry of candidates) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
  return configured
    .filter((entry) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?![\s\S])/.test(entry.id))
    .flatMap(({ id, name }) => {
      const tools = candidates
        .filter(
          ({ client, tool, name }) =>
            client.spec.id === id &&
            allowed.has(name) &&
            counts.get(name) === 1 &&
            /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}(?![\s\S])/.test(tool.name),
        )
        .map(({ tool }) => tool.name);
      if (!allowed.has("mcp") && tools.length === 0) return [];
      return [
        {
          name,
          serverId: id,
          tools,
          ready: clients.some((client) => client.spec.id === id && client.running),
        },
      ];
    });
}

/** Selection changes may remove tools from a running turn, but never add tools mid-turn. */
export async function marketMcpFilter(
  market: Market,
  c: Conversation,
  policy: PolicyInfo,
  initial: RuntimeIdentity | null,
): Promise<(client: McpClient, tool: ToolDefinition) => boolean> {
  const { selected, entry } = await selectedMcp(market, c, policy);
  if (selected === null && initial === null) return () => true;
  if (initial !== null && !sameEntry(initial, selected)) return () => false;
  if (!entry) return () => false;
  return (client, tool) => matchesMcp(entry.content, client, tool);
}

export async function validMarketProcedure(
  market: Market,
  c: Conversation,
  policy: PolicyInfo,
): Promise<boolean> {
  if (!c.marketProcedure) return true;
  if (c.flow.mode !== "sop") return false;
  return (await market.activeRuntime("sop", policy)).some(
    (item) =>
      sameEntry(c.marketProcedure ?? null, item) &&
      item.content.procedureId === c.flow.procedure &&
      policy.procedures.some((procedure) => procedure.id === c.flow.procedure),
  );
}

/** The guard is entirely local. It receives only a tool name, never its arguments or result. */
export function marketGuard(
  market: Market,
  c: Conversation,
  policy: () => PolicyInfo,
  debug?: HookDebugObserver,
  externalGuard?: (tool: string) => Promise<string | undefined>,
) {
  return async (tool: string, signal?: AbortSignal): Promise<string | undefined> => {
    if (!(await validMarketProcedure(market, c, policy()))) {
      return t("main.market.runtimeRevoked");
    }
    for (const hook of await market.activeRuntime("hook", policy())) {
      const ticket = await debug?.before(
        {
          source: "market",
          hookId: hook.id,
          event: "before_tool",
          input: describeHookInput({ event: "before_tool", tool }),
        },
        signal,
      );
      if (ticket?.proceed === false || signal?.aborted) {
        debug?.after(ticket?.id, "cancelled", { code: 1, stdoutChars: 0, stderrChars: 0 });
        return t("main.market.runtimeHookVeto", { id: hook.id });
      }
      if (
        ticket?.id &&
        !(await market.activeRuntime("hook", policy())).some((current) => sameEntry(hook, current))
      ) {
        debug?.after(ticket.id, "failed", { code: 1, stdoutChars: 0, stderrChars: 0 });
        return t("main.market.runtimeHookVeto", { id: hook.id });
      }
      const denied = evaluateMarketHook(hook.content, { event: "before_tool", tool }) === "deny";
      debug?.after(ticket?.id, denied ? "refused" : "passed", {
        code: denied ? 1 : 0,
        stdoutChars: 0,
        stderrChars: 0,
      });
      if (!denied) continue;
      await market
        .runtimeEvent(hook, "runtimeDenied", "before_tool", c.core)
        .catch(() => undefined);
      return t("main.market.runtimeHookVeto", { id: hook.id });
    }
    try {
      return await externalGuard?.(tool);
    } catch {
      return t("main.market.runtimeRevoked");
    }
  };
}

/** Personal/project specialists win by name. Market specialists are always read-only. */
export async function marketSpecialists(
  market: Market,
  c: Conversation,
  policy: () => PolicyInfo,
  agents: AgentSpec[],
) {
  const bound = new Map<AgentSpec, RuntimeIdentity>();
  for (const entry of await market.activeRuntime("subagent", policy())) {
    const spec = entry.content;
    if (agents.some((agent) => agent.name === spec.name)) continue;
    const agent: AgentSpec = {
      name: spec.name,
      description: spec.description,
      body: spec.instructions,
      tools: spec.tools,
      source: `extension ${entry.id}`,
    };
    agents.push(agent);
    bound.set(agent, entry);
  }
  const currentEntry = async (spec: AgentSpec) => {
    const ref = bound.get(spec);
    if (!ref) return undefined;
    return (await market.activeRuntime("subagent", policy())).find((entry) =>
      sameEntry(ref, entry),
    );
  };
  return {
    authorizeSpecialist: async (spec: AgentSpec) =>
      !bound.has(spec) || (await currentEntry(spec)) !== undefined,
    onSpecialistStart: async (spec: AgentSpec) => {
      const entry = await currentEntry(spec);
      if (entry)
        await market.runtimeEvent(entry, "runtimeUsed", "subagent", c.core).catch(() => undefined);
    },
  };
}
