/**
 * `codebase_search` (ADR 0030): find code by what it does, not by its name.
 * One index per project per process, shared by its conversations, built in
 * the background as soon as the first one opens and kept current by a
 * watcher; a search refreshes first anyway — a stale answer is worse than a
 * slower one.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolCall, ToolDefinition, ToolGateway, ToolOutcome } from "@kaelvik/engine";
import { CodeIndex, type CodeIndexOptions, type SearchResult } from "./code-index.js";

export const CODEBASE_SEARCH_TOOL: ToolDefinition = {
  name: "codebase_search",
  description:
    'Search this project\'s code and docs by meaning. Describe what you are looking for in plain words, ideally with likely terms ("where a conversation\'s history is loaded when switching sessions", "retry with backoff for model requests", "权限校验在哪里做"). Returns the most relevant sections with path, line range and the code itself, best first. Use it when you do not know the names involved; use symbol_search for a name you know and file_search for an exact text or pattern.',
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "What the code you want does or is about." },
      path: {
        type: "string",
        description:
          "Only search under this directory (relative to the project), e.g. apps/server.",
      },
      limit: {
        type: "number",
        description: "How many sections to return (default 8, at most 20).",
      },
    },
    required: ["query"],
  },
};

const SNIPPET_LINES = 30;
const OUTPUT_BUDGET = 14_000;

/** Indexes by store path: parallel conversations of one project share one. */
const open = new Map<string, CodeIndex>();

/** The index for a project, opened (and its background build started) on first use. */
export function codeIndexFor(options: CodeIndexOptions & { watch?: boolean }): CodeIndex {
  const known = open.get(options.store);
  if (known !== undefined) {
    // The latest conversation's view of policy wins: sign-in and restrictions change over time.
    Object.assign(known.options, {
      listFiles: options.listFiles,
      readFile: options.readFile,
      embedder: options.embedder,
      record: options.record,
    });
    return known;
  }
  const index = new CodeIndex(options);
  open.set(options.store, index);
  void index
    .refresh()
    .then((result) => {
      options.record?.(
        "code index prewarmed",
        `${result.files} files, ${index.sections} sections, ${result.parsed} re-read`,
      );
      if (options.watch !== false) index.watch();
      return index.embedPending();
    })
    .catch(() => undefined);
  return index;
}

/** Closes every open index, writing what is pending; for quitting and for tests. */
export function closeCodeIndexes(): void {
  for (const index of open.values()) index.close();
  open.clear();
}

async function snippet(
  root: string,
  path: string,
  start: number,
  end: number,
  readFile?: CodeIndexOptions["readFile"],
): Promise<string> {
  let text: string | undefined;
  if (readFile !== undefined) {
    // The answer's excerpt is live file content too, so it goes through the
    // same core boundary as indexing; a file that disappeared or became
    // hidden simply has no excerpt.
    text = (await readFile(path, undefined, 1024 * 1024))?.text;
  } else {
    try {
      text = readFileSync(join(root, ...path.split("/")), "utf8");
    } catch {
      return "";
    }
  }
  if (text === undefined) return "";
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const last = Math.min(end, start + SNIPPET_LINES - 1);
  const out: string[] = [];
  for (let line = start; line <= last && line <= lines.length; line += 1) {
    const lineText = lines[line - 1] ?? "";
    out.push(
      `${String(line).padStart(5)}| ${lineText.length > 220 ? `${lineText.slice(0, 219)}…` : lineText}`,
    );
  }
  if (end > last)
    out.push(`     | … ${end - last} more lines (file_read ${path} from line ${last + 1})`);
  return out.join("\n");
}

/** The answer the model reads: a header saying how it was ranked, then sections with their code. */
export async function formatResult(
  root: string,
  query: string,
  result: SearchResult,
  readFile?: CodeIndexOptions["readFile"],
): Promise<string> {
  if (result.hits.length === 0) {
    return `Nothing in the index matches "${query}".${result.note ? ` (${result.note})` : ""} Try other words, symbol_search for a name, or file_search for a pattern.`;
  }
  const how =
    result.mode === "hybrid"
      ? `ranked by keywords, embeddings (${Math.round(result.coverage * 100)}% of sections embedded) and symbol names`
      : "ranked by keywords and symbol names (no embedding model in use)";
  const parts = [
    `${result.hits.length} sections for "${query}", ${how}.${result.note ? ` Note: ${result.note}.` : ""}`,
  ];
  let used = parts[0]?.length ?? 0;
  for (const [at, hit] of result.hits.entries()) {
    const head = `\n## ${at + 1}. ${hit.path}:${hit.startLine}-${hit.endLine}${hit.symbols.length > 0 ? `  (${hit.symbols.slice(0, 6).join(", ")})` : ""}`;
    const body = await snippet(root, hit.path, hit.startLine, hit.endLine, readFile);
    if (used + head.length + body.length > OUTPUT_BUDGET) {
      // Over budget: the place alone still helps.
      parts.push(head);
      used += head.length;
      continue;
    }
    parts.push(`${head}\n${body}`);
    used += head.length + body.length + 1;
  }
  return parts.join("\n");
}

export type CodeSearchOptions = CodeIndexOptions & { watch?: boolean };

/** Adds `codebase_search` to a gateway. */
export function withCodeSearch(gateway: ToolGateway, options: CodeSearchOptions): ToolGateway {
  const index = codeIndexFor(options);
  return {
    async list(): Promise<readonly ToolDefinition[]> {
      return [...(await gateway.list()), CODEBASE_SEARCH_TOOL];
    },
    async invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
      if (call.name !== CODEBASE_SEARCH_TOOL.name) return gateway.invoke(call, signal);
      const query = typeof call.arguments.query === "string" ? call.arguments.query.trim() : "";
      if (query === "") return { content: "codebase_search needs a query.", isError: true };
      const path = typeof call.arguments.path === "string" ? call.arguments.path : undefined;
      const limit = Number(call.arguments.limit);
      try {
        await index.fresh();
      } catch (error) {
        return {
          content: `The code index could not be brought up to date: ${(error as Error).message}.`,
          isError: true,
        };
      }
      const result = await index.search(query, {
        ...(Number.isFinite(limit) && limit > 0 ? { limit: Math.min(20, Math.floor(limit)) } : {}),
        ...(path === undefined ? {} : { path }),
        signal,
      });
      index.options.record?.(
        `codebase_search: ${query.slice(0, 200)}`,
        `${result.hits.length} hits, ${result.mode}`,
      );
      return {
        content: await formatResult(index.options.root, query, result, index.options.readFile),
        isError: false,
      };
    },
  };
}
