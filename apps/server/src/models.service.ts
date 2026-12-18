import type { OrgModel } from "@kaelvik/protocol";
import { sql } from "drizzle-orm";
import type { Database } from "./database.js";
import { ApiError } from "./errors.js";
import { projectKey } from "./projects.service.js";

/** Only variables with this prefix may hold a model key, so the console cannot point a model at any other secret. */
export const KEY_ENV_PREFIX = "KAELVIK_MODEL_KEY_";

interface Row {
  key: string;
  label: string;
  base_url: string;
  model: string;
  key_env: string;
  context_tokens: number;
  daily_tokens: number;
  roles: string;
  projects: string;
  input_price: string | number;
  output_price: string | number;
  cache_read_price: string | number;
  cache_write_price: string | number;
  is_default: boolean;
  enabled: boolean;
  internal: boolean;
  protocol: string;
}

function fromRow(row: Row): OrgModel {
  const list = (text: string) => text.split(",").filter((item) => item !== "");
  return {
    key: row.key,
    label: row.label,
    baseUrl: row.base_url,
    model: row.model,
    keyEnv: row.key_env,
    contextTokens: Number(row.context_tokens),
    dailyTokens: Number(row.daily_tokens),
    roles: list(row.roles) as OrgModel["roles"],
    projects: list(row.projects),
    inputPrice: Number(row.input_price),
    outputPrice: Number(row.output_price),
    cacheReadPrice: Number(row.cache_read_price),
    cacheWritePrice: Number(row.cache_write_price),
    isDefault: row.is_default,
    enabled: row.enabled,
    internal: row.internal,
    ...(row.protocol === "anthropic" ? { protocol: "anthropic" as const } : {}),
  };
}

const bad = (message: string) => new ApiError(400, "invalid_model", message);

/** Checks a model the console submitted and returns it in canonical form, or throws why it cannot be saved. */
export function validModel(input: unknown): OrgModel {
  if (typeof input !== "object" || input === null) throw bad("model is required");
  const given = input as Record<string, unknown>;
  const text = (name: string, max = 200) => {
    const value = given[name];
    return typeof value === "string" ? value.trim().slice(0, max) : "";
  };
  const number = (name: string, fallback: number) => {
    const value = Number(given[name] ?? fallback);
    return Number.isFinite(value) && value >= 0 ? value : Number.NaN;
  };
  const key = text("key", 40).toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(key)) {
    throw bad("key must be lower-case letters, digits, - or _");
  }
  const label = text("label", 80) || key;
  const model = text("model");
  if (model === "") throw bad("model name is required");
  let url: URL;
  try {
    url = new URL(text("baseUrl", 500));
  } catch {
    throw bad("baseUrl is not a valid address");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw bad("baseUrl must be http(s)");
  if (url.username !== "" || url.password !== "") throw bad("baseUrl must not contain credentials");
  const keyEnv = text("keyEnv", 100);
  if (!new RegExp(`^${KEY_ENV_PREFIX}[A-Z0-9_]{1,60}$`).test(keyEnv)) {
    throw bad(`keyEnv must be an environment variable named ${KEY_ENV_PREFIX}…`);
  }
  const contextTokens = Math.floor(number("contextTokens", 128_000));
  const dailyTokens = Math.floor(number("dailyTokens", 0));
  const inputPrice = number("inputPrice", 0);
  const outputPrice = number("outputPrice", 0);
  const cacheReadPrice = number("cacheReadPrice", 0);
  const cacheWritePrice = number("cacheWritePrice", 0);
  if (
    ![contextTokens, dailyTokens, inputPrice, outputPrice, cacheReadPrice, cacheWritePrice].every(
      Number.isFinite,
    )
  ) {
    throw bad("numbers must be zero or more");
  }
  if (contextTokens < 1000) throw bad("contextTokens is too small");
  const strings = (name: string) =>
    Array.isArray(given[name])
      ? [...new Set((given[name] as unknown[]).filter((item) => typeof item === "string"))]
      : [];
  const roles = strings("roles") as string[];
  if (roles.some((role) => role !== "admin" && role !== "member")) {
    throw bad("roles may only be admin or member");
  }
  // Project entries name repositories, owner/name — the same form the desktop's
  // header carries — or the whitelist can never match a real request.
  const projects: string[] = [];
  for (const item of strings("projects") as string[]) {
    const normal = projectKey(item);
    if (normal === undefined) throw bad("projects name repositories, owner/name");
    projects.push(normal);
  }
  return {
    key,
    label,
    baseUrl: url.toString().replace(/\/+$/, ""),
    model,
    keyEnv,
    contextTokens,
    dailyTokens,
    roles: roles as OrgModel["roles"],
    projects,
    inputPrice,
    outputPrice,
    cacheReadPrice,
    cacheWritePrice,
    ...(given.protocol === "anthropic" ? { protocol: "anthropic" as const } : {}),
    isDefault: given.isDefault === true,
    enabled: given.enabled !== false,
    internal: given.internal === true,
  };
}

/**
 * Whether a person with `role`, working on `project` (if any), may use the
 * model. A restricted project may only be served by models that run inside
 * the organization's own network.
 */
export function mayUse(
  model: OrgModel,
  role: string,
  project: string | undefined,
  restricted = false,
): boolean {
  if (!model.enabled) return false;
  if (restricted && !model.internal) return false;
  if (model.roles.length > 0 && !model.roles.includes(role as "admin" | "member")) return false;
  if (model.projects.length > 0 && (project === undefined || !model.projects.includes(project))) {
    return false;
  }
  return true;
}

/** The models of each organization's gateway, kept in the database without their keys. */
export class ModelsService {
  readonly #db: Database;
  readonly #env: Readonly<Record<string, string | undefined>>;

  constructor(db: Database, env: Readonly<Record<string, string | undefined>> = process.env) {
    this.#db = db;
    this.#env = env;
  }

  /** The key for a model, from the server's environment; undefined when the variable is not set. */
  keyOf(model: OrgModel): string | undefined {
    if (!model.keyEnv.startsWith(KEY_ENV_PREFIX)) return undefined;
    const value = this.#env[model.keyEnv];
    return value === undefined || value === "" ? undefined : value;
  }

  list(org: string): Promise<OrgModel[]> {
    return this.#db.within(org, async (db) => {
      const result = (await db.execute(
        sql`select * from org_models order by is_default desc, key`,
      )) as unknown as { rows: Row[] };
      return result.rows.map(fromRow).map((model) => ({
        ...model,
        keyPresent: this.keyOf(model) !== undefined,
      }));
    });
  }

  /** Adds or replaces one model. Making it the default takes that from any other. */
  save(org: string, model: OrgModel): Promise<void> {
    return this.#db.within(org, async (db) => {
      if (model.isDefault) await db.execute(sql`update org_models set is_default = false`);
      await db.execute(sql`
        insert into org_models (org_id, key, label, base_url, model, key_env, context_tokens,
          daily_tokens, roles, projects, input_price, output_price, cache_read_price,
          cache_write_price, is_default, enabled, internal, protocol, updated_at)
        values (${org}, ${model.key}, ${model.label}, ${model.baseUrl}, ${model.model},
          ${model.keyEnv}, ${model.contextTokens}, ${model.dailyTokens}, ${model.roles.join(",")},
          ${model.projects.join(",")}, ${model.inputPrice}, ${model.outputPrice},
          ${model.cacheReadPrice}, ${model.cacheWritePrice},
          ${model.isDefault}, ${model.enabled}, ${model.internal},
          ${model.protocol ?? "openai"}, now())
        on conflict (org_id, key) do update set label = excluded.label,
          base_url = excluded.base_url, model = excluded.model, key_env = excluded.key_env,
          context_tokens = excluded.context_tokens, daily_tokens = excluded.daily_tokens,
          roles = excluded.roles, projects = excluded.projects,
          input_price = excluded.input_price, output_price = excluded.output_price,
          cache_read_price = excluded.cache_read_price,
          cache_write_price = excluded.cache_write_price,
          is_default = excluded.is_default, enabled = excluded.enabled,
          internal = excluded.internal, protocol = excluded.protocol, updated_at = now()`);
    });
  }

  /** Removes a model; resolves to whether there was one. */
  remove(org: string, key: string): Promise<boolean> {
    return this.#db.within(org, async (db) => {
      const result = (await db.execute(
        sql`delete from org_models where key = ${key} returning key`,
      )) as unknown as { rows: unknown[] };
      return result.rows.length > 0;
    });
  }
}
