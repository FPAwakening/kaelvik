/**
 * Server plugins: compiled modules an operator mounts beside the built-in
 * controllers, named in `KAELVIK_SERVER_PLUGINS`:
 *
 *   KAELVIK_SERVER_PLUGINS=/opt/kaelvik/plugins/directory-sync.mjs,@acme/kaelvik-siem
 *
 * Each module exports `serverPlugin` (or a default export) shaped
 * { name?, controllers?, providers?, identityProviders?, admission? }: NestJS
 * controller and provider classes merged into the application, sign-in
 * sources, and checks run before an account becomes active. Nothing is loaded
 * when the variable is unset.
 *
 * Plugins do not import this repository's code: what they may reach is
 * injected by name through `PLUGIN_TOKENS` below. The tokens are the contract;
 * everything else is internal and may change without notice.
 *
 * With `KAELVIK_SERVER_PLUGIN_KEY` set (hex Ed25519 public key), every plugin
 * file must carry a detached `<file>.sig` made with the matching private key;
 * a plugin without one, or whose bytes changed after signing, is refused.
 */

import { createPublicKey, randomBytes, verify } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Provider, Type } from "@nestjs/common";
import type { AdmissionCheck } from "./admission.js";
import { withLegacyEnv } from "./legacy-env.js";

/**
 * What a mounted plugin may inject, by name. String tokens keep the two
 * sides independent: a plugin built without this repository's code still
 * resolves the same providers.
 *
 * - `auth` — a `CallerChecks`: `requireUser(request)` / `requireAdmin(request)` /
 *   `requireCapability(request, cap)`, the same checks the guards make,
 *   returning the `Caller` and recording it on the request
 * - `audit` — the `AuditService`: the organization's audit chain
 * - `database` — the `Database`: `query(org, text, params)` for tenant-scoped,
 *   parameterized SQL, plus `defaultOrg` and the organization lifecycle
 * - `directory` — a `DirectoryService`: the narrow member-provisioning
 *   surface external directory connectors use; it cannot mint sessions or
 *   change roles
 * - `roles` — the `RolesService`: custom roles and capability grants (ADR 0081)
 * - `replay` — the `ReplayService`: recorded conversation streams, read side
 * - `projects` — the `ProjectsService`: registered repositories and members' roles in them
 * - `policies` — the `PolicyService`: published policy versions
 */
export const PLUGIN_TOKENS = {
  auth: "kaelvik.plugin.auth",
  audit: "kaelvik.plugin.audit",
  database: "kaelvik.plugin.database",
  directory: "kaelvik.plugin.directory",
  roles: "kaelvik.plugin.roles",
  replay: "kaelvik.plugin.replay",
  projects: "kaelvik.plugin.projects",
  policies: "kaelvik.plugin.policies",
} as const;

/**
 * The sign-in shape a plugin-provided identity source answers to, structurally
 * identical to the control plane's own `IdentityProvider`. It is redeclared
 * here because plugins never import this repository's code: the contract is
 * the shape, not the import.
 */
export interface PluginIdentityProvider {
  readonly name: string;
  start(): Promise<{
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    interval: number;
    expiresIn: number;
  }>;
  poll(
    deviceCode: string,
  ): Promise<
    | { status: "pending" }
    | { status: "slow_down" }
    | { status: "failed"; reason: string }
    | { status: "ok"; identity: { externalId: string; login: string; name: string } }
  >;
}

export interface ServerPlugin {
  /** Shown in the start-up log. */
  name?: string;
  controllers?: Type[];
  providers?: Provider[];
  /**
   * Identity sources the plugin offers for sign-in. One is chosen when
   * `KAELVIK_AUTH_PROVIDER` names it; with a single offered source and no
   * built-in configured it becomes the default. The control plane knows
   * nothing about what kind of source these are - that is the point of the
   * seam.
   */
  identityProviders?: PluginIdentityProvider[];
  /** Checks run inside the transaction that is about to make an account active. */
  admission?: AdmissionCheck[];
}

export interface LoadedPlugins {
  names: string[];
  controllers: Type[];
  providers: Provider[];
  identityProviders: PluginIdentityProvider[];
  admission: AdmissionCheck[];
  /** Plugins named in KAELVIK_SERVER_PLUGINS that were refused by the integrity check. */
  refused: RefusedPlugin[];
}

/** One plugin that was not loaded, and why. */
export interface RefusedPlugin {
  plugin: string;
  reason: "unsigned" | "signature_mismatch" | "unreadable";
}

export const NO_PLUGINS: LoadedPlugins = {
  names: [],
  controllers: [],
  providers: [],
  identityProviders: [],
  admission: [],
  refused: [],
};

/** A bare specifier is a package name; anything that looks like a path becomes a file URL. */
function specifier(name: string): string {
  return name.startsWith(".") || name.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(name)
    ? pathToFileURL(name).href
    : name;
}

/**
 * Whether `signatureHex` is an Ed25519 signature over `bytes` by `publicHex`.
 * Never throws: anything malformed is simply not verified.
 */
export function verifyPluginSignature(
  bytes: Uint8Array,
  signatureHex: string,
  publicHex: string,
): boolean {
  if (!/^[0-9a-f]{128}$/.test(signatureHex) || !/^[0-9a-f]{64}$/.test(publicHex)) return false;
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicHex, "hex").toString("base64url") },
      format: "jwk",
    });
    return verify(null, bytes, key, Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}

/**
 * Reads the plugin file and, when a signing key is configured, checks the
 * detached signature `<path>.sig` (128 hex characters, Ed25519 over the file's
 * bytes) before the plugin is imported. The check and the import read the
 * same bytes, so a file swapped between the two cannot slip in.
 */
async function checkedBytes(
  file: string,
  publicKeyHex: string | undefined,
): Promise<{ bytes: Buffer } | { reason: RefusedPlugin["reason"] }> {
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch {
    return { reason: "unreadable" };
  }
  if (publicKeyHex === undefined) return { bytes };
  let signature: string;
  try {
    signature = (await readFile(`${file}.sig`, "utf8")).trim();
  } catch {
    return { reason: "unsigned" };
  }
  return verifyPluginSignature(bytes, signature, publicKeyHex)
    ? { bytes }
    : { reason: "signature_mismatch" };
}

async function importChecked(file: string, bytes: Buffer): Promise<unknown> {
  const copy = join(
    dirname(file),
    `.${basename(file)}.checked-${randomBytes(8).toString("hex")}.mjs`,
  );
  await writeFile(copy, bytes, { mode: 0o400, flag: "wx" });
  try {
    return await import(pathToFileURL(copy).href);
  } finally {
    await rm(copy, { force: true });
  }
}

async function resolvePlugin(spec: string): Promise<string> {
  if (spec.startsWith("file:")) return spec;
  return import.meta.resolve(spec);
}

function collect(
  loaded: LoadedPlugins,
  name: string,
  entry: { serverPlugin?: ServerPlugin; default?: ServerPlugin },
): void {
  const plugin = entry.serverPlugin ?? entry.default;
  if (
    plugin === undefined ||
    plugin === null ||
    (plugin.controllers === undefined &&
      plugin.providers === undefined &&
      plugin.identityProviders === undefined &&
      plugin.admission === undefined)
  ) {
    throw new Error(
      `插件 ${name} 需要导出 serverPlugin（或默认导出）{ controllers?, providers?, identityProviders?, admission? }`,
    );
  }
  loaded.controllers.push(...(plugin.controllers ?? []));
  loaded.providers.push(...(plugin.providers ?? []));
  for (const source of plugin.identityProviders ?? []) {
    if (
      typeof source?.name !== "string" ||
      typeof source.start !== "function" ||
      typeof source.poll !== "function"
    ) {
      throw new Error(`插件 ${name} 的身份源缺少 name/start/poll`);
    }
    if (loaded.identityProviders.some((known) => known.name === source.name)) {
      throw new Error(`身份源 ${source.name} 被注册了两次`);
    }
    loaded.identityProviders.push(source);
  }
  for (const check of plugin.admission ?? []) {
    if (typeof check !== "function") throw new Error(`插件 ${name} 的 admission 必须是函数`);
    loaded.admission.push(check);
  }
  loaded.names.push(plugin.name ?? name);
}

/** The configured plugin signing key, when there is one. */
export function pluginKey(
  rawEnv: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const key = withLegacyEnv(rawEnv).KAELVIK_SERVER_PLUGIN_KEY?.trim().toLowerCase();
  if (key === undefined || key === "") return undefined;
  if (!/^[0-9a-f]{64}$/.test(key)) {
    throw new Error("KAELVIK_SERVER_PLUGIN_KEY 必须是 64 位十六进制的 Ed25519 公钥");
  }
  return key;
}

/** Imports every plugin named in KAELVIK_SERVER_PLUGINS, gathering what it mounts. */
export async function loadPlugins(
  rawEnv: Readonly<Record<string, string | undefined>>,
): Promise<LoadedPlugins> {
  const env = withLegacyEnv(rawEnv);
  const key = pluginKey(env);
  const loaded: LoadedPlugins = {
    names: [],
    controllers: [],
    providers: [],
    identityProviders: [],
    admission: [],
    refused: [],
  };
  const names = (env.KAELVIK_SERVER_PLUGINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  for (const name of names) {
    let file: string | undefined;
    try {
      file = fileURLToPath(await resolvePlugin(specifier(name)));
    } catch {
      file = undefined;
    }
    const verdict =
      file === undefined ? { reason: "unreadable" as const } : await checkedBytes(file, key);
    if ("reason" in verdict) {
      loaded.refused.push({ plugin: name, reason: verdict.reason });
      continue;
    }
    // Import exactly the bytes that were checked, from a read-only copy beside
    // the plugin (so its bare imports resolve as they would for the plugin
    // itself). A file swapped on disk between the check and the import cannot
    // slip in. Only someone who can write that directory can replace the copy,
    // and they could replace the plugin and its signature together anyway.
    const checked = (await importChecked(file as string, verdict.bytes)) as {
      serverPlugin?: ServerPlugin;
      default?: ServerPlugin;
    };
    collect(loaded, name, checked);
  }
  return loaded;
}
