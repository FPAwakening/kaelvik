import { EXTENSION_TYPES, type ExtensionType, TOOL_NAMES } from "@kaelvik/protocol";
import type { JsonSchema } from "./json-schema.js";
import { et } from "./text.js";

/** What an extension may ask for. Each type may declare only its own; none of them runs code. */
export const PERMISSIONS = {
  "integration.magpie": "ext.perm.magpie",
  "integration.horon-context": "ext.perm.horonContext",
  "ui.home-card": "ext.perm.uiHomeCard",
  "ui.theme": "ext.perm.uiTheme",
  "agent.skill": "ext.perm.agentSkill",
  "agent.mcp": "ext.perm.agentMcp",
  "agent.procedure": "ext.perm.agentProcedure",
  "agent.hook": "ext.perm.agentHook",
  "agent.subagent": "ext.perm.agentSubagent",
} as const;
export type Permission = keyof typeof PERMISSIONS;

/** Integrations may select only an adapter already implemented by the host. */
export const INTEGRATION_ADAPTERS = {
  "kaelvik.magpie": { adapter: "magpie", permission: "integration.magpie" },
  "kaelvik.horon-context": { adapter: "horon-context", permission: "integration.horon-context" },
} as const;

export function integrationAdapter(id: string) {
  return Object.hasOwn(INTEGRATION_ADAPTERS, id)
    ? INTEGRATION_ADAPTERS[id as keyof typeof INTEGRATION_ADAPTERS]
    : undefined;
}

/** What a permission asks for, in the person's language. */
export function permissionText(permission: Permission): string {
  return et(PERMISSIONS[permission]);
}

export const PERMISSIONS_BY_TYPE: Record<ExtensionType, readonly Permission[]> = {
  "hero-card": ["ui.home-card"],
  theme: ["ui.theme"],
  skill: ["agent.skill"],
  mcp: ["agent.mcp"],
  integration: ["integration.magpie", "integration.horon-context"],
  sop: ["agent.procedure"],
  hook: ["agent.hook"],
  subagent: ["agent.subagent"],
};

/** The design tokens a theme may set: CSS custom properties the stylesheet already reads. */
export const THEME_TOKENS = [
  "--bg",
  "--surface",
  "--surface-2",
  "--line",
  "--text",
  "--muted",
  "--faint",
  "--accent-fg",
  "--shadow",
  "--ok",
  "--warn",
  "--danger",
  "--del",
  "--add",
  "--radius-s",
  "--radius-m",
  "--radius-l",
  "--font",
  "--mono",
] as const;

/** Largest single file and largest package the desktop accepts. */
export const MAX_FILE_BYTES = 12 * 1024 * 1024;
export const MAX_PACKAGE_BYTES = 48 * 1024 * 1024;

const ID = "^[a-z0-9][a-z0-9-]{0,39}(\\.[a-z0-9][a-z0-9-]{0,39}){1,3}$";
const VERSION =
  "^(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]{0,5})(-[0-9A-Za-z.-]{1,32})?$";
/** A path inside a package: forward slashes, no "..", nothing absolute. */
const PATH =
  "^(?!.*(^|/)\\.\\.?(/|$))[A-Za-z0-9_][A-Za-z0-9_.-]*(/[A-Za-z0-9_][A-Za-z0-9_.-]*){0,4}$";
const SHA256 = "^[0-9a-f]{64}$";
const HTTPS = "^https://[^\\s]{1,300}$";

/** Entry text a package gives per locale: a plain string, or a map keyed like "en"/"zh-CN". */
const LOCAL_TEXT = (maxLength: number): JsonSchema => ({
  type: ["string", "object"],
  maxLength,
  propertyNames: { pattern: "^[a-z]{2,3}(-[A-Z]{2})?$" },
  additionalProperties: { type: "string", minLength: 1, maxLength },
});

export const MANIFEST_SCHEMA: JsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://kaelvik.dev/schemas/extension-manifest.v1.json",
  title: "Kaelvik extension manifest",
  description:
    "Describes one version of one extension. The signature covers every other field, and the files list carries the SHA-256 of each file, so the signature vouches for the whole package.",
  type: "object",
  required: [
    "manifestVersion",
    "id",
    "name",
    "version",
    "type",
    "description",
    "author",
    "engines",
    "permissions",
    "entry",
    "files",
    "signature",
  ],
  additionalProperties: false,
  properties: {
    $schema: { type: "string", maxLength: 200 },
    manifestVersion: { const: 1 },
    id: { type: "string", pattern: ID, description: "publisher.name, lowercase" },
    name: LOCAL_TEXT(40),
    version: { type: "string", pattern: VERSION },
    type: { enum: EXTENSION_TYPES },
    description: LOCAL_TEXT(500),
    author: {
      type: "object",
      required: ["name"],
      additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: 60 },
        url: { type: "string", pattern: HTTPS },
        email: { type: "string", maxLength: 120 },
      },
    },
    license: { type: "string", maxLength: 40 },
    homepage: { type: "string", pattern: HTTPS },
    tags: {
      type: "array",
      maxItems: 8,
      uniqueItems: true,
      items: { type: "string", minLength: 1, maxLength: 16 },
    },
    engines: {
      type: "object",
      additionalProperties: false,
      properties: {
        kaelvik: { type: "string", pattern: "^[0-9xX*^~<>=. |-]{1,60}$" },
        cirqua: { type: "string", pattern: "^[0-9xX*^~<>=. |-]{1,60}$" },
      },
    },
    permissions: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      uniqueItems: true,
      items: { enum: Object.keys(PERMISSIONS) },
    },
    entry: { type: "string", pattern: PATH },
    icon: { type: "string", pattern: PATH },
    files: {
      type: "array",
      minItems: 1,
      maxItems: 200,
      items: {
        type: "object",
        required: ["path", "sha256", "size"],
        additionalProperties: false,
        properties: {
          path: { type: "string", pattern: PATH },
          sha256: { type: "string", pattern: SHA256 },
          size: { type: "integer", minimum: 0, maximum: MAX_FILE_BYTES },
        },
      },
    },
    signature: {
      type: "object",
      required: ["algorithm", "keyId", "value"],
      additionalProperties: false,
      properties: {
        algorithm: { const: "ed25519" },
        keyId: { type: "string", pattern: "^[A-Za-z0-9._-]{1,64}$" },
        value: { type: "string", pattern: "^[0-9a-f]{128}$" },
      },
    },
  },
};

export const INDEX_SCHEMA: JsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://kaelvik.dev/schemas/market-index.v1.json",
  title: "Kaelvik market index",
  type: "object",
  required: ["indexVersion", "name", "extensions"],
  additionalProperties: false,
  properties: {
    $schema: { type: "string", maxLength: 200 },
    indexVersion: { const: 1 },
    name: { type: "string", minLength: 1, maxLength: 60 },
    updatedAt: { type: "string", maxLength: 40 },
    extensions: {
      type: "array",
      maxItems: 500,
      items: {
        type: "object",
        required: ["id", "name", "type", "version", "manifest", "sha256"],
        additionalProperties: false,
        properties: {
          id: { type: "string", pattern: ID },
          name: LOCAL_TEXT(40),
          type: { enum: EXTENSION_TYPES },
          version: { type: "string", pattern: VERSION },
          description: LOCAL_TEXT(500),
          author: { type: "string", maxLength: 60 },
          tags: { type: "array", maxItems: 8, items: { type: "string", maxLength: 16 } },
          /** Relative to the index, or an absolute address. */
          manifest: { type: "string", minLength: 1, maxLength: 300 },
          sha256: { type: "string", pattern: SHA256 },
          size: { type: "integer", minimum: 0 },
        },
      },
    },
  },
};

const ART_ID = "^[a-z0-9][a-z0-9-]{0,31}$";

/** The entry of a hero card: the words on it and the pictures it offers. */
export const HERO_CARD_SCHEMA: JsonSchema = {
  type: "object",
  required: ["title", "sub", "artwork", "defaultArt"],
  additionalProperties: false,
  properties: {
    title: LOCAL_TEXT(24),
    sub: LOCAL_TEXT(60),
    defaultArt: { type: "string", pattern: ART_ID },
    defaultColour: { type: "string", pattern: "^[a-z]{1,20}$" },
    artwork: {
      type: "array",
      maxItems: 24,
      items: {
        type: "object",
        required: ["id", "label", "file"],
        additionalProperties: false,
        properties: {
          id: { type: "string", pattern: ART_ID },
          label: LOCAL_TEXT(12),
          file: { type: "string", pattern: PATH },
          tint: { type: "boolean" },
        },
      },
    },
  },
};

const TOKENS: JsonSchema = {
  type: "object",
  maxProperties: THEME_TOKENS.length,
  propertyNames: { enum: THEME_TOKENS },
  additionalProperties: { type: "string", minLength: 1, maxLength: 200 },
};
const COLOUR = { type: "string", pattern: "^#[0-9a-fA-F]{6}$" } as const;

/** A theme is design tokens only: values for CSS custom properties, per appearance. */
export const THEME_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    accent: {
      type: "object",
      required: ["colour", "ink"],
      additionalProperties: false,
      properties: { colour: COLOUR, ink: COLOUR },
    },
    tokens: TOKENS,
    dark: TOKENS,
    light: TOKENS,
  },
};

/** A reference to a server already configured by the user or the organization. */
export const MCP_SCHEMA: JsonSchema = {
  type: "object",
  required: ["serverId", "tools"],
  additionalProperties: false,
  properties: {
    serverId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?![\\s\\S])" },
    tools: {
      type: "array",
      minItems: 1,
      maxItems: 32,
      uniqueItems: true,
      items: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}(?![\\s\\S])" },
    },
  },
};

/** A bookmark to a procedure the core already recognizes, never a new allowance. */
export const SOP_SCHEMA: JsonSchema = {
  type: "object",
  required: ["procedureId"],
  additionalProperties: false,
  properties: {
    procedureId: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,63}(?![\\s\\S])" },
  },
};

export const HOOK_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["event", "tools", "effect", "reason"],
  properties: {
    event: { const: "before_tool" },
    tools: {
      type: "array",
      minItems: 1,
      maxItems: TOOL_NAMES.length,
      uniqueItems: true,
      items: { enum: TOOL_NAMES },
    },
    effect: { const: "deny" },
    reason: {
      type: "string",
      minLength: 1,
      maxLength: 300,
      pattern: "^(?=[^\\r\\n]*[^\\s])[^\\p{Cc}]+(?![\\s\\S])",
    },
  },
};

export const READ_ONLY_AGENT_TOOLS = [
  "file_read",
  "file_list",
  "file_search",
  "file_find",
  "symbol_search",
  "repo_outline",
  "codebase_search",
  "kb_search",
] as const;

export const SUBAGENT_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "description", "instructions", "tools"],
  properties: {
    name: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,63}(?![\\s\\S])" },
    description: { type: "string", minLength: 1, maxLength: 300, pattern: "[^\\s]" },
    instructions: { type: "string", minLength: 1, maxLength: 20_000, pattern: "[^\\s]" },
    tools: {
      type: "array",
      minItems: 1,
      maxItems: READ_ONLY_AGENT_TOOLS.length,
      uniqueItems: true,
      items: { enum: READ_ONLY_AGENT_TOOLS },
    },
  },
};
