import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { IndexEntry, MarketIndex, UnsignedManifest } from "./manifest.js";
import {
  validateEntry,
  validateIndex,
  validateManifest,
  validateUnsignedManifest,
} from "./manifest.js";
import { MANIFEST_SCHEMA, MAX_FILE_BYTES, MAX_PACKAGE_BYTES } from "./schema.js";
import { publicKeyOf, sha256Hex, signManifest } from "./signing.js";
import { OFFICIAL_KEYS } from "./sources.js";

/** The fields a publisher writes in `extension.json`; files and the signature are worked out. */
export type ExtensionSource = Omit<UnsignedManifest, "files" | "manifestVersion">;

async function packageFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(prefix: string) {
    for (const item of await readdir(join(dir, prefix), { withFileTypes: true })) {
      const path = prefix + item.name;
      if (path.startsWith(".") || path === "extension.json") continue;
      if (item.isDirectory()) {
        if (path.split("/").length >= 5) throw new Error(`${path}: package folders too deep`);
        await walk(`${path}/`);
      } else {
        if (!item.isFile()) throw new Error(`${path}: expected a regular package file`);
        if (path.toLowerCase() === "manifest.json") throw new Error("manifest.json is generated");
        found.push(path);
        if (found.length > (MANIFEST_SCHEMA.properties?.files?.maxItems ?? 200)) {
          throw new Error(`${dir}: too many package files`);
        }
      }
    }
  }
  await walk("");
  return found.sort();
}

async function readSourceFile(dir: string, path: string) {
  const src = join(dir, path);
  const info = await lstat(src);
  if (!info.isFile() || info.size > MAX_FILE_BYTES) {
    throw new Error(`${src}: expected a regular file of at most ${MAX_FILE_BYTES} bytes`);
  }
  return readFile(src);
}

/** Read-only preflight shared by the author CLI and the signed market builder. */
export async function readPackageSource(dir: string): Promise<UnsignedManifest> {
  if (!(await lstat(dir)).isDirectory()) throw new Error(`${dir}: expected a package directory`);
  const json = await readSourceFile(dir, "extension.json");
  let source: unknown;
  try {
    source = JSON.parse(json.toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`${dir}/extension.json: invalid JSON`);
  }
  if (typeof source !== "object" || source === null || Array.isArray(source)) {
    throw new Error(`${dir}/extension.json: expected an object`);
  }
  for (const field of ["manifestVersion", "files", "signature"]) {
    if (Object.hasOwn(source, field))
      throw new Error(`${dir}/extension.json: ${field} is generated`);
  }
  const paths = await packageFiles(dir);
  const files = [];
  let size = 0;
  let entryText: string | undefined;
  for (const path of paths) {
    const bytes = await readSourceFile(dir, path);
    size += bytes.length;
    if (size > MAX_PACKAGE_BYTES)
      throw new Error(`${dir}: package exceeds ${MAX_PACKAGE_BYTES} bytes`);
    if ("entry" in source && source.entry === path) entryText = bytes.toString("utf8");
    files.push({ path, sha256: sha256Hex(bytes), size: bytes.length });
  }
  const checked = validateUnsignedManifest({
    $schema: "https://kaelvik.dev/schemas/extension-manifest.v1.json",
    manifestVersion: 1,
    ...source,
    files,
  });
  if (!checked.ok) throw new Error(`${dir}/extension.json: ${checked.errors.join("; ")}`);
  const manifest = checked.value;
  // Filesystems differ in case sensitivity. An entry must work on all hosts.
  if (entryText === undefined) throw new Error(`${dir}: check case of ${manifest.entry}`);
  if (manifest.icon && !paths.includes(manifest.icon))
    throw new Error(`${dir}: check case of ${manifest.icon}`);
  const content = validateEntry(manifest.type, entryText, new Set(paths));
  if (!content.ok) throw new Error(`${dir}/${manifest.entry}: ${content.errors.join("; ")}`);
  return manifest;
}

/** Sign a complete, checked set of sources locally. No remote writes. */
export async function buildMarket(options: {
  packages: readonly string[];
  out: string;
  name: string;
  key: { id: string; privateKey: string };
  updatedAt?: string;
}): Promise<MarketIndex> {
  const { id, privateKey } = options.key;
  if (!/^[0-9a-f]{64}$/i.test(privateKey))
    throw new Error("Expected a 32-byte Ed25519 private key");
  if (Object.hasOwn(OFFICIAL_KEYS, id) && publicKeyOf(privateKey) !== OFFICIAL_KEYS[id]) {
    throw new Error(`${id} is reserved; choose your own --key-id`);
  }
  const entries: IndexEntry[] = [];
  const plans = [];
  for (const dir of options.packages) {
    const source = await readPackageSource(dir);
    const manifest = signManifest(source, id, privateKey);
    const checked = validateManifest(manifest);
    if (!checked.ok) throw new Error(`${source.id}: ${checked.errors.join("; ")}`);
    const base = `extensions/${manifest.id}/${manifest.version}`;
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    plans.push({ dir, base, text, files: manifest.files });
    entries.push({
      id: manifest.id,
      name: manifest.name,
      type: manifest.type,
      version: manifest.version,
      description: manifest.description,
      author: manifest.author.name,
      ...(manifest.tags === undefined ? {} : { tags: manifest.tags }),
      manifest: `${base}/manifest.json`,
      sha256: sha256Hex(text),
      size: manifest.files.reduce((total, file) => total + file.size, 0),
    });
  }
  const index: MarketIndex = {
    $schema: "https://kaelvik.dev/schemas/market-index.v1.json",
    indexVersion: 1,
    name: options.name,
    ...(options.updatedAt === undefined ? {} : { updatedAt: options.updatedAt }),
    extensions: entries.sort((a, b) => a.id.localeCompare(b.id)),
  };
  const checked = validateIndex(index);
  if (!checked.ok) throw new Error(checked.errors.join("; "));

  // Reject bad sources and duplicate IDs before replacing any existing package.
  for (const { dir, base, text, files } of plans) {
    const target = join(options.out, base);
    for (const file of files) {
      const bytes = await readSourceFile(dir, file.path);
      if (sha256Hex(bytes) !== file.sha256)
        throw new Error(`${dir}/${file.path}: changed during build`);
      await mkdir(join(target, ...file.path.split("/").slice(0, -1)), { recursive: true });
      await writeFile(join(target, file.path), bytes);
    }
    await writeFile(join(target, "manifest.json"), text);
  }
  await mkdir(options.out, { recursive: true });
  await writeFile(join(options.out, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
  return index;
}
