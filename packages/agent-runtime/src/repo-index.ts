/**
 * The repository symbol index (ADR 0019): a host-side, per-workspace map of
 * type and function definitions, rebuilt incrementally from file mtimes.
 * Regex extraction per language — what it misses is merely absent, never
 * wrong, and declarations are the most line-oriented part of every language
 * here. No model, no native dependency, fully offline.
 */
import { createHash } from "node:crypto";
import {
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";

export interface RepoSymbol {
  name: string;
  kind: "type" | "function";
  line: number;
  /** The trimmed declaration line, shortened; never code body. */
  signature: string;
}

interface FileEntry {
  mtimeMs: number;
  size: number;
  symbols: RepoSymbol[];
}

export interface RepoIndex {
  version: 1;
  files: Record<string, FileEntry>;
}

/** Directories that are dependencies, build output or VCS internals, never source of interest. */
const SKIP_DIRS = new Set([
  ".git",
  ".svn",
  ".hg",
  "node_modules",
  "bin",
  "obj",
  "dist",
  "out",
  "target",
  "vendor",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  "__pycache__",
  ".venv",
  "venv",
  "TestResults",
  ".vs",
  ".idea",
]);

const MAX_FILE_BYTES = 512 * 1024;
const MAX_LINES = 20_000;
const SIGNATURE_LEN = 120;

const INDEXABLE = new Set([
  ".cs",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".py",
  ".java",
  ".go",
  ".rs",
]);

function clip(line: string): string {
  const trimmed = line.trim();
  return trimmed.length <= SIGNATURE_LEN ? trimmed : `${trimmed.slice(0, SIGNATURE_LEN - 1)}…`;
}

/** Per-language declaration rules, tried in order: first match wins. */
const RULES: Readonly<Record<string, readonly [RegExp, RepoSymbol["kind"]][]>> = {
  ".cs": [
    [/^\s*(?:[\w@]+\s+)*?(?:class|interface|struct|enum|record)\s+(\w+)/, "type"],
    [
      /^\s*(?:(?:public|private|protected|internal|static|async|virtual|override|sealed|readonly|extern|final|synchronized|abstract|partial|new|unsafe)\s+)+[\w<>[\],.?]+\s+(\w+)\s*\(/,
      "function",
    ],
  ],
  ".ts": [
    [/^\s*(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(?:class|interface|enum)\s+(\w+)/, "type"],
    [/^\s*(?:export\s+)?(?:async\s+)?function\s*\*?\s*(\w+)/, "function"],
    [/^\s*(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/, "function"],
  ],
  ".py": [
    [/^class\s+(\w+)/, "type"],
    [/^(?:async\s+)?def\s+(\w+)/, "function"],
    [/^\s+(?:async\s+)?def\s+(\w+)/, "function"],
  ],
  ".go": [
    [/^type\s+(\w+)\s+(?:struct|interface)\s/, "type"],
    [/^func\s+(?:\(\s*\w+\s+\*?[\w.]+\s*\)\s+)?(\w+)\s*\(/, "function"],
  ],
  ".rs": [
    [/^\s*(?:pub(?:\(\w+\))?\s+)?(?:struct|enum|trait|union)\s+(\w+)/, "type"],
    [/^\s*(?:pub(?:\(\w+\))?\s+)?(?:async\s+)?fn\s+(\w+)/, "function"],
  ],
};
const RULES_BY_EXTENSION: Readonly<Record<string, readonly [RegExp, RepoSymbol["kind"]][]>> = {
  ...RULES,
  ".java": RULES[".cs"] as readonly [RegExp, RepoSymbol["kind"]][],
  ".tsx": RULES[".ts"] as readonly [RegExp, RepoSymbol["kind"]][],
  ".js": RULES[".ts"] as readonly [RegExp, RepoSymbol["kind"]][],
  ".jsx": RULES[".ts"] as readonly [RegExp, RepoSymbol["kind"]][],
  ".mts": RULES[".ts"] as readonly [RegExp, RepoSymbol["kind"]][],
  ".cts": RULES[".ts"] as readonly [RegExp, RepoSymbol["kind"]][],
};

/** Line-oriented declaration extraction; what it misses is absent, never wrong. */
export function extractSymbols(path: string, text: string): RepoSymbol[] {
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  const rules = RULES_BY_EXTENSION[ext];
  if (rules === undefined) return [];
  const symbols: RepoSymbol[] = [];
  const lines = text.split("\n");
  for (let at = 0; at < lines.length && at < MAX_LINES; at += 1) {
    const line = lines[at] ?? "";
    if (line.length > 600) continue;
    for (const [rule, kind] of rules) {
      const match = line.match(rule);
      if (match === null) continue;
      const name = match[1];
      if (name !== undefined && name !== "" && symbols.length < 500) {
        symbols.push({ name, kind, line: at + 1, signature: clip(line) });
      }
      break;
    }
  }
  return symbols;
}

/** Recursive walk honouring the skip list; paths come back posix-style relative to root. */
export function scanIndexable(root: string, maxFiles = 50_000): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    if (found.length >= maxFiles) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= maxFiles) return;
      const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) walk(rel);
      } else if (
        entry.isFile() &&
        INDEXABLE.has(entry.name.slice(entry.name.lastIndexOf(".")).toLowerCase())
      ) {
        found.push(rel);
      }
    }
  };
  walk("");
  return found.sort();
}

/**
 * The indexable files among `files` (posix paths relative to the root, as the
 * core's `index.files` lists them): the same extensions and skipped
 * directories as `scanIndexable`.
 */
export function indexableOf(files: readonly string[]): string[] {
  return files
    .filter((rel) => {
      const parts = rel.split("/");
      const name = parts.at(-1) ?? "";
      if (parts.slice(0, -1).some((dir) => SKIP_DIRS.has(dir) || dir.startsWith("."))) {
        return false;
      }
      const dot = name.lastIndexOf(".");
      return dot > 0 && INDEXABLE.has(name.slice(dot).toLowerCase());
    })
    .sort();
}

export function indexPathFor(userData: string, workspace: string): string {
  const hash = createHash("sha256").update(workspace).digest("hex").slice(0, 16);
  return join(userData, "repo-index", hash, "index.json");
}

function readIndex(storePath: string): RepoIndex {
  try {
    const parsed = JSON.parse(readFileSync(storePath, "utf8")) as RepoIndex;
    if (parsed.version === 1 && typeof parsed.files === "object") return parsed;
  } catch {
    // a corrupt or absent index is simply rebuilt whole
  }
  return { version: 1, files: {} };
}

export interface RebuildResult {
  files: number;
  parsed: number;
  symbols: number;
  /** Paths that disappeared since the last build and were dropped. */
  pruned: number;
}

export interface IndexedFileVersion {
  size: number;
  mtimeMs: number;
}

export interface IndexedFileText extends IndexedFileVersion {
  text?: string | undefined;
  unchanged?: boolean | undefined;
}

/**
 * Reads one workspace file through the security core. `undefined` means this
 * file is not indexable right now; when `unchanged` is true the version in
 * the index still stands and no text is carried.
 */
export type IndexFileReader = (
  rel: string,
  known: IndexedFileVersion | undefined,
  maxBytes: number,
) => Promise<IndexedFileText | undefined>;

/** One file's share of a rebuild: re-parse when the stat moved, prune what may not be indexed. */
async function processFile(
  root: string,
  rel: string,
  index: RepoIndex,
  readFile?: IndexFileReader,
): Promise<{ symbols: number; parsed: boolean }> {
  const known = index.files[rel];
  let stat: IndexedFileVersion;
  let text: string | undefined;
  if (readFile !== undefined) {
    const read = await readFile(
      rel,
      known === undefined ? undefined : { size: known.size, mtimeMs: known.mtimeMs },
      MAX_FILE_BYTES,
    );
    if (read === undefined || read.size > MAX_FILE_BYTES) {
      delete index.files[rel];
      return { symbols: 0, parsed: false };
    }
    if (read.unchanged === true && known !== undefined) {
      return { symbols: known.symbols.length, parsed: false };
    }
    stat = { size: read.size, mtimeMs: read.mtimeMs };
    text = read.text;
  } else {
    const absolute = join(root, ...rel.split("/"));
    let local: Stats;
    try {
      // Not followed: a link (which the core never lists, but one could appear
      // since) might point outside the project or at a hidden file.
      local = lstatSync(absolute);
    } catch {
      return { symbols: 0, parsed: false };
    }
    if (!local.isFile() || local.size > MAX_FILE_BYTES) {
      delete index.files[rel];
      return { symbols: 0, parsed: false };
    }
    stat = local;
    if (known !== undefined && known.mtimeMs === stat.mtimeMs && known.size === stat.size) {
      return { symbols: known.symbols.length, parsed: false };
    }
    try {
      text = readFileSync(absolute, "utf8");
    } catch {
      return { symbols: 0, parsed: false };
    }
  }
  if (text === undefined) {
    delete index.files[rel];
    return { symbols: 0, parsed: false };
  }
  if (text.includes("\u0000")) {
    delete index.files[rel];
    return { symbols: 0, parsed: false };
  }
  const extracted = extractSymbols(rel, text);
  index.files[rel] = { mtimeMs: stat.mtimeMs, size: stat.size, symbols: extracted };
  return { symbols: extracted.length, parsed: true };
}

/** Runs `worker` over paths with a small concurrency; indexing waits on IPC, not on CPU. */
async function eachConcurrent(
  paths: readonly string[],
  worker: (path: string) => Promise<void>,
  concurrency = 8,
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, paths.length) }, async () => {
    while (next < paths.length) {
      const path = paths[next] as string;
      next += 1;
      await worker(path);
    }
  });
  await Promise.all(workers);
}

function writeIndex(index: RepoIndex, storePath: string): void {
  mkdirSync(dirname(storePath), { recursive: true });
  const tmp = `${storePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(index));
  renameSync(tmp, storePath);
}

async function rebuild(
  root: string,
  storePath: string,
  present: Set<string>,
  readFile?: IndexFileReader,
): Promise<RebuildResult> {
  const index = readIndex(storePath);
  let parsed = 0;
  let pruned = 0;
  let symbols = 0;
  for (const key of Object.keys(index.files)) {
    if (!present.has(key)) {
      delete index.files[key];
      pruned += 1;
    }
  }
  await eachConcurrent([...present], async (rel) => {
    const result = await processFile(root, rel, index, readFile);
    symbols += result.symbols;
    if (result.parsed) parsed += 1;
  });
  writeIndex(index, storePath);
  return { files: present.size, parsed, symbols, pruned };
}

/**
 * Brings the index up to date. With `files` (the core's `index.files`), only
 * those are looked at, so ignore files, protected and hidden paths bound the
 * index exactly as they bound searching; without, the tree is walked here.
 */
export function rebuildIndex(
  root: string,
  storePath: string,
  files?: readonly string[],
  readFile?: IndexFileReader,
): Promise<RebuildResult> {
  return rebuild(
    root,
    storePath,
    new Set(files === undefined ? scanIndexable(root) : indexableOf(files)),
    readFile,
  );
}

/**
 * The same rebuild in slices small enough that the host's event loop never
 * freezes: a first scan of a big repository is seconds of work the desktop
 * cannot afford in one block. Between batches the process yields, so clicks
 * and other conversations stay responsive.
 */
export async function rebuildIndexChunked(
  root: string,
  storePath: string,
  batch = 150,
  files?: readonly string[],
  readFile?: IndexFileReader,
): Promise<RebuildResult> {
  const present = new Set(files === undefined ? scanIndexable(root) : indexableOf(files));
  // The scan and stat half is cheap even whole; the parse loop is what needs slicing.
  const index = readIndex(storePath);
  let parsed = 0;
  let pruned = 0;
  let symbols = 0;
  for (const key of Object.keys(index.files)) {
    if (!present.has(key)) {
      delete index.files[key];
      pruned += 1;
    }
  }
  let sinceYield = 0;
  await eachConcurrent([...present], async (rel) => {
    const result = await processFile(root, rel, index, readFile);
    symbols += result.symbols;
    if (result.parsed) parsed += 1;
    sinceYield += 1;
    if (sinceYield >= batch) {
      sinceYield = 0;
      await new Promise((done) => setImmediate(done));
    }
  });
  writeIndex(index, storePath);
  return { files: present.size, parsed, symbols, pruned };
}

export function loadIndex(storePath: string): RepoIndex {
  return readIndex(storePath);
}

export interface SymbolHit {
  path: string;
  line: number;
  kind: RepoSymbol["kind"];
  name: string;
  signature: string;
}

/** Case-insensitive substring match over symbol names, types first, capped. */
export function searchSymbols(index: RepoIndex, pattern: string, cap = 40): SymbolHit[] {
  const needle = pattern.toLowerCase();
  const hits: SymbolHit[] = [];
  for (const [path, entry] of Object.entries(index.files)) {
    for (const symbol of entry.symbols) {
      if (!symbol.name.toLowerCase().includes(needle)) continue;
      hits.push({
        path,
        line: symbol.line,
        kind: symbol.kind,
        name: symbol.name,
        signature: symbol.signature,
      });
    }
  }
  hits.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "type" ? -1 : 1;
    const exactA = a.name.toLowerCase() === needle ? 0 : 1;
    const exactB = b.name.toLowerCase() === needle ? 0 : 1;
    if (exactA !== exactB) return exactA - exactB;
    return a.path.localeCompare(b.path) || a.line - b.line;
  });
  return hits.slice(0, cap);
}

/**
 * A character-budgeted map of the repository: the directory skeleton, then
 * the files richest in type declarations with their declarations.
 */
export function outline(index: RepoIndex, charBudget = 4000): string {
  const dirs = new Map<string, number>();
  for (const path of Object.keys(index.files)) {
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length && depth <= 2; depth += 1) {
      const dir = parts.slice(0, depth).join("/");
      dirs.set(dir, (dirs.get(dir) ?? 0) + 1);
    }
  }
  const ranked = Object.entries(index.files)
    .map(([path, entry]) => ({
      path,
      entry,
      types: entry.symbols.filter((s) => s.kind === "type"),
    }))
    .filter((item) => item.types.length > 0)
    .sort((a, b) => b.entry.symbols.length - a.entry.symbols.length);

  const lines: string[] = [];
  let used = 0;
  const emit = (line: string): boolean => {
    if (used + line.length > charBudget) return false;
    lines.push(line);
    used += line.length;
    return true;
  };

  const skeleton = [...dirs.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([dir, count]) => `${dir}/ (${count})`)
    .join("  ");
  emit(`目录: ${skeleton}`);
  for (const { path, types } of ranked) {
    if (!emit(path)) break;
    for (const symbol of types.slice(0, 6)) {
      if (!emit(`  ${symbol.kind === "type" ? "◆" : "ƒ"} ${symbol.signature}`)) break;
    }
  }
  return lines.join("\n");
}

/** Normalize separators the way scanIndexable emits them. */
export function posixRelative(root: string, absolute: string): string {
  return relative(root, absolute).split(sep).join("/");
}

// ---- the agent-facing tools (ADR 0019 slice 2) ----

import type { ToolCall, ToolDefinition, ToolGateway, ToolOutcome } from "@kaelvik/engine";

export const SYMBOL_SEARCH_TOOL: ToolDefinition = {
  name: "symbol_search",
  description:
    "Find where a class, interface, method or function is defined in this project, by name. Answers path and line with the declaration itself — use it instead of guessing which file to read or running file_search for a name. Case-insensitive, substring match.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Part of the symbol's name." },
    },
    required: ["pattern"],
  },
};

export const REPO_OUTLINE_TOOL: ToolDefinition = {
  name: "repo_outline",
  description:
    "A map of this repository: the directory skeleton and the type declarations of the files richest in them. Use it when starting work in a project you do not know yet, before reading files one by one.",
  parameters: { type: "object", properties: {} },
};

export interface RepoIndexToolOptions {
  root: string;
  store: string;
  /** Minimum milliseconds between freshness checks; stats are cheap but not free. */
  throttleMs?: number;
  record?: (what: string, detail: string) => void;
  /**
   * The files the index may read: the core's `index.files`, i.e. exactly what
   * `file_search` could reach. Hosts pass it so protected and hidden paths
   * never reach `symbol_search` or `repo_outline`; without it the tree is
   * walked here (tests, tools without a core).
   */
  listFiles?: () => Promise<{ files: string[]; truncated: boolean }>;
  /** Reads file contents through the security core; without it the local fallback is used (tests and coreless tools). */
  readFile?: IndexFileReader;
}

/**
 * Adds `symbol_search` and `repo_outline`. Freshness is lazy: the first call
 * after `throttleMs` re-stats the tree and re-parses only what changed. The
 * rebuild runs inside the call — a wrong answer is worse than a slow one,
 * and after the first build it is cheap.
 */
/** Stores with a background build already under way, so parallel conversations of one project prewarm once. */
const prewarming = new Set<string>();

export function withRepoIndex(gateway: ToolGateway, options: RepoIndexToolOptions): ToolGateway {
  let lastScan = 0;
  // Prewarm in slices behind the conversation's back: by the time the agent
  // first asks, a big repository's index usually already stands. A tool call
  // that lands earlier still rebuilds synchronously — correct over fast.
  if (!prewarming.has(options.store)) {
    prewarming.add(options.store);
    void (options.listFiles === undefined ? Promise.resolve(undefined) : options.listFiles())
      .then((listed) =>
        rebuildIndexChunked(options.root, options.store, 150, listed?.files, options.readFile),
      )
      .then((result) => {
        lastScan = Date.now();
        options.record?.(
          "index prewarmed",
          `${result.files} files, ${result.symbols} symbols, ${result.parsed} re-parsed`,
        );
      })
      .catch(() => undefined);
  }
  const fresh = async (): Promise<void> => {
    if (Date.now() - lastScan < (options.throttleMs ?? 5_000)) return;
    const listed = options.listFiles === undefined ? undefined : await options.listFiles();
    const result = await rebuildIndex(options.root, options.store, listed?.files, options.readFile);
    lastScan = Date.now();
    options.record?.(
      "index",
      `${result.files} files, ${result.symbols} symbols, ${result.parsed} re-parsed`,
    );
  };
  const invokeIndex = async (call: ToolCall): Promise<ToolOutcome> => {
    try {
      await fresh();
    } catch (error) {
      return {
        content: `The index could not be built: ${(error as Error).message}.`,
        isError: true,
      };
    }
    const index = loadIndex(options.store);
    if (call.name === SYMBOL_SEARCH_TOOL.name) {
      const pattern =
        typeof call.arguments.pattern === "string" ? call.arguments.pattern.trim() : "";
      if (pattern === "") return { content: "symbol_search needs a pattern.", isError: true };
      const hits = searchSymbols(index, pattern);
      options.record?.(`symbol_search: ${pattern}`, `${hits.length} hits`);
      if (hits.length === 0)
        return {
          content: `No symbol matching "${pattern}". The index covers declarations in C#, TypeScript/JavaScript, Python, Java, Go and Rust files; try file_search for anything else.`,
          isError: false,
        };
      const lines = hits.map((hit) => `${hit.path}:${hit.line}  ${hit.kind}  ${hit.signature}`);
      return { content: lines.join("\n"), isError: false };
    }
    const files = Object.keys(index.files).length;
    if (files === 0)
      return {
        content: "The index holds nothing yet — no indexable source files were found.",
        isError: false,
      };
    options.record?.("repo_outline", `${files} files`);
    return { content: outline(index), isError: false };
  };
  return {
    async list(): Promise<readonly ToolDefinition[]> {
      return [...(await gateway.list()), SYMBOL_SEARCH_TOOL, REPO_OUTLINE_TOOL];
    },
    async invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
      if (call.name !== SYMBOL_SEARCH_TOOL.name && call.name !== REPO_OUTLINE_TOOL.name)
        return gateway.invoke(call, signal);
      return invokeIndex(call);
    },
  };
}
