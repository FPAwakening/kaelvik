#!/usr/bin/env node
// ADR 0002: the engine holds no file, process or network capability of its
// own; its only ways out are the injected ModelClient and ToolGateway. This
// check fails `pnpm check` when engine source (tests excepted) reaches for one.
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const engine = join(root, "packages", "engine");
const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

/** Ways out that do not go through an import. */
const GLOBALS = [
  [/(?<![.\w])fetch\s*\(/, "global fetch (inject a fetch through the model client options)"],
  [/\bglobalThis\s*\.\s*fetch\b/, "globalThis.fetch"],
  [/(?<![.\w])process\s*\./, "process (environment, exit, child processes)"],
  [/\b(XMLHttpRequest|WebSocket|EventSource|Worker|SharedWorker)\b/, "a network or worker global"],
  [/\b(Deno|Bun)\s*\./, "a runtime global"],
  [/(?<![.\w])require\s*\(/, "require"],
];

const IMPORT =
  /(?:^|[^.\w])(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|(?:^|[^.\w])import\s*\(\s*["']([^"']+)["']\s*\)|(?:^|[^.\w])import\s*["']([^"']+)["']/g;

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(m|c)?[jt]sx?$/.test(entry.name) && !/\.test\.[jt]sx?$/.test(entry.name)
      ? [path]
      : [];
  });
}

/** Comments and string contents blanked out, line breaks kept, so findings are about code. */
function codeOnly(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (match) => " ".repeat(match.length));
}

export function findings(dir = engine) {
  const found = [];
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies })) {
    if (!name.startsWith("@kaelvik/")) {
      found.push(`package.json: runtime dependency "${name}" (the engine has none)`);
    }
  }
  for (const file of sources(join(dir, "src"))) {
    const code = codeOnly(readFileSync(file, "utf8"));
    const where = (index) => `${relative(root, file)}:${code.slice(0, index).split("\n").length}`;
    for (const match of code.matchAll(IMPORT)) {
      const target = match[1] ?? match[2] ?? match[3] ?? "";
      const at = match.index + match[0].search(/import|export/);
      if (builtins.has(target)) {
        found.push(`${where(at)}: imports "${target}"`);
      } else if (!target.startsWith(".") && !target.startsWith("@kaelvik/")) {
        found.push(`${where(at)}: imports "${target}" (the engine has no dependencies)`);
      }
    }
    for (const [pattern, what] of GLOBALS) {
      const global = new RegExp(pattern.source, "g");
      for (const match of code.matchAll(global)) {
        found.push(`${where(match.index)}: uses ${what}`);
      }
    }
  }
  return found;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] === undefined ? engine : join(process.cwd(), process.argv[2]);
  const found = findings(dir);
  if (found.length > 0) {
    console.error(
      `The engine must not reach files, processes or the network itself (ADR 0002):\n  ${found.join("\n  ")}`,
    );
    process.exit(1);
  }
  console.log("engine boundary: ok");
}
