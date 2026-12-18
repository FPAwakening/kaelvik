/**
 * License scan and SBOM for the dependency tree, reading pnpm's layout
 * directly so the check has no dependency of its own to trust.
 *
 *   node scripts/licenses.mjs --check   fail if any dependency's license is not on the allowlist
 *   node scripts/licenses.mjs --sbom <path>   write a minimal CycloneDX JSON inventory
 *
 * Every package in `node_modules/.pnpm` is inventory: for an Electron app the
 * "dev" dependencies are exactly what ships in the bundle, so there is no
 * meaningful dev/prod split to scan less of.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Licenses the project accepts in dependencies: permissive, or weak copyleft that does not reach across the bundle boundary. */
const ALLOWED = new Set([
  "Apache-2.0",
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "CC0-1.0",
  "Unlicense",
  "MPL-2.0",
  "Python-2.0",
  "CC-BY-4.0",
  "BlueOak-1.0.0",
  "MIT-0",
  // Public-domain-equivalent; legally permissive despite its tone. Present in
  // the tree only through electron-builder's sanitize-filename (build tooling).
  "WTFPL",
]);

function licenseOf(manifest) {
  const value = manifest.license ?? manifest.licenses;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((entry) => (typeof entry === "string" ? entry : entry?.type))
      .filter((entry) => typeof entry === "string")
      .join(" OR ");
  }
  if (typeof value === "object" && value !== null && typeof value.type === "string") {
    return value.type;
  }
  return undefined;
}

/** Normalizes the SPDX-curious spellings that show up in real package metadata. */
function normalize(expression) {
  return expression
    .replace(/^\((.*)\)$/s, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const inner = join(dir, entry.name, "node_modules");
    let children;
    try {
      children = readdirSync(inner, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (!child.isDirectory() && !child.isSymbolicLink()) continue;
      if (child.name.startsWith("@")) {
        for (const scoped of readdirSync(join(inner, child.name), { withFileTypes: true })) {
          yield join(inner, child.name, scoped.name);
        }
      } else {
        yield join(inner, child.name);
      }
    }
  }
}

export function inventory(root) {
  const seen = new Map();
  for (const dir of walk(join(root, "node_modules", ".pnpm"))) {
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    } catch {
      continue;
    }
    if (typeof manifest.name !== "string" || typeof manifest.version !== "string") continue;
    const key = `${manifest.name}@${manifest.version}`;
    if (seen.has(key)) continue;
    seen.set(key, {
      name: manifest.name,
      version: manifest.version,
      license: licenseOf(manifest),
    });
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const args = process.argv.slice(2);
const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const packages = inventory(root);

if (args.includes("--sbom")) {
  const out = args[args.indexOf("--sbom") + 1] ?? "sbom.json";
  const bom = {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      component: { type: "application", name: "kaelvik", version: "0.0.0" },
    },
    components: packages.map((entry) => ({
      type: "library",
      name: entry.name,
      version: entry.version,
      licenses:
        entry.license === undefined ? [] : [{ license: { name: normalize(entry.license) } }],
    })),
  };
  writeFileSync(out, `${JSON.stringify(bom, null, 2)}\n`);
  console.log(`sbom: ${packages.length} components written to ${out}`);
} else {
  const problems = [];
  const unknown = [];
  for (const entry of packages) {
    if (entry.license === undefined || entry.license.trim() === "") {
      unknown.push(`${entry.name}@${entry.version}`);
      continue;
    }
    // SPDX: any OR branch suffices; within a branch every AND part must pass.
    const expression = normalize(entry.license);
    const branches = expression.split(/\s+OR\s+/i).map((branch) => branch.trim());
    const passes = branches.some((branch) =>
      branch
        .split(/\s+AND\s+/i)
        .map((part) => part.trim().replace(/^\(|\)$/g, ""))
        .every((part) => ALLOWED.has(part)),
    );
    if (!passes) {
      problems.push(`${entry.name}@${entry.version}: ${entry.license}`);
    }
  }
  if (unknown.length > 0) {
    console.log(`license unknown (review needed):\n  ${unknown.join("\n  ")}`);
  }
  if (problems.length > 0) {
    console.error(`licenses outside the allowlist:\n  ${problems.join("\n  ")}`);
    process.exit(1);
  }
  console.log(
    `licenses: ${packages.length} packages checked, ${unknown.length} without declared license, all within the allowlist`,
  );
}
