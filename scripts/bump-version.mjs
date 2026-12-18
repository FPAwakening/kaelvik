// Sets the release version in every workspace package.json.
// Usage: node scripts/bump-version.mjs 0.2.0
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? "")) {
  console.error("usage: node scripts/bump-version.mjs <semver>");
  process.exit(1);
}

const files = [
  "package.json",
  "apps/admin/package.json",
  "apps/cli/package.json",
  "apps/desktop/package.json",
  "apps/server/package.json",
  "packages/agent-runtime/package.json",
  "packages/engine/package.json",
  "packages/extensions/package.json",
  "packages/i18n/package.json",
  "packages/protocol/package.json",
];

for (const file of files) {
  const path = join(import.meta.dirname, "..", file);
  const text = readFileSync(path, "utf-8");
  const updated = text.replace(/"version": "[^"]+"/, `"version": "${version}"`);
  if (updated === text) throw new Error(`no version field in ${file}`);
  writeFileSync(path, updated);
}
console.log(`version -> ${version} in ${files.length} packages`);
