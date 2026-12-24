import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionType, type MarketSourceSpec, parseMarketSource } from "@kaelvik/protocol";
import { type LocalText, localText } from "./local.js";
import {
  type ExtensionManifest,
  type IndexEntry,
  type MarketIndex,
  validateEntry,
  validateIndex,
  validateManifest,
} from "./manifest.js";
import { EXTENSION_POINTS } from "./points.js";
import { MANIFEST_SCHEMA, MAX_FILE_BYTES } from "./schema.js";
import { compareVersions } from "./semver.js";
import { sha256Hex, verifyManifest } from "./signing.js";
import { type MarketRules, type MarketSource, OFFICIAL_KEYS, resolveUrl } from "./sources.js";
import { et, extensionsLocale } from "./text.js";

/** Something the person should be told, in their language. */
export class ExtensionError extends Error {}

/** Reads at most `limit` bytes from an address; anything longer is refused. */
export type Fetcher = (url: string, limit: number) => Promise<Uint8Array>;

export type AuditAction =
  | "installed"
  | "updated"
  | "enabled"
  | "disabled"
  | "uninstalled"
  | "rejected";

/** One line for the audit log: which extension, what happened, and why. */
export interface AuditEntry {
  action: AuditAction;
  id: string;
  version: string;
  detail: string;
}

export interface InstalledRecord {
  id: string;
  name: LocalText;
  type: ExtensionType;
  version: string;
  source: string;
  /** Pin the endpoint without duplicating its URL in the installation log. */
  sourceUrlHash?: string;
  enabled: boolean;
  installedAt: number;
  updatedAt?: number;
  /** The key that signed what is on disk; checked again every time it is loaded. */
  signer: { keyId: string; publicKey: string };
  /** The exact package selected. Older installations predate the digest. */
  manifestHash?: string;
  /** One local fallback, never a second active package. */
  previous?: { version: string; keyId: string; manifestHash?: string };
}

export type InstalledStatus = "active" | "disabled" | "blocked" | "reserved" | "broken";

export interface InstalledExtension extends InstalledRecord {
  status: InstalledStatus;
  previousVersion?: string;
  /** Why it is not active, when it is not. */
  reason?: string;
  manifest?: ExtensionManifest;
}

export interface CatalogItem extends IndexEntry {
  source: { id: string; name: string };
  installed?: { version: string; enabled: boolean };
  updatable: boolean;
  /** Why it cannot be installed here, if it cannot. */
  blocked?: string;
}

export interface Catalog {
  items: CatalogItem[];
  /** Sources that could not be read, and why. */
  problems: { source: string; message: string }[];
}

interface State {
  installed: Record<string, InstalledRecord>;
  sources: MarketSourceSpec[];
}

const INDEX_LIMIT = 2 * 1024 * 1024;
const MANIFEST_LIMIT = 256 * 1024;

// Filesystem operations may also use persisted versions, including a retained
// version. Check every component against the same rules as the signed manifest.
const ID = new RegExp(MANIFEST_SCHEMA.properties?.id?.pattern as string);
const VERSION = new RegExp(MANIFEST_SCHEMA.properties?.version?.pattern as string);

function installedRecord(state: State, id: string): InstalledRecord | undefined {
  return Object.hasOwn(state.installed, id) ? state.installed[id] : undefined;
}

/** Versions are directory names too. Never replace a live directory or its
 * rollback copy on case-insensitive filesystems. */
function isUpgrade(version: string, current: InstalledRecord): boolean {
  return (
    compareVersions(version, current.version) > 0 &&
    version.toLowerCase() !== current.version.toLowerCase() &&
    version.toLowerCase() !== current.previous?.version.toLowerCase()
  );
}

/** Reads http(s) with `fetch` and file: from disk, refusing anything past `limit` bytes. */
export const defaultFetcher: Fetcher = async (url, limit) => {
  const parsed = new URL(url);
  if (parsed.protocol === "file:") {
    const bytes = await readFile(fileURLToPath(parsed));
    if (bytes.length > limit) throw new ExtensionError(et("ext.err.fileTooBig"));
    return bytes;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ExtensionError(et("ext.err.unsupportedUrl", { url }));
  }
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new ExtensionError(et("ext.err.http", { status: response.status }));
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > limit) throw new ExtensionError(et("ext.err.fileTooBig"));
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > limit) throw new ExtensionError(et("ext.err.fileTooBig"));
  return bytes;
};

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Installs, enables, disables, updates and removes extensions under `dir`.
 * Everything installed was signed by a trusted key and matches the hashes the
 * signature covers; that is checked at install and again at every load, so a
 * file changed on disk afterwards stops the extension rather than being used.
 */
export class ExtensionManager {
  readonly #dir: string;
  readonly #appVersion: string;
  readonly #rules: (personal: readonly MarketSourceSpec[]) => MarketRules;
  readonly #fetch: Fetcher;
  readonly #audit: (entry: AuditEntry) => void | Promise<void>;
  readonly #now: () => number;
  #state: State | undefined;
  /** Serializes changes so two clicks never interleave. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: {
    dir: string;
    appVersion: string;
    /** What applies now, given the person's own sources: see `resolveSources`. */
    rules: (personal: readonly MarketSourceSpec[]) => MarketRules;
    fetch?: Fetcher;
    audit?: (entry: AuditEntry) => void | Promise<void>;
    now?: () => number;
  }) {
    this.#dir = options.dir;
    this.#appVersion = options.appVersion;
    this.#rules = options.rules;
    this.#fetch = options.fetch ?? defaultFetcher;
    this.#audit = options.audit ?? (() => undefined);
    this.#now = options.now ?? Date.now;
  }

  /** The sources and restrictions in force. */
  async rules(): Promise<MarketRules> {
    return this.#rules((await this.#load()).sources);
  }

  /** Only after `#load`: every caller loads the state first. */
  #current(): MarketRules {
    return this.#rules(this.#state?.sources ?? []);
  }

  async #load(): Promise<State> {
    if (this.#state !== undefined) return this.#state;
    try {
      const raw = JSON.parse(
        await readFile(join(this.#dir, "state.json"), "utf8"),
      ) as Partial<State>;
      const installed = Object.fromEntries(
        Object.entries(raw.installed ?? {}).filter(
          ([id, item]) =>
            ID.test(id) &&
            item?.id === id &&
            typeof item.version === "string" &&
            VERSION.test(item.version) &&
            typeof item.type === "string" &&
            typeof item.source === "string" &&
            typeof item.enabled === "boolean" &&
            Object.hasOwn(EXTENSION_POINTS, item.type) &&
            typeof item.signer?.keyId === "string" &&
            typeof item.signer.publicKey === "string" &&
            (item.previous === undefined ||
              (typeof item.previous?.version === "string" &&
                VERSION.test(item.previous.version) &&
                compareVersions(item.previous.version, item.version) < 0 &&
                typeof item.previous.keyId === "string")),
        ),
      );
      this.#state ??= {
        installed,
        sources: Array.isArray(raw.sources)
          ? raw.sources
              .map((item) => parseMarketSource(item))
              .filter((item): item is MarketSourceSpec => typeof item !== "string")
          : [],
      };
    } catch {
      this.#state ??= { installed: {}, sources: [] };
    }
    return this.#state;
  }

  async #save(state: State): Promise<void> {
    await mkdir(this.#dir, { recursive: true });
    const temporary = join(this.#dir, `state.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(state, null, 2));
      await rename(temporary, join(this.#dir, "state.json"));
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    this.#state = state;
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  /** The person's own sources, as saved. */
  async personalSources(): Promise<MarketSourceSpec[]> {
    return [...(await this.#load()).sources];
  }

  /** Replaces the person's own sources. Resolves to a sentence saying what is wrong, or undefined. */
  setPersonalSources(listed: unknown): Promise<string | undefined> {
    return this.#serial(async () => {
      const state = await this.#load();
      const rules = this.#current();
      if (rules.disabled) return et("ext.err.marketClosed");
      if (rules.managed) return et("market.sources.managed");
      if (!Array.isArray(listed) || listed.length > 10) return et("ext.err.tooManySources");
      const sources: MarketSourceSpec[] = [];
      for (const item of listed) {
        const source = parseMarketSource(item);
        if (typeof source === "string") return source;
        if (
          source.id === "official" ||
          sources.some((known) => known.id === source.id) ||
          rules.sources.some((known) => known.id === source.id && known.origin !== "personal")
        ) {
          return et("ext.err.sourceDup", { id: source.id });
        }
        for (const [keyId, key] of Object.entries(source.keys ?? {})) {
          if (Object.hasOwn(OFFICIAL_KEYS, keyId) && OFFICIAL_KEYS[keyId] !== key)
            return et("ext.err.reservedKey", { keyId });
        }
        sources.push(source);
      }
      await this.#save({ ...state, sources });
      return undefined;
    });
  }

  #source(id: string): MarketSource {
    const source = this.#current().sources.find((known) => known.id === id);
    if (source === undefined) throw new ExtensionError(et("ext.err.noSource", { id }));
    return source;
  }

  /** Why a type cannot be installed or used here, if it cannot. */
  #blocked(type: ExtensionType): string | undefined {
    const rules = this.#current();
    if (rules.disabled) return et("ext.err.marketClosed");
    if (rules.types !== undefined && !rules.types.includes(type))
      return et("ext.err.typeNotAllowed");
    return undefined;
  }

  /** A stored public key pins identity; it never grants trust by itself. */
  #trustProblem(mine: InstalledRecord): string | undefined {
    const blocked = this.#blocked(mine.type);
    if (blocked !== undefined) return blocked;
    const source = this.#current().sources.find((item) => item.id === mine.source);
    if (source === undefined) return et("ext.err.noSource", { id: mine.source });
    if (mine.sourceUrlHash !== undefined && mine.sourceUrlHash !== sha256Hex(source.url))
      return et("ext.err.sourceChanged", { id: mine.source });
    const { keyId, publicKey } = mine.signer;
    if (!Object.hasOwn(source.trusted, keyId) || source.trusted[keyId] !== publicKey)
      return et("ext.err.untrustedKey", { keyId });
    return undefined;
  }

  #requireTrust(mine: InstalledRecord): void {
    const problem = this.#trustProblem(mine);
    if (problem !== undefined) throw new ExtensionError(problem);
  }

  #conflict(mine: InstalledRecord): string {
    return et("ext.err.sourceConflict", { id: mine.id, source: mine.source });
  }

  async #index(source: MarketSource): Promise<MarketIndex> {
    const bytes = await this.#fetch(source.url, INDEX_LIMIT);
    let value: unknown;
    try {
      value = JSON.parse(Buffer.from(bytes).toString("utf8"));
    } catch {
      throw new ExtensionError(et("ext.err.badIndexJson"));
    }
    const checked = validateIndex(value);
    if (!checked.ok)
      throw new ExtensionError(
        et("ext.err.badIndex", { errors: checked.errors.slice(0, 3).join(et("ext.err.joiner")) }),
      );
    return checked.value;
  }

  /** What every source offers, with what is installed and what can be updated. */
  async catalog(): Promise<Catalog> {
    const state = await this.#load();
    const rules = this.#current();
    const items: CatalogItem[] = [];
    const problems: Catalog["problems"] = [];
    if (rules.disabled) return { items, problems };
    await Promise.all(
      rules.sources.map(async (source) => {
        try {
          const index = await this.#index(source);
          for (const entry of index.extensions) {
            const existing = installedRecord(state, entry.id);
            const mine = existing?.source === source.id ? existing : undefined;
            const blocked =
              existing === undefined
                ? this.#blocked(entry.type)
                : mine === undefined
                  ? this.#conflict(existing)
                  : entry.type !== mine.type
                    ? et("ext.err.manifestMismatch")
                    : this.#trustProblem(mine);
            items.push({
              ...entry,
              source: { id: source.id, name: source.name },
              ...(mine === undefined
                ? {}
                : { installed: { version: mine.version, enabled: mine.enabled } }),
              updatable:
                blocked === undefined && mine !== undefined && isUpgrade(entry.version, mine),
              ...(blocked === undefined ? {} : { blocked }),
            });
          }
        } catch (error) {
          problems.push({ source: source.name, message: message(error) });
        }
      }),
    );
    // Sources in their configured order, then by name in the host's language.
    const order = rules.sources.map((source) => source.id);
    const locale = extensionsLocale();
    items.sort(
      (a, b) =>
        order.indexOf(a.source.id) - order.indexOf(b.source.id) ||
        localText(a.name, locale).localeCompare(localText(b.name, locale), locale),
    );
    return { items, problems };
  }

  /** Reads and verifies the manifest an index entry points at. */
  async #manifest(
    source: MarketSource,
    entry: IndexEntry,
    expectedHash?: string,
  ): Promise<{ manifest: ExtensionManifest; url: string; bytes: Uint8Array }> {
    if (expectedHash !== undefined && entry.sha256 !== expectedHash)
      throw new ExtensionError(et("ext.err.listingChanged"));
    const url = resolveUrl(source.url, entry.manifest);
    if (new URL(source.url).protocol !== "file:" && new URL(url).protocol === "file:") {
      throw new ExtensionError(et("ext.err.noLocalFile"));
    }
    const bytes = await this.#fetch(url, MANIFEST_LIMIT);
    if (sha256Hex(bytes) !== entry.sha256) throw new ExtensionError(et("ext.err.manifestHash"));
    let value: unknown;
    try {
      value = JSON.parse(Buffer.from(bytes).toString("utf8"));
    } catch {
      throw new ExtensionError(et("ext.err.badManifestJson"));
    }
    const checked = validateManifest(value, this.#appVersion);
    if (!checked.ok)
      throw new ExtensionError(
        et("ext.err.manifestCheck", {
          errors: checked.errors.slice(0, 3).join(et("ext.err.joiner")),
        }),
      );
    const manifest = checked.value;
    if (
      manifest.id !== entry.id ||
      manifest.version !== entry.version ||
      manifest.type !== entry.type
    ) {
      throw new ExtensionError(et("ext.err.manifestMismatch"));
    }
    // Validate the normalized view but authenticate and save exactly the signed
    // fields. v1 packages signed before the rename still use engines.cirqua.
    const problem = verifyManifest(value as Record<string, unknown>, source.trusted);
    if (problem !== undefined) throw new ExtensionError(problem);
    return { manifest, url, bytes };
  }

  /** The verified manifest of what a source offers, for its details page. */
  async details(sourceId: string, id: string, expectedHash?: string): Promise<ExtensionManifest> {
    await this.#load();
    if (this.#current().disabled) throw new ExtensionError(et("ext.err.marketClosed"));
    const source = this.#source(sourceId);
    const entry = (await this.#index(source)).extensions.find((item) => item.id === id);
    if (entry === undefined) throw new ExtensionError(et("ext.err.notInMarket", { id }));
    return (await this.#manifest(source, entry, expectedHash)).manifest;
  }

  /** Downloads, verifies and installs (or updates to) what `sourceId` lists as `id`. */
  install(sourceId: string, id: string, expectedHash?: string): Promise<InstalledExtension> {
    return this.#install(id, sourceId, expectedHash);
  }

  /** Resolve the original source inside the same serialized operation as the update. */
  update(id: string, expectedHash?: string): Promise<InstalledExtension> {
    return this.#install(id, undefined, expectedHash);
  }

  #install(id: string, sourceId?: string, expectedHash?: string): Promise<InstalledExtension> {
    return this.#serial(async () => {
      const state = await this.#load();
      let entry: IndexEntry | undefined;
      let next: InstalledRecord;
      let audit: AuditEntry;
      try {
        const previous = installedRecord(state, id);
        const selected = sourceId ?? previous?.source;
        if (selected === undefined) throw new ExtensionError(et("ext.err.notInstalled", { id }));
        if (this.#current().disabled) throw new ExtensionError(et("ext.err.marketClosed"));
        if (previous !== undefined) {
          if (previous.source !== selected) throw new ExtensionError(this.#conflict(previous));
          this.#requireTrust(previous);
        }
        const source = this.#source(selected);
        entry = (await this.#index(source)).extensions.find((item) => item.id === id);
        if (entry === undefined) throw new ExtensionError(et("ext.err.notInMarket", { id }));
        const blocked = this.#blocked(entry.type);
        if (blocked !== undefined) throw new ExtensionError(blocked);
        if (previous !== undefined) {
          if (entry.type !== previous.type)
            throw new ExtensionError(et("ext.err.manifestMismatch"));
          if (!isUpgrade(entry.version, previous))
            throw new ExtensionError(et("ext.err.notNewer", { version: previous.version }));
        }
        const {
          manifest,
          url,
          bytes: manifestBytes,
        } = await this.#manifest(source, entry, expectedHash);
        const keyId = manifest.signature.keyId;
        const publicKey = source.trusted[keyId] as string;
        // A source may carry multiple publishers. Replacing an existing
        // publisher requires an explicit removal, not an ordinary update.
        if (previous !== undefined && previous.signer.publicKey !== publicKey)
          throw new ExtensionError(et("ext.err.untrustedKey", { keyId }));
        const staging = join(this.#dir, "staging", randomUUID());
        try {
          for (const file of manifest.files) {
            const bytes = await this.#fetch(
              resolveUrl(url, file.path),
              Math.min(file.size, MAX_FILE_BYTES),
            );
            if (bytes.length !== file.size || sha256Hex(bytes) !== file.sha256) {
              throw new ExtensionError(et("ext.err.fileHash", { path: file.path }));
            }
            await mkdir(join(staging, ...file.path.split("/").slice(0, -1)), { recursive: true });
            await writeFile(join(staging, ...file.path.split("/")), bytes);
          }
          const entryText = await readFile(join(staging, ...manifest.entry.split("/")), "utf8");
          const content = validateEntry(
            manifest.type,
            entryText,
            new Set(manifest.files.map((file) => file.path)),
            manifest.id,
          );
          if (!content.ok)
            throw new ExtensionError(
              et("ext.err.badContent", {
                errors: content.errors.slice(0, 3).join(et("ext.err.joiner")),
              }),
            );
          await writeFile(join(staging, "manifest.json"), manifestBytes);
          const target = join(this.#dir, "packages", manifest.id, manifest.version);
          await rm(target, { recursive: true, force: true });
          await mkdir(join(this.#dir, "packages", manifest.id), { recursive: true });
          await rename(staging, target);
        } finally {
          await rm(staging, { recursive: true, force: true });
        }
        next = {
          id,
          name: manifest.name,
          type: manifest.type,
          version: manifest.version,
          source: source.id,
          sourceUrlHash: sha256Hex(source.url),
          enabled: previous?.enabled ?? true,
          installedAt: previous?.installedAt ?? this.#now(),
          ...(previous === undefined
            ? {}
            : {
                updatedAt: this.#now(),
                previous: {
                  version: previous.version,
                  keyId: previous.signer.keyId,
                  ...(previous.manifestHash === undefined
                    ? {}
                    : { manifestHash: previous.manifestHash }),
                },
              }),
          signer: { keyId, publicKey },
          manifestHash: entry.sha256,
        };
        // Policy can change while downloads are in flight. Keep the previous
        // installation intact until the replacement has been committed.
        try {
          this.#requireTrust(next);
          await this.#save({ ...state, installed: { ...state.installed, [id]: next } });
        } catch (error) {
          await this.#discard(id, next.version);
          throw error;
        }
        if (previous?.previous !== undefined) await this.#discard(id, previous.previous.version);
        audit = {
          action: previous === undefined ? "installed" : "updated",
          id,
          version: manifest.version,
          detail:
            previous === undefined
              ? et("ext.note.install", { source: source.name, keyId })
              : et("ext.note.update", { version: previous.version, source: source.name, keyId }),
        };
      } catch (error) {
        await this.#audit({
          action: "rejected",
          id,
          version: entry?.version ?? "",
          detail: et("ext.note.rejected", { error: message(error) }).slice(0, 300),
        });
        throw error instanceof ExtensionError
          ? error
          : new ExtensionError(et("ext.err.installFailed", { error: message(error) }));
      }
      await this.#audit(audit);
      return this.#describe(next);
    });
  }

  /** Cleanup cannot turn a committed change into a rejected install. */
  async #discard(id: string, version: string): Promise<void> {
    await rm(join(this.#dir, "packages", id, version), { recursive: true, force: true }).catch(
      () => undefined,
    );
  }

  /** Only the retained predecessor may be restored. No catalog or network is involved. */
  rollback(id: string): Promise<InstalledExtension> {
    return this.#serial(async () => {
      const state = await this.#load();
      const current = installedRecord(state, id);
      const previous = current?.previous;
      let restored: InstalledRecord;
      try {
        if (current === undefined || previous === undefined)
          throw new ExtensionError(et("ext.err.noRollback", { id }));
        restored = {
          id,
          name: current.name,
          type: current.type,
          version: previous.version,
          source: current.source,
          ...(current.sourceUrlHash === undefined ? {} : { sourceUrlHash: current.sourceUrlHash }),
          enabled: current.enabled,
          installedAt: current.installedAt,
          updatedAt: this.#now(),
          signer: { keyId: previous.keyId, publicKey: current.signer.publicKey },
          ...(previous.manifestHash === undefined ? {} : { manifestHash: previous.manifestHash }),
        };
        const { manifest } = await this.#verifiedPackage(restored);
        restored.name = manifest.name;
        this.#requireTrust(restored);
        await this.#save({ ...state, installed: { ...state.installed, [id]: restored } });
      } catch (error) {
        await this.#audit({
          action: "rejected",
          id,
          version: previous?.version ?? "",
          detail: et("ext.note.rejected", { error: message(error) }).slice(0, 300),
        });
        throw error;
      }
      await this.#discard(id, current.version);
      await this.#audit({
        action: "updated",
        id,
        version: restored.version,
        detail: et("ext.note.rollback", { version: current.version }),
      });
      return this.#describe(restored);
    });
  }

  setEnabled(id: string, enabled: boolean): Promise<InstalledExtension> {
    return this.#serial(async () => {
      const state = await this.#load();
      const mine = installedRecord(state, id);
      if (mine === undefined) throw new ExtensionError(et("ext.err.notInstalled", { id }));
      if (enabled) await this.#verifiedPackage(mine);
      const next = { ...mine, enabled };
      if (mine.enabled !== enabled) {
        await this.#save({ ...state, installed: { ...state.installed, [id]: next } });
        await this.#audit({
          action: enabled ? "enabled" : "disabled",
          id,
          version: mine.version,
          detail: "",
        });
      }
      return this.#describe(next);
    });
  }

  uninstall(id: string): Promise<void> {
    return this.#serial(async () => {
      const state = await this.#load();
      const mine = installedRecord(state, id);
      if (mine === undefined) return;
      const installed = { ...state.installed };
      delete installed[id];
      await this.#save({ ...state, installed });
      await rm(join(this.#dir, "packages", id), { recursive: true, force: true });
      await this.#audit({ action: "uninstalled", id, version: mine.version, detail: "" });
    });
  }

  /** Reads one file of an installed package, refusing it unless it is still what was signed. */
  async read(id: string, path: string): Promise<Buffer> {
    const mine = installedRecord(await this.#load(), id);
    if (mine === undefined) throw new ExtensionError(et("ext.err.notInstalled", { id }));
    const manifest = await this.#verifiedManifest(mine);
    return this.#readVerified(mine, manifest, path);
  }

  async #readVerified(
    mine: InstalledRecord,
    manifest: ExtensionManifest,
    path: string,
  ): Promise<Buffer> {
    this.#requireTrust(mine);
    const file = manifest.files.find((item) => item.path === path);
    if (file === undefined) throw new ExtensionError(et("ext.err.noFileInPackage", { path }));
    const bytes = await readFile(
      join(this.#dir, "packages", mine.id, mine.version, ...file.path.split("/")),
    );
    if (bytes.length !== file.size || sha256Hex(bytes) !== file.sha256)
      throw new ExtensionError(et("ext.err.changedAfterInstall", { path }));
    this.#requireTrust(mine);
    return bytes;
  }

  async #verifiedManifest(mine: InstalledRecord): Promise<ExtensionManifest> {
    this.#requireTrust(mine);
    const bytes = await readFile(
      join(this.#dir, "packages", mine.id, mine.version, "manifest.json"),
    );
    if (mine.manifestHash !== undefined && mine.manifestHash !== sha256Hex(bytes))
      throw new ExtensionError(et("ext.err.localManifestMismatch"));
    const raw = JSON.parse(bytes.toString("utf8"));
    const checked = validateManifest(raw, this.#appVersion);
    if (!checked.ok)
      throw new ExtensionError(
        et("ext.err.manifestCheck", {
          errors: checked.errors.slice(0, 3).join(et("ext.err.joiner")),
        }),
      );
    const problem = verifyManifest(raw, {
      [mine.signer.keyId]: mine.signer.publicKey,
    });
    if (problem !== undefined) throw new ExtensionError(problem);
    if (
      checked.value.id !== mine.id ||
      checked.value.version !== mine.version ||
      checked.value.type !== mine.type
    ) {
      throw new ExtensionError(et("ext.err.localManifestMismatch"));
    }
    return checked.value;
  }

  /** Status, activation and rollback must all agree on what is usable. */
  async #verifiedPackage(
    mine: InstalledRecord,
  ): Promise<{ manifest: ExtensionManifest; content: unknown }> {
    const manifest = await this.#verifiedManifest(mine);
    for (const file of manifest.files) {
      if (file.path !== manifest.entry) await this.#readVerified(mine, manifest, file.path);
    }
    const entry = await this.#readVerified(mine, manifest, manifest.entry);
    const parsed = validateEntry(
      mine.type,
      entry.toString("utf8"),
      new Set(manifest.files.map((file) => file.path)),
      manifest.id,
    );
    if (!parsed.ok)
      throw new ExtensionError(
        et("ext.err.badContent", { errors: parsed.errors.slice(0, 3).join(et("ext.err.joiner")) }),
      );
    return { manifest, content: parsed.value };
  }

  async #describe(record: InstalledRecord): Promise<InstalledExtension> {
    const mine =
      record.previous === undefined
        ? record
        : { ...record, previousVersion: record.previous.version };
    let manifest: ExtensionManifest;
    try {
      ({ manifest } = await this.#verifiedPackage(mine));
    } catch (error) {
      const blocked = this.#trustProblem(mine);
      if (blocked !== undefined) return { ...mine, status: "blocked", reason: blocked };
      return { ...mine, status: "broken", reason: message(error) };
    }
    if (!mine.enabled) return { ...mine, manifest, status: "disabled" };
    if (!EXTENSION_POINTS[mine.type].available) {
      return { ...mine, manifest, status: "reserved", reason: et("ext.err.reserved") };
    }
    return { ...mine, manifest, status: "active" };
  }

  async installed(): Promise<InstalledExtension[]> {
    const state = await this.#load();
    return Promise.all(Object.values(state.installed).map((mine) => this.#describe(mine)));
  }

  /**
   * The active extensions of one type, each with its parsed entry and a
   * verified reader. Every file is hashed again here; one that changed on
   * disk makes the extension count as broken instead of being used.
   */
  async active<T>(
    type: ExtensionType,
  ): Promise<
    { manifest: ExtensionManifest; content: T; read: (path: string) => Promise<Buffer> }[]
  > {
    const result: {
      manifest: ExtensionManifest;
      content: T;
      read: (path: string) => Promise<Buffer>;
    }[] = [];
    for (const mine of Object.values((await this.#load()).installed)) {
      if (mine.type !== type || !mine.enabled || !EXTENSION_POINTS[type].available) continue;
      try {
        const { manifest, content } = await this.#verifiedPackage(mine);
        if (installedRecord(await this.#load(), mine.id) !== mine) continue;
        this.#requireTrust(mine);
        result.push({
          manifest,
          content: content as T,
          read: async (path) => {
            const current = installedRecord(await this.#load(), mine.id);
            if (current !== mine) throw new ExtensionError(et("ext.err.localManifestMismatch"));
            this.#requireTrust(mine);
            return this.#readVerified(mine, manifest, path);
          },
        });
      } catch {
        // Not what was signed any more: left out until it is installed again.
      }
    }
    return result;
  }
}
