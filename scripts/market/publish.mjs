// Local signed build only. The legacy node invocation and pnpm market publish
// share this entry; neither commits, uploads nor changes desktop trust.
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import {
  buildMarket,
  INDEX_SCHEMA,
  MANIFEST_SCHEMA,
  OFFICIAL_KEYS,
  publicKeyOf,
  sha256Hex,
} from "../../packages/extensions/dist/index.js";
import { loadAuthorKey } from "./author-keys.mjs";

async function hasReviewPolicy(market) {
  try {
    await lstat(join(market, "community", "policy.json"));
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function metadataDirectory(market, name, create = false) {
  const target = join(market, name);
  if (create)
    await mkdir(target).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  const stat = await lstat(target).catch((error) => {
    if (!create && error.code === "ENOENT") return null;
    throw error;
  });
  if (stat && (!stat.isDirectory() || relative(target, await realpath(target)) !== ""))
    throw new Error("Expected a local market metadata directory.");
  return target;
}

async function metadataFile(dir, name, content) {
  const temp = join(dir, `.${randomUUID()}.tmp`);
  await writeFile(temp, content, { flag: "wx" });
  try {
    await rename(temp, join(dir, name));
  } finally {
    await unlink(temp).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export async function publish(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      name: { type: "string" },
      "key-id": { type: "string" },
      "author-key": { type: "string" },
    },
  });
  if (positionals.length !== 1) {
    throw new Error(
      "usage: node scripts/market/publish.mjs <market checkout> [--name …] [--key-id …]",
    );
  }
  const market = await realpath(positionals[0]);
  // Never let a signing-key file become part of the market checkout.
  const authorId = values["author-key"];
  if (authorId !== undefined && values["key-id"] !== undefined)
    throw new Error("Use --author-key or --key-id, not both.");
  let keyText =
    authorId === undefined ? process.env.KAELVIK_MARKET_KEY : await loadAuthorKey(authorId, market);
  if (keyText === undefined && process.env.KAELVIK_MARKET_KEY_FILE) {
    const path = await realpath(process.env.KAELVIK_MARKET_KEY_FILE);
    const fromRoot = relative(market, path);
    if (!isAbsolute(fromRoot) && !fromRoot.startsWith(`..${sep}`)) {
      throw new Error("Keep KAELVIK_MARKET_KEY_FILE outside the market checkout.");
    }
    keyText = await readFile(path, "utf8");
  }
  const privateKey = keyText?.trim().toLowerCase();
  if (!privateKey || !/^[0-9a-f]{64}$/.test(privateKey)) {
    throw new Error(
      "Set KAELVIK_MARKET_KEY or KAELVIK_MARKET_KEY_FILE to the 64-character Ed25519 private key.",
    );
  }
  const keyId = authorId ?? values["key-id"] ?? "kaelvik-official-2026";
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(keyId) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(keyId))
    throw new Error("Invalid signing key ID.");
  const official = Object.hasOwn(OFFICIAL_KEYS, keyId);
  if (official && publicKeyOf(privateKey) !== OFFICIAL_KEYS[keyId])
    throw new Error(`${keyId} is reserved; choose your own --key-id`);
  const options = {
    name: values.name ?? (keyId === "kaelvik-official-2026" ? "Kaelvik 官方市场" : keyId),
    key: { id: keyId, privateKey },
    updatedAt: new Date().toISOString().slice(0, 10),
  };
  await metadataDirectory(market, "schemas");
  await metadataDirectory(market, "keys");
  let index;
  if (official || (await hasReviewPolicy(market))) {
    const { buildReviewedMarket } = await import("./community.mjs");
    index = await buildReviewedMarket({ market, ...options });
  } else {
    const sources = join(market, "packages");
    const packages = (await readdir(sources, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => join(sources, entry.name))
      .sort();
    if (!packages.length) throw new Error(`No packages under ${sources}`);
    index = await buildMarket({ packages, out: market, ...options });
  }
  const schemas = await metadataDirectory(market, "schemas", true);
  const keys = await metadataDirectory(market, "keys", true);
  for (const [name, schema] of [
    ["extension-manifest.v1.json", MANIFEST_SCHEMA],
    ["market-index.v1.json", INDEX_SCHEMA],
  ]) {
    await metadataFile(schemas, name, `${JSON.stringify(schema, null, 2)}\n`);
  }
  const publicKey = publicKeyOf(privateKey);
  await metadataFile(keys, `${keyId}.pub`, `${publicKey}\n`);
  console.log("Local signed build only. Nothing uploaded, installed or trusted.");
  for (const entry of index.extensions) {
    console.log(`${entry.id}@${entry.version}  ${entry.type}  ${entry.size} bytes`);
  }
  console.log(
    `Key ID: ${keyId}\nEd25519: ${publicKey}\nSHA-256: ${sha256Hex(Buffer.from(publicKey, "hex"))}`,
  );
}

if (import.meta.main) {
  publish(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
