import type { ExtensionType } from "@kaelvik/protocol";
import { type JsonSchema, validate } from "./json-schema.js";
import type { LocalText } from "./local.js";
import {
  HERO_CARD_SCHEMA,
  HOOK_SCHEMA,
  INDEX_SCHEMA,
  INTEGRATION_ADAPTERS,
  integrationAdapter,
  MANIFEST_SCHEMA,
  MAX_PACKAGE_BYTES,
  MCP_SCHEMA,
  PERMISSIONS_BY_TYPE,
  type Permission,
  SOP_SCHEMA,
  SUBAGENT_SCHEMA,
  THEME_SCHEMA,
} from "./schema.js";
import { releaseBase, satisfies } from "./semver.js";
import { et } from "./text.js";

export interface ManifestFile {
  path: string;
  sha256: string;
  size: number;
}

export interface ExtensionManifest {
  $schema?: string;
  manifestVersion: 1;
  id: string;
  name: LocalText;
  version: string;
  type: ExtensionType;
  description: LocalText;
  author: { name: string; url?: string; email?: string };
  license?: string;
  homepage?: string;
  tags?: string[];
  engines: { kaelvik: string };
  permissions: Permission[];
  entry: string;
  icon?: string;
  files: ManifestFile[];
  signature: { algorithm: "ed25519"; keyId: string; value: string };
}

export interface IndexEntry {
  id: string;
  name: LocalText;
  type: ExtensionType;
  version: string;
  description?: LocalText;
  author?: string;
  tags?: string[];
  manifest: string;
  sha256: string;
  size?: number;
}

export interface MarketIndex {
  $schema?: string;
  indexVersion: 1;
  name: string;
  updatedAt?: string;
  extensions: IndexEntry[];
}

export interface HeroCardContent {
  title: LocalText;
  sub: LocalText;
  defaultArt: string;
  defaultColour?: string;
  artwork: { id: string; label: LocalText; file: string; tint?: boolean }[];
}

export interface ThemeTokens {
  [token: string]: string;
}

export interface ThemeContent {
  accent?: { colour: string; ink: string };
  /** Applied in either appearance, before the appearance's own. */
  tokens?: ThemeTokens;
  dark?: ThemeTokens;
  light?: ThemeTokens;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; errors: string[] };

export type UnsignedManifest = Omit<ExtensionManifest, "signature">;

// Only package authors use this schema. The installer always requires a signature.
const unsignedSchema: JsonSchema = {
  ...MANIFEST_SCHEMA,
  required: (MANIFEST_SCHEMA.required ?? []).filter((key) => key !== "signature"),
  properties: Object.fromEntries(
    Object.entries(MANIFEST_SCHEMA.properties ?? {}).filter(([key]) => key !== "signature"),
  ),
};

export function validateUnsignedManifest(
  value: unknown,
  appVersion?: string,
): Checked<UnsignedManifest> {
  return checkManifest<UnsignedManifest>(value, unsignedSchema, appVersion);
}

/** Checks a manifest against the published schema and the rules a schema cannot say. */
export function validateManifest(value: unknown, appVersion?: string): Checked<ExtensionManifest> {
  return checkManifest<ExtensionManifest>(value, MANIFEST_SCHEMA, appVersion);
}

function checkManifest<T extends UnsignedManifest>(
  value: unknown,
  schema: JsonSchema,
  appVersion?: string,
): Checked<T> {
  const input = canonicalManifestEngines(value);
  const errors = validate(schema, input);
  if (errors.length > 0) return { ok: false, errors };
  const raw = input as T;
  if (typeof raw.engines.kaelvik !== "string") {
    errors.push('$.engines: missing required property "kaelvik"');
    return { ok: false, errors };
  }
  const manifest = { ...raw, engines: { kaelvik: raw.engines.kaelvik } };
  const allowed = PERMISSIONS_BY_TYPE[manifest.type];
  for (const permission of manifest.permissions) {
    if (!allowed.includes(permission)) {
      errors.push(et("ext.schema.permission", { type: manifest.type, permission }));
    }
  }
  if (manifest.type === "integration") {
    const expected = integrationAdapter(manifest.id);
    if (
      !expected ||
      manifest.permissions.length !== 1 ||
      manifest.permissions[0] !== expected.permission
    )
      errors.push(et("ext.schema.integration"));
  }
  const paths = new Set<string>();
  let total = 0;
  for (const file of manifest.files) {
    if (paths.has(file.path.toLowerCase()))
      errors.push(et("ext.schema.fileDup", { path: file.path }));
    paths.add(file.path.toLowerCase());
    total += file.size;
  }
  if (total > MAX_PACKAGE_BYTES) errors.push(et("ext.schema.packageTooBig"));
  if (!paths.has(manifest.entry.toLowerCase()))
    errors.push(et("ext.schema.entryMissing", { entry: manifest.entry }));
  if (manifest.icon !== undefined && !paths.has(manifest.icon.toLowerCase())) {
    errors.push(et("ext.schema.iconMissing", { icon: manifest.icon }));
  }
  if (manifest.type === "skill" && !manifest.entry.toLowerCase().endsWith(".md")) {
    errors.push(et("ext.schema.entryMarkdown"));
  } else if (manifest.type !== "skill" && !manifest.entry.toLowerCase().endsWith(".json")) {
    errors.push(et("ext.schema.entryJson"));
  }
  if (appVersion !== undefined && !satisfies(releaseBase(appVersion), manifest.engines.kaelvik)) {
    errors.push(et("ext.schema.engine", { need: manifest.engines.kaelvik, current: appVersion }));
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: manifest };
}

/** Accepts pre-rename manifests written for `engines.cirqua`; the checked value is canonical. */
function canonicalManifestEngines(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (
    typeof record.engines !== "object" ||
    record.engines === null ||
    Array.isArray(record.engines)
  ) {
    return value;
  }
  const engines = record.engines as Record<string, unknown>;
  if (typeof engines.kaelvik === "string" || typeof engines.cirqua !== "string") return value;
  return { ...record, engines: { ...engines, kaelvik: engines.cirqua } };
}

export function validateIndex(value: unknown): Checked<MarketIndex> {
  const errors = validate(INDEX_SCHEMA, value);
  if (errors.length > 0) return { ok: false, errors };
  const index = value as MarketIndex;
  const seen = new Set<string>();
  for (const entry of index.extensions) {
    if (seen.has(entry.id)) errors.push(et("ext.schema.extDup", { id: entry.id }));
    seen.add(entry.id);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: index };
}

/**
 * Why a theme value is refused, if it is: values are plain CSS values made
 * of colours, lengths, font names and var()/color-mix() of other tokens. No
 * url(), no image, nothing that ends the declaration.
 */
export function tokenValueProblem(value: string): string | undefined {
  if (!/^[#A-Za-z0-9 .,%()"'_-]+$/.test(value)) return et("ext.schema.badChars");
  if (/url\s*\(|image\s*\(|expression\s*\(|@import|attr\s*\(/i.test(value))
    return et("ext.schema.noExternal");
  const functions = value.match(/[A-Za-z-]+(?=\()/g) ?? [];
  for (const name of functions) {
    if (!["rgb", "rgba", "hsl", "hsla", "var", "color-mix", "calc"].includes(name.toLowerCase())) {
      return et("ext.schema.unsupportedCall", { name });
    }
  }
  for (const reference of value.matchAll(/var\(\s*([^),\s]+)/g)) {
    if (!/^--[a-z0-9-]+$/.test(reference[1] as string)) return et("ext.schema.varOnly");
  }
  return undefined;
}

const ENTRY_SCHEMAS: Partial<Record<ExtensionType, JsonSchema>> = {
  "hero-card": HERO_CARD_SCHEMA,
  theme: THEME_SCHEMA,
  integration: {
    type: "object",
    required: ["adapter"],
    properties: {
      adapter: {
        type: "string",
        enum: Object.values(INTEGRATION_ADAPTERS).map(({ adapter }) => adapter),
      },
    },
    additionalProperties: false,
  },
  mcp: MCP_SCHEMA,
  sop: SOP_SCHEMA,
  hook: HOOK_SCHEMA,
  subagent: SUBAGENT_SCHEMA,
};

/** Checks the content of a package's entry file for its type. `files` are the paths the package has. */
export function validateEntry(
  type: ExtensionType,
  text: string,
  files: ReadonlySet<string>,
  id?: string,
): Checked<unknown> {
  if (type === "skill") {
    return text.trim() === ""
      ? { ok: false, errors: [et("ext.schema.skillEmpty")] }
      : { ok: true, value: text };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, errors: [et("ext.schema.entryNotJson")] };
  }
  const schema = ENTRY_SCHEMAS[type] as JsonSchema;
  const errors = validate(schema, value);
  if (errors.length > 0) return { ok: false, errors };
  if (
    type === "integration" &&
    (id === undefined || integrationAdapter(id)?.adapter !== (value as { adapter: string }).adapter)
  )
    errors.push(et("ext.schema.integration"));
  if (type === "hero-card") {
    const card = value as HeroCardContent;
    const ids = new Set<string>();
    for (const art of card.artwork) {
      if (!files.has(art.file))
        errors.push(et("ext.schema.artMissing", { id: art.id, file: art.file }));
      if (!/\.(png|jpe?g|webp)$/i.test(art.file))
        errors.push(et("ext.schema.artType", { id: art.id }));
      if (ids.has(art.id)) errors.push(et("ext.schema.artDup", { id: art.id }));
      ids.add(art.id);
    }
  }
  if (type === "theme") {
    const theme = value as ThemeContent;
    for (const group of ["tokens", "dark", "light"] as const) {
      for (const [token, given] of Object.entries(theme[group] ?? {})) {
        const problem = tokenValueProblem(given);
        if (problem !== undefined) errors.push(`${group}.${token}: ${problem}`);
      }
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}
