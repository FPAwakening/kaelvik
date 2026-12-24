import { createHash } from "node:crypto";
import {
  type CoreGateway,
  CoreMcpStdio,
  connectorHeaders,
  McpClient,
  mcpAddress,
  mcpCommandLine,
  mcpEnvironment,
  splitCommandLine,
} from "@kaelvik/agent-runtime";
import type { McpStatus, PolicyInfo } from "../shared.js";
import type { McpServer } from "./settings.js";

/** What the runtime needs from the host: the open projects' cores, and policy/settings read at call time. */
export interface McpServersHost {
  projectCores: Map<string, { core: CoreGateway; ready: Promise<void> }>;
  policy: () => PolicyInfo;
  mcpSpecs: () => McpServer[];
  mintConnectorToken: (server: string) => Promise<{ token: string; expiresAt: number }>;
  currentWorkspace: () => string | undefined;
  /** Pushes the fresh server statuses to the windows: a start settles after the sync that launched it has returned. */
  reportMcp(): void;
}

/** The external tool servers of every open project: the person's own while unsigned, the organization's under signed policy. */
export function createMcpServers(host: McpServersHost) {
  /** The external tool servers running for a project, keyed by project and settings id. Each is owned by that project's security core. */
  const mcp = new Map<string, { client: McpClient; status: McpStatus; key: string }>();
  /** The servers the signed policy allows, keyed the same way and started on demand. */
  const orgMcp = new Map<string, { client: McpClient; command: string }>();

  const MCP_KEY_SEP = String.fromCharCode(31);

  function mcpKey(project: string, id: string): string {
    return project + MCP_KEY_SEP + id;
  }

  function mcpProject(key: string): string {
    return key.split(MCP_KEY_SEP)[0] ?? "";
  }

  /** A client whose stdio process belongs to the project's core rather than to this host process. */
  function sandboxedMcp(
    spec: ConstructorParameters<typeof McpClient>[0],
    core: CoreGateway,
    commandLine?: string,
  ): McpClient {
    return new McpClient(
      spec,
      new CoreMcpStdio(
        core,
        // Settings ids are UUIDs, but organization server names are administrator
        // text. The transport id is deliberately a bounded, control-free digest;
        // the human-facing server name stays unchanged in the tool names and cards.
        `mcp-${createHash("sha256").update(spec.id).digest("hex").slice(0, 32)}`,
        commandLine ?? mcpCommandLine(spec),
        mcpEnvironment(process.env, spec.env),
        spec.scope,
      ),
    );
  }

  /** The external servers the policy in force permits in one project: the organization's while it is signed. */
  function permittedClients(project: string, start = true): McpClient[] {
    const core = host.projectCores.get(project)?.core;
    if (core === undefined) return [];
    if (!host.policy().signed) {
      return [...mcp.entries()]
        .filter(([key]) => mcpProject(key) === project)
        .map(([, entry]) => entry.client);
    }
    const wanted = host.policy().mcpServers ?? [];
    for (const [key, entry] of orgMcp) {
      if (mcpProject(key) !== project) continue;
      if (
        !wanted.some(
          (server) =>
            mcpKey(project, `org-${server.name}`) === key && server.command === entry.command,
        )
      ) {
        entry.client.stop();
        orgMcp.delete(key);
      }
    }
    for (const server of start ? wanted : []) {
      const id = `org-${server.name}`;
      const key = mcpKey(project, id);
      if (orgMcp.has(key)) continue;
      const [command, ...args] = splitCommandLine(server.command);
      if (command === undefined) continue;
      const vouches =
        server.identity === "user" && mcpAddress({ command, args }) !== undefined
          ? { headers: connectorHeaders(server.name, host.mintConnectorToken) }
          : {};
      const client = sandboxedMcp(
        {
          id,
          name: server.name,
          command,
          args,
          env: {},
          ...vouches,
          // Scope only means anything for a local program; a remote connector
          // has no process to confine (ADR 0090).
          ...(mcpAddress({ command, args }) !== undefined ||
          (server.dir === undefined && server.network === undefined)
            ? {}
            : {
                scope: {
                  ...(server.dir === undefined ? {} : { dir: server.dir }),
                  ...(server.network === undefined ? {} : { network: server.network }),
                },
              }),
        },
        core,
        server.command,
      );
      orgMcp.set(key, { client, command: server.command });
      void client.start().catch(() => undefined);
    }
    return [...orgMcp.entries()]
      .filter(([key]) => mcpProject(key) === project)
      .map(([, entry]) => entry.client);
  }

  /** Starts the enabled servers in one project and stops the ones removed, disabled or changed. */
  async function syncMcpProject(project: string): Promise<void> {
    const known = host.projectCores.get(project);
    if (known === undefined) return;
    const wanted = host.policy().signed ? [] : host.mcpSpecs().filter((server) => server.enabled);
    for (const [key, entry] of [...mcp.entries()]) {
      if (mcpProject(key) !== project) continue;
      const id = key.slice(project.length + 1);
      const spec = wanted.find((server) => server.id === id);
      if (
        spec === undefined ||
        JSON.stringify(spec) !== entry.key ||
        (id === "kaelvik.magpie" && entry.status.state === "failed")
      ) {
        entry.client.stop();
        mcp.delete(key);
      }
    }
    for (const spec of wanted.filter((spec) => !mcp.has(mcpKey(project, spec.id)))) {
      const entry = {
        client: sandboxedMcp(spec, known.core),
        status: { state: "starting" } as McpStatus,
        key: JSON.stringify(spec),
      };
      const key = mcpKey(project, spec.id);
      mcp.set(key, entry);
      // A server start takes seconds and a settings save must not wait on it:
      // the status lands through reportMcp when the start settles instead.
      void (async () => {
        await known.ready.catch(() => undefined);
        if (mcp.get(key) !== entry) return;
        try {
          await entry.client.start();
          // The project may have been closed while the server was starting:
          // then forgetMcpProject already dropped this entry and the process must not live on.
          if (mcp.get(key) !== entry) {
            entry.client.stop();
            return;
          }
          entry.status = { state: "ready", tools: entry.client.tools.length };
        } catch (error) {
          if (mcp.get(key) === entry) {
            entry.status = {
              state: "failed",
              detail: (error instanceof Error ? error.message : String(error)).slice(0, 240),
            };
          }
        }
        host.reportMcp();
      })();
    }
  }

  /** Stops organization servers the policy no longer names. */
  function pruneOrgMcp(): void {
    const wanted = host.policy().signed ? (host.policy().mcpServers ?? []) : [];
    for (const [key, entry] of [...orgMcp.entries()]) {
      const project = mcpProject(key);
      const keep = wanted.some(
        (server) =>
          key === mcpKey(project, `org-${server.name}`) && server.command === entry.command,
      );
      if (!keep) {
        entry.client.stop();
        orgMcp.delete(key);
      }
    }
  }

  /** Starts or stops the servers of every project currently open. */
  async function syncMcp(): Promise<void> {
    pruneOrgMcp();
    await Promise.all([...host.projectCores.keys()].map((project) => syncMcpProject(project)));
  }

  /** Drops host-side client records for a project whose core is going away; closing the core stops the processes themselves. */
  function forgetMcpProject(project: string): void {
    for (const [key, entry] of [...mcp.entries()]) {
      if (mcpProject(key) !== project) continue;
      entry.client.stop();
      mcp.delete(key);
    }
    for (const [key, entry] of [...orgMcp.entries()]) {
      if (mcpProject(key) !== project) continue;
      entry.client.stop();
      orgMcp.delete(key);
    }
  }

  function personalMcpEntry(
    id: string,
  ): { client: McpClient; status: McpStatus; key: string } | undefined {
    const current = host.currentWorkspace();
    if (current !== undefined) {
      const here = mcp.get(mcpKey(current, id));
      if (here !== undefined) return here;
    }
    return [...mcp.entries()].find(([key]) => key.endsWith(MCP_KEY_SEP + id))?.[1];
  }

  /** Stops every client record; quitting also closes the owning cores, which stops the processes. */
  function stopAll(): void {
    for (const entry of mcp.values()) entry.client.stop();
    for (const entry of orgMcp.values()) entry.client.stop();
  }

  return {
    permittedClients,
    syncMcp,
    syncMcpProject,
    forgetMcpProject,
    personalMcpEntry,
    stopAll,
  };
}
