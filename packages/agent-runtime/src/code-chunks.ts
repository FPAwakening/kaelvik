/**
 * Splitting source into the sections the code search ranks (ADR 0030): cut
 * at declarations the symbol index already recognises, carry the comment
 * block above a declaration with it, keep sections between a few and a few
 * dozen lines. Markdown is cut at headings; other text in even windows.
 * Like the symbol index this is line-oriented and offline — a missed
 * boundary only makes a section longer, never wrong.
 */
import { extractSymbols } from "./repo-index.js";

export interface CodeChunk {
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  /** Names declared inside the section, from the symbol index's rules. */
  symbols: string[];
  text: string;
}

/** Source and documentation the code search reads; data, lockfiles and binaries are left out. */
export const SEARCHABLE = new Set([
  ".cs",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".py",
  ".java",
  ".kt",
  ".go",
  ".rs",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".swift",
  ".rb",
  ".php",
  ".vue",
  ".svelte",
  ".sql",
  ".sh",
  ".ps1",
  ".proto",
  ".scala",
  ".lua",
  ".dart",
  ".md",
  ".mdx",
  ".toml",
  ".yaml",
  ".yml",
]);

const SKIP_NAMES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
]);

export function searchable(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (SKIP_NAMES.has(name) || /\.min\.(js|css)$/.test(name)) return false;
  const dot = name.lastIndexOf(".");
  return dot > 0 && SEARCHABLE.has(name.slice(dot).toLowerCase());
}

const MAX_CHUNK_LINES = 60;
const WINDOW = 40;
const OVERLAP = 8;
const MIN_CHUNK_LINES = 6;
const MAX_CHUNK_CHARS = 4_000;

/** Lines that belong with the declaration below them: comments, doc blocks, attributes, decorators. */
function leading(line: string): boolean {
  const t = line.trim();
  return (
    t.startsWith("//") ||
    t.startsWith("/*") ||
    t.startsWith("*") ||
    t.startsWith("#[") ||
    t.startsWith("@") ||
    t.startsWith("///") ||
    t.startsWith("[") ||
    t.startsWith('"""')
  );
}

function boundaries(path: string, lines: string[], declared: readonly number[]): number[] {
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  const cuts = new Set<number>([0]);
  if (ext === ".md" || ext === ".mdx") {
    let fenced = false;
    lines.forEach((line, at) => {
      if (/^\s*```/.test(line)) fenced = !fenced;
      if (!fenced && /^#{1,4}\s/.test(line)) cuts.add(at);
    });
  } else {
    for (const line of declared) {
      let at = line - 1;
      // A comment block above a declaration explains it; it goes with it.
      while (at > 0 && leading(lines[at - 1] ?? "")) at -= 1;
      cuts.add(at);
    }
  }
  return [...cuts].sort((a, b) => a - b);
}

function clipText(text: string): string {
  return text.length <= MAX_CHUNK_CHARS ? text : text.slice(0, MAX_CHUNK_CHARS);
}

/** The sections of one file, in order. Empty for blank files. */
export function chunkFile(path: string, text: string): CodeChunk[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.every((line) => line.trim() === "")) return [];
  const symbolsAt = new Map<number, string>();
  for (const symbol of extractSymbols(path, lines.join("\n")))
    symbolsAt.set(symbol.line, symbol.name);

  // Segments between declaration boundaries, small neighbours merged.
  const cuts = boundaries(path, lines, [...symbolsAt.keys()]);
  const segments: [number, number][] = [];
  for (let i = 0; i < cuts.length; i += 1) {
    const start = cuts[i] as number;
    const end = (cuts[i + 1] ?? lines.length) - 1;
    if (end < start) continue;
    const last = segments[segments.length - 1];
    if (
      last !== undefined &&
      (last[1] - last[0] + 1 < MIN_CHUNK_LINES || end - start + 1 < MIN_CHUNK_LINES / 2) &&
      end - last[0] + 1 <= MAX_CHUNK_LINES
    ) {
      last[1] = end;
    } else {
      segments.push([start, end]);
    }
  }
  // Long segments become overlapping windows.
  const spans: [number, number][] = [];
  for (const [start, end] of segments) {
    if (end - start + 1 <= MAX_CHUNK_LINES) {
      spans.push([start, end]);
      continue;
    }
    for (let at = start; at <= end; at += WINDOW - OVERLAP) {
      spans.push([at, Math.min(end, at + WINDOW - 1)]);
      if (at + WINDOW - 1 >= end) break;
    }
  }
  const chunks: CodeChunk[] = [];
  for (const [start, end] of spans) {
    const body = lines.slice(start, end + 1);
    if (body.every((line) => line.trim() === "")) continue;
    const symbols: string[] = [];
    for (let line = start + 1; line <= end + 1; line += 1) {
      const name = symbolsAt.get(line);
      if (name !== undefined && !symbols.includes(name)) symbols.push(name);
    }
    chunks.push({
      startLine: start + 1,
      endLine: end + 1,
      symbols,
      text: clipText(body.join("\n")),
    });
  }
  return chunks;
}
