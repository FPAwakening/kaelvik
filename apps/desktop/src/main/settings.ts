import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  mcpAddress,
  mcpAddressProblem,
  type SearchConfig,
  splitCommandLine,
} from "@kaelvik/agent-runtime";
import type { PolicyDlp, RedactMode } from "@kaelvik/protocol";
import type {
  MagpieOptions,
  McpInput,
  ModelProfileView,
  ModelRole,
  SettingsView,
} from "../shared.js";
import { t } from "./i18n.js";
import { sealDurable } from "./sealing.js";

/** One way of reaching a model, as stored. The key never leaves the main process. */
export interface ModelProfile {
  id: string;
  transport?: typeof fetch;
  /** What the person calls it. */
  name: string;
  /** Base URL up to and including the version segment. */
  baseUrl: string;
  /** The model's name as the endpoint expects it. */
  model: string;
  apiKey: string;
  /** The model's input window, in tokens. */
  contextTokens: number;
  effort?: "" | "low" | "medium" | "high";
  vision?: boolean;
  protocol?: "openai" | "anthropic" | "openai-responses";
  /** The most the model may write in one reply; absent leaves it to the model's known default. */
  maxOutputTokens?: number;
  /** Price per million input/output tokens, for the session's cost meter; unset or 0 when unknown. */
  inputPrice?: number;
  outputPrice?: number;
  /** Price per million prompt-cache read/write tokens; unset prices them at inputPrice. */
  cacheReadPrice?: number;
  cacheWritePrice?: number;
}

/** An environment model is reconstructed on each start until settings are saved.
 * Its identity follows the named endpoint and protocol, not an ephemeral process,
 * display label, or credential. A different endpoint or model must be selected anew.
 */
function environmentProfileId(seed: Omit<ModelProfile, "id">): string {
  const identity = createHash("sha256")
    .update(
      JSON.stringify([seed.baseUrl.replace(/\/+$/, ""), seed.model, seed.protocol ?? "openai"]),
    )
    .digest("hex");
  return `env-${identity}`;
}

/** An external tool server, as stored. Its environment may hold credentials. */
export interface McpServer {
  headers?: () => Promise<Record<string, string>>;
  revision?: string;
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  enabled: boolean;
  /** The server's own confinement scope (ADR 0090); absent means the workspace and the command network rules. */
  scope?: { dir?: string; network?: string[] };
}

export interface Settings {
  magpie?: { options: MagpieOptions; selection?: string };
  models: ModelProfile[];
  mcp?: McpServer[];
  /** Which profile does which job. A job with no profile falls back to the main one. */
  roles: Partial<Record<ModelRole, string>>;
  /** Ordered backups a role's profile gives way to when it keeps failing. */
  backups?: Partial<Record<ModelRole, string[]>>;
  /** Route each request to the quick or the main model by how hard it is. */
  auto?: boolean;
  /** The web search service to ask, with its key. */
  search?: SearchConfig;
  /**
   * Spending caps (ADR 0088/0096). `sessionTokens` bounds one conversation's
   * whole token spend, `dailyTokens` the day's across conversations;
   * `sessionCost`/`dailyCost` do the same in the currency the model's
   * per-million-token prices are entered in (only priced models count
   * toward them). 0 or absent means unbounded.
   */
  budgets?: {
    sessionTokens?: number;
    dailyTokens?: number;
    sessionCost?: number;
    dailyCost?: number;
  };
  /**
   * Crash reporting (ADR 0089): dumps are collected locally always and
   * uploaded only when `enabled` and `url` names a collector the person or
   * the organization runs. Both absent means collect-only, never upload.
   */
  crash?: { enabled?: boolean; url?: string };
  /**
   * A system-wide key chord that summons the window (FR-WS-06). Absent or
   * disabled means none is registered; the accelerator is Electron's format
   * ("CommandOrControl+Alt+K").
   */
  hotkey?: { enabled?: boolean; accelerator?: string };
  /**
   * Outbound content checking (FR-SE-02): `scope` picks which tiers mask —
   * "secrets" keeps only credential shapes, assigned-secret names and the
   * organization's domains; "full" also masks personal identifiers and
   * private addresses; "off" masks nothing. `restore` gives masked spans
   * stable placeholders the host puts back inside file-tool arguments, so
   * edits anchored on masked text still apply; false keeps them irreversible.
   * `rules` switches built-ins off individually and layers custom patterns on.
   * A signed policy's `dlp` overrides or joins whatever is stored here.
   */
  dlp?: DlpSetting;
  /**
   * The agent's own browser: `persist` keeps one profile under userData shared
   * by every conversation, so pages it signed in to stay signed in between runs;
   * false gives each conversation a fresh guest profile closed with it.
   */
  browser?: {
    persist?: boolean;
    /**
     * The person's own choice of whether browser pages face the network rules,
     * per dimension — true means they do not. Consulted only where the policy
     * in force leaves the dimension to the person; a signed bundle's pin always wins.
     */
    open?: { agent?: boolean; human?: boolean };
  };
  /**
   * The personal network allowlist: host patterns the person added beside the
   * built-in destinations. Pushed into every running core at runtime; under a
   * signed organization policy the cores ignore it, because a local list must
   * never widen what the organization pins down.
   */
  networkAllow?: string[];
}

/** How settings are sealed at rest; the operating system's credential store in the app. */
export interface Sealer {
  available(): boolean;
  seal(text: string): Buffer;
  open(data: Buffer): string;
}

const ROLES: readonly ModelRole[] = ["main", "summary", "explore", "quick", "embedding"];

/** What the settings page sends for one profile. An empty key means "keep the one already stored". */
export interface ModelProfileInput {
  id?: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  contextTokens: number;
  effort?: "" | "low" | "medium" | "high";
  vision?: boolean;
  protocol?: "openai" | "anthropic" | "openai-responses";
  /** The most the model may write in one reply; absent leaves it to the model's known default. */
  maxOutputTokens?: number;
  /** Price per million input/output tokens, for the session's cost meter; unset or 0 when unknown. */
  inputPrice?: number;
  outputPrice?: number;
  /** Price per million prompt-cache read/write tokens; unset prices them at inputPrice. */
  cacheReadPrice?: number;
  cacheWritePrice?: number;
}

/** A per-million price worth keeping: a finite positive number, dropped when unset. */
function price(
  field: "inputPrice" | "outputPrice" | "cacheReadPrice" | "cacheWritePrice",
  value: number | undefined,
) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? { [field]: amount } : {};
}

/** A reply limit worth keeping: a whole number of tokens in a range any model could mean. */
function outputLimit(value: number | undefined): { maxOutputTokens?: number } {
  const tokens = Math.floor(Number(value));
  return Number.isFinite(tokens) && tokens >= 256 && tokens <= 1_000_000
    ? { maxOutputTokens: tokens }
    : {};
}

/** A budget cap worth keeping: a positive whole number, dropped when unset or cleared. */
function budgetCap(value: number | undefined): number | undefined {
  const tokens = Math.floor(Number(value));
  return Number.isFinite(tokens) && tokens > 0 ? tokens : undefined;
}

/** A cost cap worth keeping: a positive number (decimals allowed), dropped when unset or cleared. */
function costCap(value: number | undefined): number | undefined {
  const cost = Number(value);
  return Number.isFinite(cost) && cost > 0 ? Math.round(cost * 1e6) / 1e6 : undefined;
}

/**
 * One network destination pattern, as the core's `valid_pattern` decides it:
 * a host (optionally `*.`-prefixed for subdomains) of lowercase alphanumeric
 * labels and hyphens, with an optional `:port`. Kept in step with
 * `crates/core/src/netproxy.rs` — the cores validate again and are the authority.
 */
export function validNetworkPattern(pattern: string): boolean {
  const colon = pattern.lastIndexOf(":");
  let name = pattern;
  if (colon >= 0) {
    const port = pattern.slice(colon + 1);
    if (!/^\d+$/.test(port) || Number(port) > 65535) return false;
    name = pattern.slice(0, colon);
  }
  const bare = name.startsWith("*.") ? name.slice(2) : name;
  return (
    bare !== "" &&
    bare.length <= 253 &&
    bare.split(".").every((label) => label !== "" && /^[a-z0-9-]+$/.test(label))
  );
}

/** Parses the settings page's one-per-line list; the first bad line is the error. */
export function networkAllowFrom(text: string): string[] | string {
  const patterns: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const host = line.trim().toLowerCase();
    if (host === "") continue;
    if (!validNetworkPattern(host)) return host;
    if (!patterns.includes(host)) patterns.push(host);
  }
  return patterns;
}

/** The `budgets` field stored, or absent where no cap is set. */
function budgetsFrom(value: unknown): {
  budgets?: {
    sessionTokens?: number;
    dailyTokens?: number;
    sessionCost?: number;
    dailyCost?: number;
  };
} {
  if (typeof value !== "object" || value === null) return {};
  const given = value as {
    sessionTokens?: number;
    dailyTokens?: number;
    sessionCost?: number;
    dailyCost?: number;
  };
  const session = budgetCap(given.sessionTokens);
  const daily = budgetCap(given.dailyTokens);
  const sessionCost = costCap(given.sessionCost);
  const dailyCost = costCap(given.dailyCost);
  const budgets = {
    ...(session === undefined ? {} : { sessionTokens: session }),
    ...(daily === undefined ? {} : { dailyTokens: daily }),
    ...(sessionCost === undefined ? {} : { sessionCost }),
    ...(dailyCost === undefined ? {} : { dailyCost }),
  };
  return Object.keys(budgets).length === 0 ? {} : { budgets };
}

/** A crash collector URL worth keeping: http(s) and non-empty, else undefined. */
function crashUrl(value: string | undefined): string | undefined {
  const url = (value ?? "").trim();
  return /^https?:\/\/\S+$/.test(url) ? url : undefined;
}

/** The `crash` field as read back from storage: drops a malformed record. */
function crashFrom(value: unknown): { crash?: { enabled?: boolean; url?: string } } {
  if (typeof value !== "object" || value === null) return {};
  const given = value as { enabled?: boolean; url?: string };
  const url = crashUrl(given.url);
  return {
    crash: {
      enabled: given.enabled === true && url !== undefined,
      ...(url === undefined ? {} : { url }),
    },
  };
}

/** The `crash` field from the settings page: enabling needs a collector URL. */
function crashInput(input: { enabled: boolean; url: string }): { enabled?: boolean; url?: string } {
  const url = crashUrl(input.url);
  if (input.enabled && url === undefined) {
    throw new SettingsError(t("main.set.crashUrl"));
  }
  return { enabled: input.enabled === true, ...(url === undefined ? {} : { url }) };
}

/** The accelerator offered when the summoning key is switched on without one picked. */
export const DEFAULT_HOTKEY = "CommandOrControl+Alt+K";

/** An accelerator worth registering: non-empty, and shaped like Electron's "modifier+key". */
function hotkeyAccelerator(value: string | undefined): string | undefined {
  const accelerator = (value ?? "").trim();
  if (accelerator === "") return undefined;
  // Electron rejects the chord at register time; here a chord at least names a key part.
  return /\+[^+\s]+$/u.test(accelerator) ? accelerator : undefined;
}

/** The `hotkey` field as read back from storage: drops a malformed record. */
function hotkeyFrom(value: unknown): { hotkey?: { enabled?: boolean; accelerator?: string } } {
  if (typeof value !== "object" || value === null) return {};
  const given = value as { enabled?: boolean; accelerator?: string };
  const accelerator = hotkeyAccelerator(given.accelerator);
  return {
    hotkey: {
      enabled: given.enabled === true && accelerator !== undefined,
      ...(accelerator === undefined ? {} : { accelerator }),
    },
  };
}

/** The `hotkey` field from the settings page: enabling needs a usable chord. */
function hotkeyInput(input: { enabled: boolean; accelerator: string }): {
  enabled?: boolean;
  accelerator?: string;
} {
  const accelerator = hotkeyAccelerator(
    input.accelerator === "" ? DEFAULT_HOTKEY : input.accelerator,
  );
  if (input.enabled && accelerator === undefined) {
    throw new SettingsError(t("main.set.hotkeyAccel"));
  }
  return { enabled: input.enabled === true, ...(accelerator === undefined ? {} : { accelerator }) };
}

/** The `browser` field as read back: persistence is stored only when off (the default is on); the open choice only where opened. */
function browserFrom(value: unknown): {
  browser?: { persist?: boolean; open?: { agent?: boolean; human?: boolean } };
} {
  const given = value as
    | { persist?: unknown; open?: { agent?: unknown; human?: unknown } }
    | undefined;
  const open =
    given?.open?.agent === true || given?.open?.human === true
      ? { agent: given.open?.agent === true, human: given.open?.human === true }
      : undefined;
  const browser: { persist?: boolean; open?: { agent: boolean; human: boolean } } = {};
  if (given?.persist === false) browser.persist = false;
  if (open !== undefined) browser.open = open;
  return Object.keys(browser).length === 0 ? {} : { browser };
}

/** The stored personal allowlist, keeping only entries that are valid patterns. */
function networkAllowList(value: unknown): { networkAllow?: string[] } {
  if (!Array.isArray(value)) return {};
  const hosts = value.filter(
    (entry): entry is string => typeof entry === "string" && validNetworkPattern(entry),
  );
  return hosts.length === 0 ? {} : { networkAllow: hosts };
}

/** What masking applies when neither the person nor a signed policy says otherwise. */
/** The person's own outbound-masking configuration. */
export interface DlpSetting {
  scope: "off" | "secrets" | "full";
  restore: boolean;
  rules?: {
    disabled?: string[];
    custom?: { name: string; pattern: string; group?: number; insensitive?: boolean }[];
    /** Internal hostnames the org-domain rule masks. */
    domains?: string[];
  };
}

export const DEFAULT_DLP: DlpSetting = {
  scope: "full",
  restore: true,
};

const DLP_SCOPES = ["off", "secrets", "full"] as const;

/** A custom masking rule as stored or taken in. */
type CustomRule = { name: string; pattern: string; group?: number; insensitive?: boolean };

/** Custom rules as read back or taken in: drops entries without a usable name and pattern. */
function customRulesFrom(value: unknown): CustomRule[] {
  if (!Array.isArray(value)) return [];
  const out: CustomRule[] = [];
  for (const entry of value.slice(0, 64)) {
    if (typeof entry !== "object" || entry === null) continue;
    const given = entry as Record<string, unknown>;
    if (typeof given.name !== "string" || typeof given.pattern !== "string") continue;
    if (given.name.trim() === "" || given.pattern === "") continue;
    out.push({
      name: given.name.trim().slice(0, 40),
      pattern: given.pattern.slice(0, 500),
      ...(Number.isInteger(given.group) && (given.group as number) >= 0
        ? { group: given.group as number }
        : {}),
      ...(given.insensitive === true ? { insensitive: true } : {}),
    });
  }
  return out;
}

/** One internal-host entry as kept: `name` or `*.name`, an optional port. */
const DOMAIN_SHAPE = /^(\*\.)?[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]{1,5})?$/;

/** Domain entries as read back or taken in: trimmed, lowercased, host-shaped. */
function domainsFrom(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value.slice(0, 128)) {
    if (typeof entry !== "string") continue;
    const host = entry.trim().toLowerCase();
    if (host === "" || host.length > 200 || !DOMAIN_SHAPE.test(host)) continue;
    if (!out.includes(host)) out.push(host);
  }
  return out;
}

function rulesFrom(value: unknown): DlpSetting["rules"] {
  if (typeof value !== "object" || value === null) return undefined;
  const given = value as { disabled?: unknown; custom?: unknown; domains?: unknown };
  const disabled = Array.isArray(given.disabled)
    ? given.disabled.filter((id): id is string => typeof id === "string")
    : [];
  const custom = customRulesFrom(given.custom);
  const domains = domainsFrom(given.domains);
  if (disabled.length === 0 && custom.length === 0 && domains.length === 0) return undefined;
  return {
    ...(disabled.length > 0 ? { disabled } : {}),
    ...(custom.length > 0 ? { custom } : {}),
    ...(domains.length > 0 ? { domains } : {}),
  };
}

/** The `dlp` field as read back from storage: drops a malformed record. */
function dlpFrom(value: unknown): { dlp?: DlpSetting } {
  if (typeof value !== "object" || value === null) return {};
  const given = value as { scope?: unknown; restore?: unknown; rules?: unknown };
  if (!DLP_SCOPES.includes(given.scope as (typeof DLP_SCOPES)[number])) return {};
  const dlp: DlpSetting = {
    scope: given.scope as DlpSetting["scope"],
    restore: given.restore === true,
  };
  const rules = rulesFrom(given.rules);
  if (rules !== undefined) dlp.rules = rules;
  return { dlp };
}

/**
 * The `dlp` field from the settings page: the three scopes are accepted, and
 * every custom pattern must compile — a bad one is refused with its name so
 * the editor can point at the row.
 */
function dlpInput(input: {
  scope: string;
  restore: boolean;
  rules?: { disabled?: string[]; custom?: unknown[]; domains?: unknown };
}): DlpSetting {
  if (!DLP_SCOPES.includes(input.scope as (typeof DLP_SCOPES)[number])) {
    throw new SettingsError(t("main.set.dlpScope"));
  }
  const custom = customRulesFrom(input.rules?.custom);
  for (const rule of custom) {
    try {
      new RegExp(rule.pattern);
    } catch {
      throw new SettingsError(t("main.set.dlpBadPattern", { name: rule.name }));
    }
  }
  const disabled = Array.isArray(input.rules?.disabled)
    ? input.rules.disabled.filter((id): id is string => typeof id === "string")
    : [];
  const domains = domainsFrom(input.rules?.domains);
  return {
    scope: input.scope as DlpSetting["scope"],
    restore: input.restore === true,
    ...(disabled.length === 0 && custom.length === 0 && domains.length === 0
      ? {}
      : {
          rules: {
            ...(disabled.length > 0 ? { disabled } : {}),
            ...(custom.length > 0 ? { custom } : {}),
            ...(domains.length > 0 ? { domains } : {}),
          },
        }),
  };
}

/** Why settings were not saved, in the person's language. */
export class SettingsError extends Error {}

/**
 * The masking mode a run applies once the organization's rule and the person's
 * own are resolved. Scope and restore come from the organization whenever its
 * signed policy carries a `dlp`; the rule sets combine by `rules.combine`:
 * "only" replaces the person's rules outright (their editor goes read-only),
 * "merge" unions both sides' masking — a built-in stays on unless both turned
 * it off — and "off" leaves only the person's rules in force.
 */
export function resolveDlp(org: PolicyDlp | undefined, mine: DlpSetting): RedactMode {
  const chosen = org ?? mine;
  const mode: RedactMode = { scope: chosen.scope, restore: chosen.restore };
  const orgRules = org?.rules;
  if (orgRules === undefined || orgRules.combine === "off") {
    if (mine.rules !== undefined) mode.rules = mine.rules;
    if (mine.rules?.domains !== undefined) mode.domains = mine.rules.domains;
    return mode;
  }
  if (orgRules.combine === "merge") {
    const orgOff = new Set(orgRules.disabled ?? []);
    const mineOff = new Set(mine.rules?.disabled ?? []);
    const disabled = [...orgOff].filter((id) => mineOff.has(id));
    const custom = [...(orgRules.custom ?? []), ...(mine.rules?.custom ?? [])];
    const domains = [...new Set([...(orgRules.domains ?? []), ...(mine.rules?.domains ?? [])])];
    if (disabled.length > 0 || custom.length > 0) {
      mode.rules = {
        ...(disabled.length > 0 ? { disabled } : {}),
        ...(custom.length > 0 ? { custom } : {}),
      };
    }
    if (domains.length > 0) mode.domains = domains;
    return mode;
  }
  // "only" — the organization's rules stand alone; absent combine reads the same.
  const disabled = orgRules.disabled ?? [];
  const custom = orgRules.custom ?? [];
  if (disabled.length > 0 || custom.length > 0) {
    mode.rules = {
      ...(disabled.length > 0 ? { disabled: [...disabled] } : {}),
      ...(custom.length > 0 ? { custom: custom.map((rule) => ({ ...rule })) } : {}),
    };
  }
  if (orgRules.domains !== undefined && orgRules.domains.length > 0) {
    mode.domains = orgRules.domains;
  }
  return mode;
}

/**
 * The person's own configuration: which models there are and which does
 * what. Kept encrypted because it holds API keys, and handed to the
 * interface only with the keys left out.
 */
export class SettingsStore {
  readonly #file: string;
  readonly #sealer: Sealer;
  integrated: ModelProfile[] = [];
  agentModelOnly = false;
  get magpie() {
    return this.#settings.magpie;
  }
  async setMagpie(options: MagpieOptions | undefined) {
    const previous = this.#settings.magpie;
    if (options)
      this.#settings.magpie = {
        ...(options.models && previous?.options.port === options.port ? previous : {}),
        options,
      };
    else delete this.#settings.magpie;
    try {
      await this.#persist();
    } catch (error) {
      if (previous) this.#settings.magpie = previous;
      else delete this.#settings.magpie;
      throw error;
    }
  }
  #settings: Settings = { models: [], roles: {} };
  /** Runs the disk half of `save` one at a time so in-flight saves never share `settings.bin.tmp`. */
  #writing: Promise<void> = Promise.resolve();

  constructor(file: string, sealer: Sealer) {
    this.#file = file;
    this.#sealer = sealer;
  }

  /** Reads what was saved. If nothing was, and `seed` describes a model, starts from that. */
  async load(seed?: Omit<ModelProfile, "id">): Promise<void> {
    try {
      const parsed = JSON.parse(this.#sealer.open(await readFile(this.#file))) as Partial<Settings>;
      this.#settings = {
        models: Array.isArray(parsed.models) ? parsed.models : [],
        roles: parsed.roles ?? {},
        ...(parsed.magpie ? { magpie: parsed.magpie } : {}),
        backups:
          typeof parsed.backups === "object" && parsed.backups !== null
            ? Object.fromEntries(
                Object.entries(parsed.backups)
                  .filter(([, ids]) => Array.isArray(ids))
                  .map(([role, ids]) => [
                    role,
                    (ids as unknown[]).filter((id): id is string => typeof id === "string"),
                  ]),
              )
            : {},
        auto: parsed.auto === true,
        mcp: Array.isArray(parsed.mcp) ? parsed.mcp : [],
        ...(parsed.search === undefined ? {} : { search: parsed.search }),
        ...budgetsFrom(parsed.budgets),
        ...crashFrom(parsed.crash),
        ...hotkeyFrom(parsed.hotkey),
        ...dlpFrom(parsed.dlp),
        ...browserFrom(parsed.browser),
        ...networkAllowList(parsed.networkAllow),
      };
    } catch {
      this.#settings = { models: [], roles: {} };
    }
    if (this.#settings.models.length === 0 && seed !== undefined) {
      const id = environmentProfileId(seed);
      this.#settings = { ...this.#settings, models: [{ id, ...seed }], roles: { main: id } };
    }
  }

  /** The profile given `role` explicitly, with no fallback; how the embedding model is found. */
  assigned(role: ModelRole): ModelProfile | undefined {
    const id = this.#settings.roles[role];
    return id === undefined ? undefined : this.byId(id);
  }

  /** The profile that does `role`: the one assigned, else the main one, else the first. */
  profile(role: ModelRole): ModelProfile | undefined {
    const { models, roles } = this.#settings;
    const find = (id: string | undefined) => models.find((model) => model.id === id);
    if (this.agentModelOnly) return this.integrated[0];
    const chosen = this.integrated.find((m) => m.id === this.magpie?.selection);
    const main = chosen ?? find(roles.main) ?? models[0] ?? this.integrated[0];
    return role === "main" ? main : (find(roles[role]) ?? main);
  }

  /** The backups `role`'s profile gives way to, in the order they are tried. */
  backups(role: ModelRole): ModelProfile[] {
    if (this.agentModelOnly) return [];
    const ids = this.#settings.backups?.[role] ?? [];
    const own = this.profile(role)?.id;
    return ids
      .map((id) => this.byId(id))
      .filter((model): model is ModelProfile => model !== undefined && model.id !== own);
  }

  /** The search service to ask, if one is set up. */
  get search(): SearchConfig | undefined {
    return this.#settings.search;
  }

  /** The token caps in force; both absent means unbounded. */
  get budgets(): Settings["budgets"] {
    return this.#settings.budgets;
  }

  /** The crash-reporting choice; uploads happen only when enabled and the URL parses. */
  get crash(): Settings["crash"] {
    return this.#settings.crash;
  }

  /** The outbound masking mode the person chose, or the default when never set. */
  get dlp(): DlpSetting {
    return this.#settings.dlp ?? DEFAULT_DLP;
  }

  /** Whether crash dumps upload right now: opted in and a real endpoint named. */
  get crashUploads(): boolean {
    return (
      this.#settings.crash?.enabled === true && crashUrl(this.#settings.crash.url) !== undefined
    );
  }

  /** Whether the agent's browser keeps one profile shared by every conversation (default on). */
  get browserPersist(): boolean {
    return this.#settings.browser?.persist !== false;
  }

  /** The person's browser-network choice, for pushing into the cores: both confined unless opened. */
  get browserOpen(): { agent: boolean; human: boolean } {
    return {
      agent: this.#settings.browser?.open?.agent === true,
      human: this.#settings.browser?.open?.human === true,
    };
  }

  /** The summoning key in force, when one is enabled and parseable. */
  get hotkey(): { accelerator: string } | undefined {
    return this.#settings.hotkey?.enabled === true &&
      this.#settings.hotkey.accelerator !== undefined
      ? { accelerator: this.#settings.hotkey.accelerator }
      : undefined;
  }

  #searchFrom(input: { provider: string; apiKey: string; url: string }): SearchConfig | undefined {
    const { provider } = input;
    if (provider !== "tavily" && provider !== "brave" && provider !== "searxng") return undefined;
    const url = input.url.trim().replace(/\/+$/, "");
    const apiKey =
      input.apiKey.trim() ||
      (this.#settings.search?.provider === provider ? this.#settings.search.apiKey : "");
    if (provider === "searxng") {
      if (!/^https?:\/\/[^\s/]+/.test(url)) throw new SettingsError(t("main.set.searxngUrl"));
      return { provider, apiKey: "", url };
    }
    if (apiKey === "") throw new SettingsError(t("main.set.searchKey"));
    return { provider, apiKey, url: "" };
  }

  mcpServers(): McpServer[] {
    return this.#settings.mcp ?? [];
  }

  /** Reads the external tool servers the settings page submitted, keeping stored environments where none is given. */
  #mcpFrom(input: McpInput[]): McpServer[] {
    const servers: McpServer[] = [];
    for (const given of input) {
      const name = given.name.trim().slice(0, 40);
      const [command, ...args] = splitCommandLine(given.commandLine);
      if (name === "" || command === undefined) {
        throw new SettingsError(t("main.set.mcpNeedFields"));
      }
      if (/^https?:/i.test(command)) {
        const url = args.length === 0 ? mcpAddress({ command, args }) : undefined;
        if (url === undefined) throw new SettingsError(t("main.set.mcpBadUrl", { name }));
        if (mcpAddressProblem(url) !== undefined) {
          throw new SettingsError(t("main.set.mcpRemoteHttps", { name }));
        }
      }
      if (servers.some((server) => server.name === name)) {
        throw new SettingsError(t("main.set.mcpDupName", { name }));
      }
      const existing = this.mcpServers().find((server) => server.id === given.id);
      const env: Record<string, string> = {};
      for (const line of given.env.split("\n")) {
        const at = line.indexOf("=");
        if (line.trim() === "") continue;
        if (at <= 0) {
          throw new SettingsError(t("main.set.mcpEnvFormat", { name }));
        }
        env[line.slice(0, at).trim()] = line.slice(at + 1).trim();
      }
      // A scope is the server confining itself tighter than the workspace or
      // the command network rules (ADR 0090); absolute paths and `..` are
      // refused here and again by the core, which resolves it per project.
      const dir = given.dir.trim().replace(/\\/g, "/").replace(/\/+$/, "");
      if (dir.startsWith("/") || /^[A-Za-z]:/.test(dir) || dir.split("/").includes("..")) {
        throw new SettingsError(t("main.set.mcpBadDir", { name }));
      }
      const network = given.network
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
      servers.push({
        id: existing?.id ?? randomUUID(),
        name,
        command,
        args,
        env: given.env.trim() === "" ? (existing?.env ?? {}) : env,
        enabled: given.enabled,
        ...(dir === "" && network.length === 0
          ? {}
          : {
              scope: {
                ...(dir === "" ? {} : { dir }),
                ...(network.length === 0 ? {} : { network }),
              },
            }),
      });
    }
    return servers;
  }

  /** Whether requests are routed by difficulty: switched on, and there is a quick model that is not the main one. */
  get auto(): boolean {
    return this.#settings.auto === true && this.canAuto;
  }

  get canAuto(): boolean {
    if (this.agentModelOnly) return false;
    const quick = this.#settings.models.find((model) => model.id === this.#settings.roles.quick);
    return quick !== undefined && quick.id !== this.profile("main")?.id;
  }

  async setAuto(auto: boolean): Promise<void> {
    await this.save({
      models: this.#settings.models.map((model) => ({ ...model, apiKey: "" })),
      roles: this.#settings.roles,
      auto,
    });
  }

  /** The personal network allowlist as stored, for pushing into the cores. */
  get networkAllow(): string[] {
    return [...(this.#settings.networkAllow ?? [])].filter(validNetworkPattern);
  }

  byId(id: string): ModelProfile | undefined {
    if (this.agentModelOnly) return this.integrated.find((model) => model.id === id);
    return (
      this.#settings.models.find((model) => model.id === id) ??
      this.integrated.find((model) => model.id === id)
    );
  }

  /** What the interface may see: everything but the keys. */
  view(): SettingsView {
    const models: ModelProfileView[] = this.#settings.models.map(({ apiKey, ...rest }) => ({
      ...rest,
      hasKey: apiKey !== "",
    }));
    const spaced = (part: string) => (/\s/.test(part) ? `"${part}"` : part);
    return {
      models,
      mcp: this.mcpServers().map((server) => ({
        id: server.id,
        name: server.name,
        commandLine: [server.command, ...server.args].map(spaced).join(" "),
        envKeys: Object.keys(server.env),
        enabled: server.enabled,
        dir: server.scope?.dir ?? "",
        network: (server.scope?.network ?? []).join("\n"),
        status: { state: "idle" },
      })),
      roles: Object.fromEntries(
        ROLES.map((role) => [
          role,
          this.#settings.roles[role] ??
            (role === "embedding" ? "" : (this.#settings.roles.main ?? models[0]?.id ?? "")),
        ]),
      ) as Record<ModelRole, string>,
      backups: Object.fromEntries(
        ROLES.map((role) => [role, this.#settings.backups?.[role] ?? []]),
      ) as Record<ModelRole, string[]>,
      auto: this.auto,
      search: {
        provider: this.#settings.search?.provider ?? "",
        url: this.#settings.search?.url ?? "",
        hasKey: (this.#settings.search?.apiKey ?? "") !== "",
      },
      budgets: {
        sessionTokens: this.#settings.budgets?.sessionTokens ?? 0,
        dailyTokens: this.#settings.budgets?.dailyTokens ?? 0,
        sessionCost: this.#settings.budgets?.sessionCost ?? 0,
        dailyCost: this.#settings.budgets?.dailyCost ?? 0,
      },
      crash: {
        enabled: this.#settings.crash?.enabled === true,
        url: this.#settings.crash?.url ?? "",
      },
      hotkey: {
        enabled: this.#settings.hotkey?.enabled === true,
        accelerator: this.#settings.hotkey?.accelerator ?? DEFAULT_HOTKEY,
      },
      browser: {
        persist: this.#settings.browser?.persist !== false,
        openAgent: this.#settings.browser?.open?.agent === true,
        openHuman: this.#settings.browser?.open?.human === true,
      },
      networkAllow: (this.#settings.networkAllow ?? []).join("\n"),
      dlp: {
        ...this.dlp,
        rules: {
          disabled: [...(this.dlp.rules?.disabled ?? [])],
          custom: (this.dlp.rules?.custom ?? []).map((rule) => ({ ...rule })),
          domains: [...(this.dlp.rules?.domains ?? [])],
        },
      },
      // Filled in by the main process, which keeps these apart from the sealed settings.
      server: { url: "", policyKey: "" },
      persistent: this.#sealer.available(),
    };
  }

  /** Replaces the models and role assignments, keeping stored keys where none is given. */
  async save(input: {
    models: ModelProfileInput[];
    roles: Partial<Record<ModelRole, string>>;
    /** Ordered backup picks per role; absent keeps what is stored. */
    backups?: Partial<Record<ModelRole, string[]>>;
    auto?: boolean;
    mcp?: McpInput[];
    search?: { provider: string; apiKey: string; url: string };
    /** Spending caps; absent keeps what is stored, zeros clear. */
    budgets?: {
      sessionTokens?: number;
      dailyTokens?: number;
      sessionCost?: number;
      dailyCost?: number;
    };
    /** Crash reporting; absent keeps what is stored. Enabling without a URL is refused. */
    crash?: { enabled: boolean; url: string };
    /** The summoning key; absent keeps what is stored, an empty accelerator gets the default. */
    hotkey?: { enabled: boolean; accelerator: string };
    /** Outbound masking; absent keeps what is stored. */
    dlp?: {
      scope: string;
      restore: boolean;
      rules?: { disabled?: string[]; custom?: unknown[] };
    };
    /** The agent browser's profile; absent keeps what is stored. */
    browser?: { persist: boolean; open?: { agent?: boolean; human?: boolean } };
    /**
     * The personal network allowlist as the page edits it, one pattern per
     * line; absent keeps what is stored. A bad line refuses the whole save.
     */
    networkAllow?: string;
  }): Promise<void> {
    const models: ModelProfile[] = [];
    for (const given of input.models) {
      const name = given.name.trim();
      const baseUrl = given.baseUrl.trim().replace(/\/+$/, "");
      const model = given.model.trim();
      if (name === "" || model === "") {
        throw new SettingsError(t("main.set.modelNeedFields"));
      }
      if (!/^https?:\/\/[^\s/]+/.test(baseUrl)) {
        throw new SettingsError(t("main.set.modelBadUrl", { name }));
      }
      const existing = this.#settings.models.find((item) => item.id === given.id);
      const apiKey = given.apiKey.trim() !== "" ? given.apiKey.trim() : (existing?.apiKey ?? "");
      if (apiKey === "") {
        throw new SettingsError(t("main.set.modelNeedKey", { name }));
      }
      const contextTokens = Math.floor(given.contextTokens);
      models.push({
        id: existing?.id ?? randomUUID(),
        name: name.slice(0, 60),
        baseUrl,
        model,
        apiKey,
        contextTokens:
          Number.isFinite(contextTokens) && contextTokens >= 8000 ? contextTokens : 128_000,
        ...(given.effort === "low" || given.effort === "medium" || given.effort === "high"
          ? { effort: given.effort }
          : {}),
        ...(given.vision === true ? { vision: true } : {}),
        ...(given.protocol === "anthropic" || given.protocol === "openai-responses"
          ? { protocol: given.protocol }
          : {}),
        ...outputLimit(given.maxOutputTokens),
        ...price("inputPrice", given.inputPrice),
        ...price("outputPrice", given.outputPrice),
        ...price("cacheReadPrice", given.cacheReadPrice),
        ...price("cacheWritePrice", given.cacheWritePrice),
      });
    }
    const roles: Partial<Record<ModelRole, string>> = {};
    for (const role of ROLES) {
      // A role is matched by position in the list for a model that has no id yet.
      const chosen = input.roles[role];
      const at = input.models.findIndex((model, index) => (model.id ?? `new:${index}`) === chosen);
      if (at >= 0 && models[at] !== undefined) roles[role] = models[at].id;
    }
    if (models.length > 0 && roles.main === undefined) roles.main = models[0]?.id ?? "";
    const backups: Partial<Record<ModelRole, string[]>> = {};
    if (input.backups !== undefined) {
      for (const role of ROLES) {
        const picks = input.backups[role];
        if (picks === undefined) continue;
        const resolved = picks
          .map(
            (chosen) =>
              models[
                input.models.findIndex((model, index) => (model.id ?? `new:${index}`) === chosen)
              ],
          )
          .filter((model): model is ModelProfile => model !== undefined)
          .map((model) => model.id)
          .filter((id) => id !== roles[role]);
        if (resolved.length > 0) backups[role] = resolved;
      }
    }
    let networkAllow: string[] | undefined;
    if (input.networkAllow !== undefined) {
      const parsed = networkAllowFrom(input.networkAllow);
      if (typeof parsed === "string") {
        throw new SettingsError(t("main.set.networkBadPattern", { host: parsed }));
      }
      networkAllow = parsed;
    }
    const mcp = input.mcp === undefined ? this.mcpServers() : this.#mcpFrom(input.mcp);
    const search =
      input.search === undefined ? this.#settings.search : this.#searchFrom(input.search);
    this.#settings = {
      ...(this.magpie
        ? {
            magpie:
              roles.main === this.#settings.roles.main && !input.auto
                ? this.magpie
                : { options: this.magpie.options },
          }
        : {}),
      models,
      roles,
      ...(input.backups === undefined
        ? this.#settings.backups === undefined
          ? {}
          : { backups: this.#settings.backups }
        : { backups }),
      auto: input.auto ?? this.#settings.auto === true,
      mcp,
      ...(search === undefined ? {} : { search }),
      ...(input.budgets === undefined
        ? this.#settings.budgets === undefined
          ? {}
          : { budgets: this.#settings.budgets }
        : budgetsFrom(input.budgets)),
      ...(input.crash === undefined
        ? this.#settings.crash === undefined
          ? {}
          : { crash: this.#settings.crash }
        : { crash: crashInput(input.crash) }),
      ...(input.hotkey === undefined
        ? this.#settings.hotkey === undefined
          ? {}
          : { hotkey: this.#settings.hotkey }
        : { hotkey: hotkeyInput(input.hotkey) }),
      ...(input.dlp === undefined
        ? this.#settings.dlp === undefined
          ? {}
          : { dlp: this.#settings.dlp }
        : { dlp: dlpInput(input.dlp) }),
      ...(input.browser === undefined
        ? this.#settings.browser === undefined
          ? {}
          : { browser: this.#settings.browser }
        : {
            browser: {
              persist: input.browser.persist !== false,
              ...(input.browser.open === undefined ? {} : { open: input.browser.open }),
            },
          }),
      ...(input.networkAllow === undefined
        ? this.#settings.networkAllow === undefined
          ? {}
          : { networkAllow: this.#settings.networkAllow }
        : networkAllow === undefined || networkAllow.length === 0
          ? {}
          : { networkAllow }),
    };
    return this.#persist();
  }

  async #persist() {
    if (!this.#sealer.available()) return;
    const written = this.#writing.then(() => this.#flush());
    this.#writing = written.catch(() => undefined);
    return written;
  }

  /** The write half of `save`: mutating `#settings` is synchronous, so flushes run in call order. */
  async #flush(): Promise<void> {
    await sealDurable();
    await mkdir(dirname(this.#file), { recursive: true });
    await writeFile(`${this.#file}.tmp`, this.#sealer.seal(JSON.stringify(this.#settings)));
    await rename(`${this.#file}.tmp`, this.#file);
  }

  /** Makes `id` the model for `role`, as when it is picked from the composer. */
  async assign(role: ModelRole, id: string): Promise<void> {
    if (this.agentModelOnly) return;
    if (this.byId(id) === undefined) return;
    if (role === "main" && this.magpie) {
      if (this.integrated.some((model) => model.id === id)) {
        this.magpie.selection = id;
        this.#settings.auto = false;
        return this.#persist();
      }
      delete this.magpie.selection;
    }
    await this.save({
      models: this.#settings.models.map((model) => ({ ...model, apiKey: "" })),
      roles: { ...this.#settings.roles, [role]: id },
      // Choosing a model by hand means not choosing automatically.
      auto: role === "main" ? false : this.#settings.auto === true,
    });
  }

  /** Outbound masking saves itself (the page's save bar is for the model groups). */
  async saveDlp(input: {
    scope: string;
    restore: boolean;
    rules?: { disabled?: string[]; custom?: unknown[]; domains?: unknown };
  }): Promise<void> {
    await this.save({
      models: this.#settings.models.map((model) => ({ ...model, apiKey: "" })),
      roles: { ...this.#settings.roles },
      dlp: input,
    });
  }

  /** The summoning key saves itself (the page's save bar is for the model groups). */
  async saveHotkey(input: { enabled: boolean; accelerator: string }): Promise<void> {
    await this.save({
      models: this.#settings.models.map((model) => ({ ...model, apiKey: "" })),
      roles: { ...this.#settings.roles },
      hotkey: input,
    });
  }

  /** The agent browser's profile saves itself (the page's save bar is for the model groups). */
  async saveBrowser(input: {
    persist?: boolean;
    open?: { agent?: boolean; human?: boolean };
  }): Promise<void> {
    const before = this.#settings.browser ?? {};
    // Either side absent keeps what is stored; inside `open` each dimension
    // keeps its own stored value when the patch does not name it.
    const merged =
      input.open === undefined
        ? before.open
        : {
            agent: input.open.agent ?? before.open?.agent ?? false,
            human: input.open.human ?? before.open?.human ?? false,
          };
    await this.save({
      models: this.#settings.models.map((model) => ({ ...model, apiKey: "" })),
      roles: { ...this.#settings.roles },
      browser: {
        persist: input.persist ?? before.persist ?? true,
        ...(merged === undefined ? {} : { open: merged }),
      },
    });
  }

  /** Replaces the personal network allowlist from the page's one-per-line text. */
  async saveNetworkAllow(text: string): Promise<void> {
    await this.save({
      models: this.#settings.models.map((model) => ({ ...model, apiKey: "" })),
      roles: { ...this.#settings.roles },
      networkAllow: text,
    });
  }
}
