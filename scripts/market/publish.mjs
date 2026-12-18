// Local signed build only. The legacy node invocation and pnpm market publish
// share this entry; neither commits, uploads nor changes desktop trust.
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import {
  buildMarket,
  INDEX_SCHEMA,
  MANIFEST_SCHEMA,
  publicKeyOf,
  sha256Hex,
} from "../../packages/extensions/dist/index.js";

export async function publish(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { name: { type: "string" }, "key-id": { type: "string" } },
  });
  if (positionals.length !== 1) {
    throw new Error(
      "usage: node scripts/market/publish.mjs <market checkout> [--name …] [--key-id …]",
    );
  }
  const market = await realpath(positionals[0]);
  const sources = join(market, "packages");
  const packages = (await readdir(sources, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => join(sources, entry.name))
    .sort();
  if (packages.length === 0) throw new Error(`No packages under ${sources}`);

  // Never let a signing-key file become part of the market checkout.
  let keyText = process.env.KAELVIK_MARKET_KEY;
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
  const keyId = values["key-id"] ?? "kaelvik-official-2026";
  const index = await buildMarket({
    packages,
    out: market,
    name: values.name ?? (keyId === "kaelvik-official-2026" ? "Kaelvik 官方市场" : keyId),
    key: { id: keyId, privateKey },
    updatedAt: new Date().toISOString().slice(0, 10),
  });
  await mkdir(join(market, "schemas"), { recursive: true });
  for (const [name, schema] of [
    ["extension-manifest.v1.json", MANIFEST_SCHEMA],
    ["market-index.v1.json", INDEX_SCHEMA],
  ]) {
    await writeFile(join(market, "schemas", name), `${JSON.stringify(schema, null, 2)}\n`);
  }
  const publicKey = publicKeyOf(privateKey);
  await mkdir(join(market, "keys"), { recursive: true });
  await writeFile(join(market, "keys", `${keyId}.pub`), `${publicKey}\n`);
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
