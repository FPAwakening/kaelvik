/**
 * A small retrieval benchmark for codebase_search (ADR 0030): run the
 * queries in code-search-queries.json against a project and report how often
 * an expected file is among the top five distinct files, for the regex symbol
 * index (the old way: each query word as a symbol_search pattern), keywords
 * only (BM25 + symbol names), vectors only and the hybrid.
 *
 *   pnpm build && cargo build -p kaelvik-core
 *   node scripts/bench/code-search.mjs [project dir] [--embed-url URL --embed-model NAME] [--cache FILE] [--detail]
 *
 * Queries come in sets: en (plain-English descriptions written knowing the
 * code), zh (Chinese), identifier (a name), paraphrase (worded to avoid the
 * code's own terms). The embedding endpoint is any OpenAI-compatible
 * /embeddings service; with none, only the regex and keyword rows are
 * produced. `--cache` keeps the vectors between runs.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CodeIndex,
  CoreGateway,
  createOpenAiEmbedder,
  tokenize,
} from "../../packages/agent-runtime/dist/index.js";
import {
  loadIndex,
  rebuildIndex,
  searchSymbols,
} from "../../packages/agent-runtime/dist/repo-index.js";

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
};
const root = resolve(
  args.find((arg, at) => !arg.startsWith("--") && !args[at - 1]?.startsWith("--")) ?? ".",
);
const embedUrl = flag("--embed-url");
const embedModel = flag("--embed-model") ?? "local";
const here = import.meta.dirname;
const queries = JSON.parse(readFileSync(join(here, "code-search-queries.json"), "utf8"));
const scratch = mkdtempSync(join(tmpdir(), "kaelvik-bench-"));
const core = new CoreGateway({
  binary: resolve(
    here,
    "../../target/debug",
    process.platform === "win32" ? "kaelvik-core.exe" : "kaelvik-core",
  ),
  workspace: root,
  auditLog: join(scratch, "audit.jsonl"),
  snapshots: join(scratch, "snapshots"),
  sessions: join(scratch, "sessions"),
  approve: async () => false,
});
const SETS = ["en", "zh", "identifier", "paraphrase"];

function score(ranked, expect) {
  const files = [...new Set(ranked)];
  const at = files.findIndex((file) => expect.includes(file));
  return { hit5: at >= 0 && at < 5 ? 1 : 0, rr: at >= 0 && at < 10 ? 1 / (at + 1) : 0 };
}

function summarize(name, rows, ms) {
  const hits = (some) => some.reduce((sum, row) => sum + row.hit5, 0);
  const n = rows.length;
  const mrr = rows.reduce((sum, row) => sum + row.rr, 0) / n;
  const sorted = [...ms].sort((a, b) => a - b);
  const out = { name, "top-5": `${hits(rows)}/${n} (${Math.round((hits(rows) / n) * 100)}%)` };
  for (const set of SETS) {
    const some = rows.filter((row) => row.set === set);
    out[set] = `${hits(some)}/${some.length}`;
  }
  out["MRR@10"] = mrr.toFixed(2);
  out["p50 ms"] = (sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(1);
  return out;
}

try {
  // The old way: the regex symbol index, each query word tried as a symbol_search pattern.
  const store = join(scratch, "index.json");
  rebuildIndex(root, store);
  const symbols = loadIndex(store);
  const regexRows = [];
  const regexMs = [];
  for (const { q, expect, set } of queries) {
    const started = performance.now();
    const words = [...new Set([q, ...tokenize(q)].filter((word) => word.length >= 3))];
    const votes = new Map();
    words.forEach((word, order) => {
      for (const hit of searchSymbols(symbols, word)) {
        const entry = votes.get(hit.path) ?? { words: new Set(), first: order };
        entry.words.add(word);
        votes.set(hit.path, entry);
      }
    });
    const ranked = [...votes.entries()]
      .sort((a, b) => b[1].words.size - a[1].words.size || a[1].first - b[1].first)
      .map(([path]) => path);
    regexMs.push(performance.now() - started);
    regexRows.push({ ...score(ranked, expect), set });
  }

  const embedder =
    embedUrl === undefined
      ? undefined
      : createOpenAiEmbedder({ baseUrl: embedUrl, model: embedModel, batch: 64 });
  const index = new CodeIndex({
    root,
    store: flag("--cache") ?? join(scratch, "code.bin"),
    // A fixed key: the cache is benchmark data, not anyone's code index.
    key: createHash("sha256").update("kaelvik bench cache").digest(),
    listFiles: () => core.indexFiles(),
    ...(embedder === undefined ? {} : { embedder: () => embedder }),
  });
  let started = performance.now();
  await index.refresh();
  const buildMs = performance.now() - started;
  const keywordOnly = new CodeIndex({
    root,
    store: join(scratch, "kw.bin"),
    listFiles: () => core.indexFiles(),
  });
  started = performance.now();
  await keywordOnly.refresh();
  const coldMs = performance.now() - started;
  let embedMs = 0;
  if (embedder !== undefined) {
    started = performance.now();
    await index.embedPending();
    index.save();
    embedMs = performance.now() - started;
  }
  const runs = [["keywords (BM25 + symbols)", keywordOnly, "all"]];
  if (embedder !== undefined) runs.push(["vectors only", index, "v"], ["hybrid", index, "all"]);
  const table = [summarize("regex symbol index (old)", regexRows, regexMs)];
  const detail = [];
  for (const [name, which, only] of runs) {
    const rows = [];
    const ms = [];
    for (const { q, expect, set } of queries) {
      const begin = performance.now();
      const result = await which.search(q, { limit: 30 });
      ms.push(performance.now() - begin);
      const hits = only === "v" ? result.hits.filter((hit) => hit.via.includes("v")) : result.hits;
      const row = {
        ...score(
          hits.map((hit) => hit.path),
          expect,
        ),
        set,
      };
      rows.push(row);
      detail.push({
        run: name,
        set,
        q,
        hit5: row.hit5,
        top: [...new Set(hits.map((hit) => hit.path))].slice(0, 3),
      });
    }
    table.push(summarize(name, rows, ms));
  }
  console.log(`project: ${root}`);
  console.log(`files: ${index.files}, sections: ${index.sections}, vectors: ${index.vectors}`);
  console.log(
    `cold keyword build: ${(coldMs / 1000).toFixed(1)} s, embedding: ${(embedMs / 1000).toFixed(1)} s${embedder ? ` (${embedModel})` : ""}; build ${(buildMs / 1000).toFixed(1)} s`,
  );
  console.table(table);
  if (args.includes("--detail")) console.log(JSON.stringify(detail, null, 1));
} finally {
  await core.close();
  rmSync(scratch, { recursive: true, force: true });
}
