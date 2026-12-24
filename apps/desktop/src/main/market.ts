import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  canonicalJson,
  defaultFetcher,
  EXTENSION_POINTS,
  ExtensionError,
  ExtensionManager,
  type Fetcher,
  type HeroCardContent,
  type InstalledExtension,
  type MarketHookEntry,
  type McpReferenceEntry,
  OFFICIAL_KEYS,
  OFFICIAL_SOURCE,
  type ProcedureReferenceEntry,
  permissionText,
  type ReadOnlyAgentEntry,
  resolveSources,
  sha256Hex,
  sourcesFromEnvironment,
  type ThemeContent,
} from "@kaelvik/extensions";
import {
  type ExtensionPolicy,
  type MarketSourceSpec,
  parseExtensionPolicy,
} from "@kaelvik/protocol";
import type {
  ActiveExtensions,
  ExtensionLog,
  InstalledView,
  MarketDetails,
  MarketItem,
  MarketResult,
  MarketSignerChange,
  MarketSourceReview,
  MarketState,
  PolicyInfo,
} from "../shared.js";
import { bundledMagpie } from "./bundled-magpie.js";
import { currentLocale, t } from "./i18n.js";
import type { Magpie } from "./magpie.js";

interface RuntimeEntries {
  mcp: McpReferenceEntry;
  hook: MarketHookEntry;
  subagent: ReadOnlyAgentEntry;
  sop: ProcedureReferenceEntry;
}

export interface RuntimeIdentity {
  id: string;
  digest: string;
}

export type RuntimeEntry<K extends keyof RuntimeEntries> = RuntimeIdentity & {
  version: string;
  content: RuntimeEntries[K];
};

function withBundle(offline: (value: boolean) => void): Fetcher {
  return async (url, limit) => {
    const { entry, manifest, content } = bundledMagpie;
    const official = OFFICIAL_SOURCE.url;
    const location = new URL(entry.manifest, official);
    if (url === location.href) return Buffer.from(manifest);
    if (url === new URL("integration.json", location).href) return Buffer.from(content);
    if (url !== official) return defaultFetcher(url, limit);
    let bytes: Uint8Array;
    try {
      bytes = await defaultFetcher(url, limit);
      offline(false);
    } catch {
      offline(true);
      return Buffer.from(
        JSON.stringify({ indexVersion: 1, name: OFFICIAL_SOURCE.name, extensions: [entry] }),
      );
    }
    try {
      const index = JSON.parse(Buffer.from(bytes).toString("utf8"));
      if (
        Array.isArray(index.extensions) &&
        !index.extensions.some((e: { id: string }) => e.id === entry.id)
      ) {
        index.extensions.unshift(entry);
        return Buffer.from(JSON.stringify(index));
      }
    } catch {}
    return bytes;
  };
}

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/** Somewhere the extension actions can go on the audit record: the project's security core, when one runs. */
export interface ExtensionAuditor {
  recordExtension(target: string, decision: string, detail: string): Promise<void>;
}

function errorText(error: unknown): string {
  if (error instanceof ExtensionError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

const fingerprint = (key: string) => sha256Hex(Buffer.from(key, "hex"));
const revisionOf = (sources: MarketSourceSpec[]) => sha256Hex(canonicalJson(sources));

function changedTrust(
  before: MarketSourceSpec[],
  after: MarketSourceSpec[],
  action: MarketSignerChange["action"],
): MarketSignerChange[] {
  return after.flatMap((source) => {
    const previous = before.find((entry) => entry.id === source.id && entry.url === source.url);
    return Object.entries(source.keys ?? {}).flatMap(([keyId, key]) =>
      previous?.keys?.[keyId] === key
        ? []
        : [{ sourceId: source.id, keyId, url: source.url, fingerprint: fingerprint(key), action }],
    );
  });
}

function view(item: InstalledExtension): InstalledView {
  return {
    id: item.id,
    name: item.name,
    type: item.type,
    version: item.version,
    source: item.source,
    enabled: item.enabled,
    status: item.status,
    ...(item.reason === undefined ? {} : { reason: item.reason }),
    installedAt: item.installedAt,
    keyId: item.signer.keyId,
    ...(item.manifest
      ? {
          permissions: item.manifest.permissions.map(permissionText),
          author: item.manifest.author.name,
          description: item.manifest.description,
        }
      : {}),
    ...(item.previousVersion ? { previousVersion: item.previousVersion } : {}),
  };
}

/**
 * The desktop's side of the extension market. Packages live under
 * `<userData>/extensions`; the organization's signed policy decides the
 * sources and kinds when it says anything; every action goes on the audit
 * record through the security core, held back in a file while no project is
 * open and handed over as soon as one is.
 */
export class Market {
  readonly #dir: string;
  readonly #manager: ExtensionManager;
  readonly #ready: Promise<void>;
  readonly #auditor: () => ExtensionAuditor | undefined;
  /** The last extension rules a verified policy carried, kept for the times no project's core is running. */
  #orgRules: ExtensionPolicy | undefined;
  #saving = false;
  #horonGeneration = 0;
  #horonChanges = 0;
  magpie?: Magpie;
  #offline = false;
  #logQueue = Promise.resolve();
  #logs: ExtensionLog[] = [];
  async #loadLogs() {
    try {
      const list = JSON.parse(await readFile(join(this.#dir, "activity.json"), "utf8"));
      if (Array.isArray(list))
        this.#logs = list
          .filter(
            (e) =>
              e &&
              typeof e.action === "string" &&
              (e.message === undefined || typeof e.message === "string") &&
              typeof e.target === "string" &&
              Number.isFinite(e.at),
          )
          .slice(0, 150);
    } catch {}
  }
  async integrationAllowed() {
    await this.#ready;
    const active = await this.#manager.active<{ adapter: string }>("integration");
    return active.some(
      ({ manifest, content }) =>
        manifest.id === "kaelvik.magpie" &&
        content.adapter === "magpie" &&
        manifest.permissions.includes("integration.magpie"),
    );
  }
  #allowsRuntime(kind: keyof RuntimeEntries | "integration", policy: PolicyInfo | undefined) {
    if (!policy || policy.degraded || policy.project?.role === "none") return false;
    if (!policy.signed) return !policy.managed && this.#orgRules === undefined;
    const rules = policy.extensions;
    return (
      rules !== undefined &&
      !rules.disabled &&
      rules.sources !== undefined &&
      rules.types?.includes(kind) === true &&
      canonicalJson(rules) === canonicalJson(this.#orgRules ?? {})
    );
  }

  async activeHoron(policyNow: () => PolicyInfo | undefined) {
    await this.#ready;
    const generation = this.#horonGeneration;
    const allowed = () =>
      this.#horonChanges === 0 &&
      this.#horonGeneration === generation &&
      this.#allowsRuntime("integration", policyNow());
    if (!allowed()) return undefined;
    const active = await this.#manager.active<{ adapter: string }>("integration");
    if (!allowed()) return undefined;
    const entry = active.find(
      ({ manifest, content }) =>
        manifest.id === "kaelvik.horon-context" &&
        content.adapter === "horon-context" &&
        manifest.permissions.includes("integration.horon-context"),
    );
    if (entry)
      return {
        version: entry.manifest.version,
        digest: sha256Hex(canonicalJson([generation, entry.manifest])),
      };
    return undefined;
  }

  async reportHoron(
    version: string,
    event: string,
    decision:
      | "referenced"
      | "diagnosed"
      | "discarded"
      | "syncAuthorized"
      | "syncUpdated"
      | "syncStopped"
      | "syncDenied"
      | "syncRefused",
    auditor: ExtensionAuditor,
  ) {
    await this.#record(
      `kaelvik.horon-context@${version}`,
      decision,
      `horon-context:${event}`,
      decision,
      event,
      auditor,
    );
  }
  async reportSync(
    action: "synced" | "failed" | "disconnected" | "tested" | "testFailed",
    message?: string,
  ) {
    await this.#record(
      "kaelvik.magpie",
      action === "failed" || action === "testFailed"
        ? "rejected"
        : action === "disconnected"
          ? "disabled"
          : "updated",
      message ?? action,
      action,
      message,
    );
  }
  readonly #reviews = new Map<string, { digest: string; expires: number }>();

  constructor(options: {
    dir: string;
    appVersion: string;
    auditor: () => ExtensionAuditor | undefined;
  }) {
    this.#dir = options.dir;
    this.#auditor = options.auditor;
    const environment = sourcesFromEnvironment(process.env.KAELVIK_MARKET_SOURCES);
    this.#manager = new ExtensionManager({
      dir: options.dir,
      appVersion: options.appVersion,
      fetch: withBundle((value) => {
        this.#offline = value;
      }),
      rules: (personal) => resolveSources({ policy: this.#orgRules, personal, environment }),
      audit: (entry) =>
        this.#record(`${entry.id}@${entry.version}`.slice(0, 200), entry.action, entry.detail),
    });
    this.#ready = Promise.all([this.#loadPolicy(), this.#loadLogs()]).then(() => undefined);
  }

  async #record(
    target: string,
    decision: string,
    detail: string,
    action = decision,
    message?: string,
    auditor?: ExtensionAuditor,
  ): Promise<void> {
    this.#logs.unshift({ at: Date.now(), target, action, ...(message ? { message } : {}) });
    this.#logs = this.#logs.slice(0, 150);
    this.#logQueue = this.#logQueue
      .then(async () => {
        await mkdir(this.#dir, { recursive: true });
        await writeFile(join(this.#dir, "activity.json"), JSON.stringify(this.#logs));
      })
      .catch(() => undefined);
    await this.#logQueue;
    const core = auditor ?? this.#auditor();
    if (core !== undefined) {
      try {
        await core.recordExtension(target, decision, detail);
        return;
      } catch {
        // Kept for later below.
      }
    }
    await mkdir(this.#dir, { recursive: true });
    await appendFile(this.#pending(), `${JSON.stringify({ target, decision, detail })}\n`);
  }

  #pending(): string {
    return join(this.#dir, "audit-pending.jsonl");
  }

  /** Reads the rules kept from the last verified policy. */
  async #loadPolicy(): Promise<void> {
    try {
      const parsed = parseExtensionPolicy(
        JSON.parse(await readFile(join(this.#dir, "policy.json"), "utf8")),
      );
      this.#orgRules = typeof parsed === "string" ? undefined : parsed;
    } catch {
      this.#orgRules = undefined;
    }
  }

  /**
   * Takes the rules of the policy now in force. A signed policy's rules (or
   * their absence) replace what was kept; an unsigned one changes nothing
   * while the desktop is managed, and clears them when it is not.
   */
  async applyPolicy(policy: {
    signed: boolean;
    managed: boolean;
    extensions?: unknown;
  }): Promise<void> {
    await this.#ready;
    if (!policy.signed && policy.managed) return;
    const parsed =
      policy.signed && policy.extensions !== undefined
        ? parseExtensionPolicy(policy.extensions)
        : undefined;
    const rules = typeof parsed === "string" ? undefined : parsed;
    if (JSON.stringify(rules) === JSON.stringify(this.#orgRules)) return;
    this.#horonGeneration += 1;
    this.#reviews.clear();
    this.#orgRules = rules;
    await this.magpie?.reconcile();
    await mkdir(this.#dir, { recursive: true });
    if (rules === undefined) await rm(join(this.#dir, "policy.json"), { force: true });
    else await writeFile(join(this.#dir, "policy.json"), JSON.stringify(rules));
  }

  /** Hands what was recorded while no core was running to the one that now is. */
  async flushAudit(core: ExtensionAuditor): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.#pending(), "utf8");
    } catch {
      return;
    }
    await rm(this.#pending(), { force: true });
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const record = JSON.parse(line) as { target: string; decision: string; detail: string };
        await core.recordExtension(record.target, record.decision, record.detail);
      } catch {
        // A line that cannot be read or recorded is dropped rather than blocking the rest.
      }
    }
  }

  async state(): Promise<MarketState> {
    await this.#ready;
    const rules = await this.#manager.rules();
    const personal = rules.disabled || rules.managed ? [] : await this.#manager.personalSources();
    return {
      logs: [...this.#logs],
      disabled: rules.disabled,
      managed: rules.managed,
      ...(rules.types === undefined ? {} : { types: [...rules.types] }),
      sources: rules.sources.map(({ id, name, url, origin, keys }) => ({
        id,
        name,
        url,
        origin,
        signers: Object.entries(keys ?? {}).map(([keyId, key]) => ({
          keyId,
          fingerprint: fingerprint(key),
        })),
      })),
      personal,
      sourceRevision: revisionOf(personal),
      installed: (await this.#manager.installed()).map(view),
      points: EXTENSION_POINTS,
    };
  }

  async catalog(): Promise<{
    items: MarketItem[];
    problems: { source: string; message: string }[];
  }> {
    try {
      await this.#ready;
      const catalog = await this.#manager.catalog();
      if (
        this.#offline &&
        catalog.items.some(
          (item) => item.source.id === OFFICIAL_SOURCE.id && item.id === bundledMagpie.entry.id,
        )
      )
        catalog.problems.push({ source: OFFICIAL_SOURCE.name, message: t("market.local") });
      return catalog;
    } catch (error) {
      return { items: [], problems: [{ source: "", message: errorText(error) }] };
    }
  }

  async details(
    source: unknown,
    id: unknown,
    hash: unknown,
  ): Promise<MarketDetails | { error: string }> {
    if (
      typeof source !== "string" ||
      typeof id !== "string" ||
      typeof hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(hash)
    )
      return { error: t("main.market.badRequest") };
    try {
      await this.#ready;
      const findSource = async () =>
        (await this.#manager.rules()).sources.find((entry) => entry.id === source);
      const before = await findSource();
      const manifest = await this.#manager.details(source, id, hash);
      const after = await findSource();
      const signer = after?.trusted[manifest.signature.keyId];
      if (
        !signer ||
        before?.url !== after?.url ||
        before?.trusted[manifest.signature.keyId] !== signer
      )
        return { error: t("market.source.stale") };
      return {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        type: manifest.type,
        description: manifest.description,
        author: manifest.author.name,
        ...(manifest.license === undefined ? {} : { license: manifest.license }),
        ...(manifest.homepage === undefined ? {} : { homepage: manifest.homepage }),
        engines: manifest.engines.kaelvik,
        permissions: manifest.permissions.map((permission) => ({
          id: permission,
          text: permissionText(permission),
        })),
        files: manifest.files.length,
        size: manifest.files.reduce((sum, file) => sum + file.size, 0),
        keyId: manifest.signature.keyId,
        fingerprint: fingerprint(signer),
      };
    } catch (error) {
      return { error: errorText(error) };
    }
  }

  async #act(work: () => Promise<unknown>): Promise<MarketResult> {
    this.#horonGeneration += 1;
    this.#horonChanges += 1;
    try {
      await this.#ready;
      await work();
      await this.magpie?.reconcile();
      return { state: await this.state() };
    } catch (error) {
      return { error: errorText(error) };
    } finally {
      this.#horonChanges -= 1;
      this.#horonGeneration += 1;
    }
  }

  install(source: unknown, id: unknown, hash: unknown): Promise<MarketResult> {
    if (
      typeof source !== "string" ||
      typeof id !== "string" ||
      typeof hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(hash)
    )
      return Promise.resolve({ error: t("main.market.badRequest") });
    return this.#act(() => this.#manager.install(source, id, hash));
  }

  update(id: unknown, hash: unknown): Promise<MarketResult> {
    if (typeof id !== "string" || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash))
      return Promise.resolve({ error: t("main.market.badRequest") });
    return this.#act(() => this.#manager.update(id, hash));
  }

  rollback(id: unknown): Promise<MarketResult> {
    if (typeof id !== "string") return Promise.resolve({ error: t("main.market.badRequest") });
    return this.#act(() => this.#manager.rollback(id));
  }

  setEnabled(id: unknown, enabled: unknown): Promise<MarketResult> {
    if (typeof id !== "string" || typeof enabled !== "boolean")
      return Promise.resolve({ error: t("main.market.badRequest") });
    return this.#act(async () => {
      await this.#manager.setEnabled(id, enabled);
      if (id === "kaelvik.magpie" && !enabled) await this.magpie?.disabledByUser();
    });
  }

  uninstall(id: unknown): Promise<MarketResult> {
    if (typeof id !== "string") return Promise.resolve({ error: t("main.market.badRequest") });
    return this.#act(async () => {
      await this.#manager.uninstall(id);
      if (id === "kaelvik.magpie") await this.magpie?.run("disconnect");
    });
  }

  async #proposal(sources: unknown, revision: unknown) {
    await this.#ready;
    const rules = await this.#manager.rules();
    if (rules.disabled || rules.managed)
      throw new ExtensionError(t(rules.disabled ? "market.disabled" : "market.sources.managed"));
    const parsed = parseExtensionPolicy({ sources });
    if (typeof parsed === "string") throw new ExtensionError(parsed);
    const after = parsed.sources;
    if (!after) throw new ExtensionError(t("main.market.badRequest"));
    const before = await this.#manager.personalSources();
    if (revision !== revisionOf(before)) throw new ExtensionError(t("market.source.stale"));
    for (const source of after) {
      if (rules.sources.some((entry) => entry.origin !== "personal" && entry.id === source.id))
        throw new ExtensionError(t("main.market.badRequest"));
      for (const [keyId, key] of Object.entries(source.keys ?? {})) {
        if (Object.hasOwn(OFFICIAL_KEYS, keyId) && OFFICIAL_KEYS[keyId] !== key)
          throw new ExtensionError(t("market.source.reserved"));
      }
    }
    const changes = [
      ...changedTrust(after, before, "revoke"),
      ...changedTrust(before, after, "trust"),
    ];
    return { after, changes, digest: `${revision}:${revisionOf(after)}` };
  }

  async reviewSources(
    sources: unknown,
    revision: unknown,
  ): Promise<MarketSourceReview | { error: string }> {
    try {
      const { digest, changes } = await this.#proposal(sources, revision);
      const token = randomUUID();
      if (this.#reviews.size >= 16) this.#reviews.delete(this.#reviews.keys().next().value ?? "");
      this.#reviews.set(token, { digest, expires: Date.now() + 5 * 60_000 });
      return { token, changes };
    } catch (error) {
      return { error: errorText(error) };
    }
  }

  saveSources(sources: unknown, revision?: unknown, token?: unknown): Promise<MarketResult> {
    return this.#act(async () => {
      if (this.#saving) throw new ExtensionError(t("market.source.stale"));
      this.#saving = true;
      try {
        const { after, changes, digest } = await this.#proposal(sources, revision);
        if (changes.length) {
          const ticket = typeof token === "string" ? this.#reviews.get(token) : undefined;
          if (typeof token === "string") this.#reviews.delete(token);
          if (ticket?.digest !== digest || ticket.expires <= Date.now())
            throw new ExtensionError(t("market.source.stale"));
        }
        const problem = await this.#manager.setPersonalSources(after);
        if (problem !== undefined) throw new ExtensionError(problem);
        this.#reviews.clear();
        for (const change of changes) {
          await this.#record(
            `market:${change.sourceId}:${change.keyId}`,
            change.action === "trust" ? "enabled" : "disabled",
            `${change.action === "trust" ? "trusted" : "revoked"} Ed25519 SHA-256: ${change.fingerprint}`,
          );
        }
      } finally {
        this.#saving = false;
      }
    });
  }

  /**
   * Active skill extensions: signed, hash-verified markdown and nothing else.
   * The agent reads them as skills; installing one never runs market code.
   * A package may word its skill per locale in sibling files named after the
   * entry (`SKILL.en.md` beside `SKILL.md`). The pick is the exact locale,
   * then the bare language, then the entry itself — the publisher's own
   * wording, never a guess at which other language the person might read.
   */
  async activeSkills(): Promise<{ id: string; content: string }[]> {
    await this.#ready;
    const active = await this.#manager.active<string>("skill").catch(() => []);
    const locale = currentLocale();
    return Promise.all(
      active.map(async (extension) => {
        const entry = extension.manifest.entry;
        const stem = entry.replace(/\.md$/i, "");
        const paths = new Set(extension.manifest.files.map((file) => file.path));
        const candidates = [`${stem}.${locale}.md`, `${stem}.${locale.split("-")[0]}.md`];
        for (const path of candidates) {
          if (path === entry || !paths.has(path)) continue;
          try {
            const text = (await extension.read(path)).toString("utf8");
            if (text.trim() !== "") return { id: extension.manifest.id, content: text };
          } catch {
            break;
          }
        }
        return { id: extension.manifest.id, content: extension.content };
      }),
    );
  }

  /**
   * Runtime contributions must be authorized for the conversation's project.
   * The market holds the most recently synchronized organization's rules;
   * never let a different project's rules authorize a runtime contribution.
   * Managed hosts must explicitly allow the kind and the source.
   */
  async activeRuntime<K extends keyof RuntimeEntries>(
    kind: K,
    policy: PolicyInfo,
  ): Promise<RuntimeEntry<K>[]> {
    await this.#ready;
    const allowed = () => this.#allowsRuntime(kind, policy);
    if (!allowed()) return [];
    const active = await this.#manager.active<RuntimeEntries[K]>(kind).catch(() => []);
    if (!allowed()) return [];
    return active.map(({ manifest, content }) => ({
      id: manifest.id,
      version: manifest.version,
      digest: sha256Hex(canonicalJson(manifest)),
      content,
    }));
  }

  /** Records only the extension identity and a host-defined event, not a prompt or tool payload. */
  async runtimeEvent(
    target: RuntimeEntry<keyof RuntimeEntries>,
    decision: string,
    detail: string,
    auditor: ExtensionAuditor,
  ) {
    await this.#record(
      `${target.id}@${target.version}`,
      decision,
      detail,
      decision,
      undefined,
      auditor,
    );
  }

  #selectionPath(project: string, session: string, kind: "mcp" | "sop"): string {
    return join(
      this.#dir,
      "runtime-selections",
      `${sha256Hex(canonicalJson([project, session, kind]))}.json`,
    );
  }

  /** Keep a chosen restriction when a conversation is retired or the desktop restarts. */
  async runtimeSelection(
    project: string,
    session: string,
    kind: "mcp" | "sop",
  ): Promise<RuntimeIdentity | null> {
    try {
      const selected = JSON.parse(
        await readFile(this.#selectionPath(project, session, kind), "utf8"),
      );
      if (typeof selected.id === "string" && /^[a-f0-9]{64}$/.test(selected.digest)) {
        return { id: selected.id, digest: selected.digest };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    }
    // A corrupt selection must never mean every tool has become available.
    return { id: "", digest: "" };
  }

  async saveRuntimeSelection(
    project: string,
    session: string,
    kind: "mcp" | "sop",
    selection: RuntimeIdentity | null,
  ): Promise<void> {
    const path = this.#selectionPath(project, session, kind);
    if (selection === null) {
      await rm(path, { force: true });
      return;
    }
    const temporary = `${path}.${randomUUID()}.tmp`;
    await mkdir(join(this.#dir, "runtime-selections"), { recursive: true });
    try {
      await writeFile(temporary, canonicalJson(selection), { flag: "wx" });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /** What the active extensions give the interface; pictures become data URLs. */
  async active(): Promise<ActiveExtensions> {
    await this.#ready;
    const result: ActiveExtensions = { themes: [] };
    const [card] = await this.#manager.active<HeroCardContent>("hero-card");
    if (card !== undefined) {
      const artwork: NonNullable<ActiveExtensions["heroCard"]>["artwork"] = [];
      for (const art of card.content.artwork) {
        const type = IMAGE_TYPES[art.file.split(".").at(-1)?.toLowerCase() ?? ""];
        if (type === undefined) continue;
        try {
          const data = (await card.read(art.file)).toString("base64");
          artwork.push({
            id: art.id,
            label: art.label,
            src: `data:${type};base64,${data}`,
            tint: art.tint === true,
          });
        } catch {
          // A picture that is no longer what was signed is left out.
        }
      }
      result.heroCard = {
        id: card.manifest.id,
        title: card.content.title,
        sub: card.content.sub,
        defaultArt: card.content.defaultArt,
        ...(card.content.defaultColour === undefined
          ? {}
          : { defaultColour: card.content.defaultColour }),
        artwork,
      };
    }
    for (const theme of await this.#manager.active<ThemeContent>("theme")) {
      result.themes.push({
        id: theme.manifest.id,
        name: theme.manifest.name,
        ...(theme.content.accent === undefined ? {} : { accent: theme.content.accent }),
        tokens: theme.content.tokens ?? {},
        dark: theme.content.dark ?? {},
        light: theme.content.light ?? {},
      });
    }
    return result;
  }
}
