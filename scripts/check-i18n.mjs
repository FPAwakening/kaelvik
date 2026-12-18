#!/usr/bin/env node
// ADR 0070: interface text lives in packages/i18n, in every language at once.
// The interfaces were written in Chinese before that, so this check is a
// ratchet: each file may hold at most as many lines of Chinese as the baseline
// says, and a file the baseline does not know may hold none. Moving text out
// lowers a file's number; `--update` records the lower numbers. It refuses to
// raise one: new text goes in packages/i18n/src/messages.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baselineFile = join(root, "scripts", "i18n-baseline.json");
/** Where people read text: the desktop window, the console, the command line. */
const SURFACES = ["apps/desktop/src/renderer/src", "apps/admin/src", "apps/cli/src"];
const HAN = /[\u3400-\u9fff]/;

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** Comments blanked out, line breaks kept: a comment may be in any language. */
function withoutComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
}

function count(file) {
  return withoutComments(readFileSync(file, "utf8"))
    .split("\n")
    .filter((line) => HAN.test(line)).length;
}

const found = {};
for (const surface of SURFACES) {
  for (const file of sources(join(root, surface))) {
    const lines = count(file);
    if (lines > 0) found[relative(root, file).replaceAll("\\", "/")] = lines;
  }
}

const baseline = JSON.parse(readFileSync(baselineFile, "utf8"));
const grown = Object.entries(found).filter(([file, lines]) => lines > (baseline[file] ?? 0));

if (grown.length > 0) {
  console.error("Interface text written into the code instead of packages/i18n:");
  for (const [file, lines] of grown) {
    console.error(`  ${file}: ${lines} lines of Chinese, ${baseline[file] ?? 0} allowed`);
  }
  console.error(
    "Add a key to packages/i18n/src/messages/zh-CN.ts (and en, ja, ko) and use t(key).",
  );
  process.exit(1);
}

if (process.argv.includes("--update")) {
  const sorted = Object.fromEntries(Object.entries(found).sort(([a], [b]) => (a < b ? -1 : 1)));
  writeFileSync(baselineFile, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`i18n baseline: ${Object.values(sorted).reduce((a, b) => a + b, 0)} lines left.`);
} else {
  const stale = Object.entries(baseline).filter(([file, lines]) => (found[file] ?? 0) < lines);
  if (stale.length > 0) {
    console.error("These files hold less Chinese than the baseline allows; lock that in with");
    console.error("`node scripts/check-i18n.mjs --update`:");
    for (const [file, lines] of stale) console.error(`  ${file}: ${found[file] ?? 0} < ${lines}`);
    process.exit(1);
  }
}
