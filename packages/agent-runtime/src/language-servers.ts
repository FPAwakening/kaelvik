import { readFile, writeFile } from "node:fs/promises";
import type { LspConfig, LspStatus } from "./core-gateway.js";
import { rt } from "./text.js";

/** The person's language-server settings, kept in the app's data directory (never the project's). */
export interface LanguageServerSettings {
  enabled: boolean;
  /** After the agent edits a file, add the problems the edit introduced to the tool's result. */
  diagnosticsOnEdit: boolean;
  /** Per language: a command of the person's own (empty keeps the default) or switched off. */
  servers: { language: string; command: string; enabled: boolean }[];
}

/** One language server as the settings page shows it. */
export interface LanguageServerView {
  language: string;
  label: string;
  extensions: string[];
  /** The commands tried in order when none of the person's own is set. */
  defaults: string[];
  state:
    | "disabled"
    | "running"
    | "indexing"
    | "crashed"
    | "failed"
    | "missing"
    | "idle"
    | "available";
  /** How many conversations have it running now. */
  running: number;
  program?: string;
  problem?: string;
  lastError?: string;
  restarts: number;
}

export interface LanguageServersView {
  settings: LanguageServerSettings;
  servers: LanguageServerView[];
}

/** The languages the core knows; a person may give any of them another command or switch it off. */
export const LANGUAGES = ["typescript", "python", "rust", "go", "java"] as const;

export const DEFAULT_LANGUAGE_SERVERS: LanguageServerSettings = {
  enabled: true,
  diagnosticsOnEdit: true,
  servers: [],
};

/** Reads what the settings page sent, or says what is wrong with it. */
export function parseLanguageServers(raw: unknown): LanguageServerSettings | string {
  if (typeof raw !== "object" || raw === null) return rt("rt.lsp.badShape");
  const given = raw as { enabled?: unknown; diagnosticsOnEdit?: unknown; servers?: unknown };
  const servers: LanguageServerSettings["servers"] = [];
  const list = Array.isArray(given.servers) ? given.servers : [];
  for (const item of list as { language?: unknown; command?: unknown; enabled?: unknown }[]) {
    const language = typeof item.language === "string" ? item.language : "";
    if (!(LANGUAGES as readonly string[]).includes(language))
      return rt("rt.lsp.unknownLanguage", { language });
    const command = typeof item.command === "string" ? item.command.trim() : "";
    if (command.length > 500 || /[\r\n\0]/.test(command)) {
      return rt("rt.lsp.badCommand");
    }
    if (servers.some((server) => server.language === language)) {
      return rt("rt.lsp.duplicate", { language });
    }
    const enabled = item.enabled !== false;
    // Nothing changed from the default is not worth keeping.
    if (command === "" && enabled) continue;
    servers.push({ language, command, enabled });
  }
  return {
    enabled: given.enabled !== false,
    diagnosticsOnEdit: given.diagnosticsOnEdit !== false,
    servers,
  };
}

/** The saved settings; the defaults when there are none or they cannot be read. */
export async function loadLanguageServers(file: string): Promise<LanguageServerSettings> {
  try {
    const parsed = parseLanguageServers(JSON.parse(await readFile(file, "utf8")));
    return typeof parsed === "string" ? DEFAULT_LANGUAGE_SERVERS : parsed;
  } catch {
    return DEFAULT_LANGUAGE_SERVERS;
  }
}

export async function saveLanguageServers(
  file: string,
  settings: LanguageServerSettings,
): Promise<void> {
  await writeFile(file, JSON.stringify(settings, null, 2), "utf8");
}

/** The settings in the form the core's `lsp.configure` takes. */
export function coreConfig(settings: LanguageServerSettings): LspConfig {
  return {
    enabled: settings.enabled,
    diagnosticsOnEdit: settings.diagnosticsOnEdit,
    servers: settings.servers.map((server) => ({
      language: server.language,
      ...(server.command === "" ? {} : { command: server.command }),
      enabled: server.enabled,
    })),
  };
}

/** Which state says the most about a server, when several conversations each have their own. */
const WEIGHT: Record<LanguageServerView["state"], number> = {
  indexing: 8,
  running: 7,
  crashed: 6,
  failed: 5,
  idle: 4,
  available: 3,
  missing: 2,
  disabled: 1,
};

/** One row per language from what every running core reports. */
export function mergeStatus(reports: readonly LspStatus[]): LanguageServerView[] {
  const rows = new Map<string, LanguageServerView>();
  for (const report of reports) {
    for (const server of report.servers) {
      const live = server.state === "running" || server.state === "indexing" ? 1 : 0;
      const known = rows.get(server.language);
      if (known === undefined) {
        rows.set(server.language, {
          language: server.language,
          label: server.label,
          extensions: server.extensions,
          defaults: server.commands,
          state: server.state,
          running: live,
          restarts: server.restarts,
          ...(server.program === undefined ? {} : { program: server.program }),
          ...(server.problem === undefined ? {} : { problem: server.problem }),
          ...(server.lastError === undefined ? {} : { lastError: server.lastError }),
        });
        continue;
      }
      known.running += live;
      known.restarts += server.restarts;
      if (WEIGHT[server.state] > WEIGHT[known.state]) known.state = server.state;
      if (known.program === undefined && server.program !== undefined) {
        known.program = server.program;
      }
      if (known.lastError === undefined && server.lastError !== undefined) {
        known.lastError = server.lastError;
      }
    }
  }
  return [...rows.values()];
}
