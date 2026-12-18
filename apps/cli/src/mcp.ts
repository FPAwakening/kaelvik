/**
 * External tool servers for the command line (ADR 0095). The person's own
 * servers are declared in `<home>/mcp.json` as `{ "servers": [...] }` with the
 * desktop's server shape; while a signed policy is in force its `mcpServers`
 * replace that list, exactly as on the desktop. Local servers run inside the
 * security core's command confinement, and every call still asks whoever is
 * at the keyboard — nothing here is ever approved in advance.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ConnectorTokenMint,
  type CoreGateway,
  CoreMcpStdio,
  connectorHeaders,
  McpClient,
  type McpServerSpec,
  mcpAddress,
  mcpCommandLine,
  mcpEnvironment,
  splitCommandLine,
} from "@kaelvik/agent-runtime";
import type { PolicySummary } from "@kaelvik/protocol";

/** One entry of `<home>/mcp.json`. */
interface McpFileEntry {
  name?: unknown;
  command?: unknown;
  args?: unknown;
  env?: unknown;
  enabled?: unknown;
  scope?: { dir?: unknown; network?: unknown };
}

/** Reads `<home>/mcp.json`; a missing file means no servers, a malformed one is named and ignored. */
export function loadMcpServers(home: string): { servers: McpServerSpec[]; problems: string[] } {
  const file = join(home, "mcp.json");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { servers: [], problems: [] };
  }
  const entries =
    typeof raw === "object" && raw !== null && Array.isArray((raw as { servers?: unknown }).servers)
      ? ((raw as { servers: unknown[] }).servers as McpFileEntry[])
      : [];
  const servers: McpServerSpec[] = [];
  const problems: string[] = [];
  entries.forEach((entry, index) => {
    const where = `mcp.json server ${index + 1}`;
    if (entry === null || typeof entry !== "object") {
      problems.push(`${where} is not an object`);
      return;
    }
    if (entry.enabled === false) return;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const command = typeof entry.command === "string" ? entry.command.trim() : "";
    if (name === "" || command === "") {
      problems.push(`${where} needs a name and a command`);
      return;
    }
    const env =
      entry.env === undefined
        ? {}
        : typeof entry.env === "object" &&
            entry.env !== null &&
            Object.values(entry.env).every((value) => typeof value === "string")
          ? (entry.env as Record<string, string>)
          : undefined;
    const scope = mcpScope(entry.scope, `${where} (${name})`, problems);
    // `command` may be a whole line ("npx -y srv") or a bare program with args separate.
    if (entry.args === undefined) {
      const [prog, ...rest] = splitCommandLine(command);
      if (prog === undefined || env === undefined) {
        problems.push(`${where} (${name}) is malformed`);
        return;
      }
      servers.push({ id: `cli-${index}-${name}`, name, command: prog, args: rest, env, ...scope });
      return;
    }
    if (
      env === undefined ||
      !Array.isArray(entry.args) ||
      !entry.args.every((a) => typeof a === "string")
    ) {
      problems.push(`${where} (${name}) has malformed args or env`);
      return;
    }
    servers.push({
      id: `cli-${index}-${name}`,
      name,
      command,
      args: entry.args as string[],
      env,
      ...scope,
    });
  });
  return { servers, problems };
}

function mcpScope(
  scope: McpFileEntry["scope"],
  where: string,
  problems: string[],
): { scope?: { dir?: string; network?: string[] } } {
  if (scope === undefined) return {};
  if (scope === null || typeof scope !== "object") {
    problems.push(`${where} has a malformed scope`);
    return {};
  }
  const dir = typeof scope.dir === "string" && scope.dir.trim() !== "" ? scope.dir : undefined;
  const network =
    scope.network === undefined
      ? undefined
      : Array.isArray(scope.network) && scope.network.every((item) => typeof item === "string")
        ? (scope.network as string[])
        : undefined;
  if (scope.network !== undefined && network === undefined) {
    problems.push(`${where} has a malformed scope.network`);
  }
  if (dir === undefined && network === undefined) return {};
  return {
    scope: { ...(dir === undefined ? {} : { dir }), ...(network === undefined ? {} : { network }) },
  };
}

/**
 * The servers a signed policy declares (ADR 0095): command lines like the
 * console edits them, `identity: "user"` remote connectors get their
 * credential minted lazily through `mint` — absent without a session.
 */
export function orgMcpServers(
  declared: PolicySummary["mcpServers"],
  mint?: ConnectorTokenMint,
): McpServerSpec[] {
  const specs: McpServerSpec[] = [];
  for (const server of declared) {
    const [command, ...args] = splitCommandLine(server.command);
    if (command === undefined) continue;
    const remote = mcpAddress({ command, args }) !== undefined;
    specs.push({
      id: `org-${server.name}`,
      name: server.name,
      command,
      args,
      env: {},
      ...(server.identity === "user" && remote && mint !== undefined
        ? { headers: connectorHeaders(server.name, mint) }
        : {}),
      ...(remote || (server.dir === undefined && server.network === undefined)
        ? {}
        : {
            scope: {
              ...(server.dir === undefined ? {} : { dir: server.dir }),
              ...(server.network === undefined ? {} : { network: server.network }),
            },
          }),
    });
  }
  return specs;
}

/**
 * One client per declared server, each owned and confined by `core`. They
 * start in the background: a server that is still greeting, or that failed,
 * simply offers no tools yet — `withMcp` lists only the running ones.
 */
export function connectMcpServers(
  core: CoreGateway,
  specs: readonly McpServerSpec[],
  onProblem: (detail: string) => void,
): McpClient[] {
  return specs.map((spec) => {
    const transport = `mcp-${createHash("sha256").update(spec.id).digest("hex").slice(0, 32)}`;
    const client = new McpClient(
      spec,
      new CoreMcpStdio(
        core,
        transport,
        mcpCommandLine(spec),
        mcpEnvironment(process.env, spec.env),
        spec.scope,
      ),
    );
    void client
      .start()
      .catch((error: unknown) =>
        onProblem(
          `${spec.name}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 240),
        ),
      );
    return client;
  });
}
