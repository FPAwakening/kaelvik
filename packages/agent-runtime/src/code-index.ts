/**
 * The code search index (ADR 0030): sections of every file the reading
 * tools could reach, with BM25 terms and — when an embedding model is in
 * force — one vector per section. Host-side like the symbol index; the file
 * set comes from the security core (`index.files`), so ignore files,
 * built-in protected paths and the organization's hidden paths bound it
 * exactly as they bound `file_search`. Persisted encrypted (AES-256-GCM
 * under a key derived from the conversation key), or kept in memory only
 * where there is no key.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import {
  type FSWatcher,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Bm25, type Bm25Doc, countTerms, type TermCounts, tokenize } from "./bm25.js";
import { chunkFile, searchable } from "./code-chunks.js";
import { dot, type Embedder } from "./embedding.js";
import type { IndexFileReader } from "./repo-index.js";

const MAGIC = Buffer.from("KVCI1");
const MAX_FILE_BYTES = 1024 * 1024;

export interface IndexedChunk {
  path: string;
  startLine: number;
  endLine: number;
  hash: string;
  symbols: string[];
  terms: TermCounts;
  length: number;
}

interface FileState {
  mtimeMs: number;
  size: number;
  chunks: IndexedChunk[];
}

export interface CodeIndexOptions {
  root: string;
  /** The encrypted index file. */
  store: string;
  /** 32 bytes; without one the index lives in memory only. */
  key?: Buffer | undefined;
  /** The files the reading tools could reach right now (the core's `index.files`). */
  listFiles: () => Promise<{ files: string[]; truncated: boolean }>;
  /** Reads file contents through the security core; without it the local fallback is used (tests and coreless tools). */
  readFile?: IndexFileReader;
  /** The embedding model policy allows right now, if any; asked at every use. */
  embedder?: () => Embedder | undefined;
  record?: (what: string, detail: string) => void;
  /** Sections embedded at most; the rest are found by keywords. */
  maxEmbedded?: number;
}

/** Derives the index key from the 64-hex conversation key: a separate key for a separate use. */
export function indexKeyFrom(conversationKeyHex: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(conversationKeyHex, "hex"),
      Buffer.alloc(0),
      "kaelvik code index v1",
      32,
    ),
  );
}

export function codeIndexPathFor(userData: string, workspace: string): string {
  const hash = createHash("sha256").update(workspace).digest("hex").slice(0, 16);
  return join(userData, "repo-index", hash, "code-index.bin");
}

function chunkHash(path: string, text: string): string {
  return createHash("sha256").update(path).update("\n").update(text).digest("hex").slice(0, 24);
}

/** What one section is embedded as: its place, then its text. */
export function embeddingInput(path: string, text: string): string {
  return `${path}\n${text}`;
}

export interface SearchHit {
  path: string;
  startLine: number;
  endLine: number;
  symbols: string[];
  score: number;
  /** Which rankings found it: k (keywords), v (vectors), s (symbol names). */
  via: string;
}

export interface SearchResult {
  hits: SearchHit[];
  mode: "hybrid" | "keywords";
  /** Share of sections with a vector in the model in force, 0..1. */
  coverage: number;
  note?: string;
}

const RRF_K = 60;

/**
 * Code first: documentation and configuration answer "how is it meant to
 * work", tests "how is it used"; both are found, after the implementation.
 */
export function weightOf(path: string): number {
  if (/\.(md|mdx|ya?ml|toml)$/i.test(path)) return 0.7;
  if (/(^|\/)(tests?|e2e|__tests__)\/|[._-](test|spec)\.[^/]+$/i.test(path)) return 0.8;
  return 1;
}
const DEPTH = 200;

export class CodeIndex {
  readonly options: CodeIndexOptions;
  #files = new Map<string, FileState>();
  #vectors = new Map<string, Float32Array>();
  #space: string | undefined;
  #docs: IndexedChunk[] = [];
  #bm25: Bm25 | undefined;
  /** Whole files as documents too: a file whose every part is about the query is the answer even when no one section says it all. */
  #fileBm25: Bm25 | undefined;
  #fileNames: string[] = [];
  #fileChunks = new Map<string, number[]>();
  #refreshing: Promise<void> | undefined;
  #embedding: Promise<void> | undefined;
  #embedFailedAt = 0;
  #lastRefresh = 0;
  #saveTimer: NodeJS.Timeout | undefined;
  #watchers: FSWatcher[] = [];
  #watchTimer: NodeJS.Timeout | undefined;
  #truncated = false;
  #closed = false;
  #watching = false;
  #watched = new Set<string>();

  constructor(options: CodeIndexOptions) {
    this.options = options;
    this.#load();
  }

  get files(): number {
    return this.#files.size;
  }

  get sections(): number {
    return this.#docs.length;
  }

  get vectors(): number {
    return this.#vectors.size;
  }

  // ---- persistence ----

  #aad(): Buffer {
    return Buffer.concat([MAGIC, createHash("sha256").update(this.options.root).digest()]);
  }

  #load(): void {
    const key = this.options.key;
    if (key === undefined) return;
    let bytes: Buffer;
    try {
      bytes = readFileSync(this.options.store);
    } catch {
      return;
    }
    try {
      if (!bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not an index");
      const nonce = bytes.subarray(MAGIC.length, MAGIC.length + 12);
      const tag = bytes.subarray(MAGIC.length + 12, MAGIC.length + 28);
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(this.#aad());
      decipher.setAuthTag(tag);
      const payload = gunzipSync(
        Buffer.concat([decipher.update(bytes.subarray(MAGIC.length + 28)), decipher.final()]),
      );
      const length = payload.readUInt32LE(0);
      const meta = JSON.parse(payload.subarray(4, 4 + length).toString("utf8")) as {
        version: number;
        space?: string;
        dims?: number;
        files: Record<
          string,
          { m: number; s: number; c: [number, number, string, string[], TermCounts, number][] }
        >;
        vectors: string[];
      };
      if (meta.version !== 1) throw new Error("other version");
      for (const [path, file] of Object.entries(meta.files)) {
        this.#files.set(path, {
          mtimeMs: file.m,
          size: file.s,
          chunks: file.c.map(([startLine, endLine, hash, symbols, terms, length]) => ({
            path,
            startLine,
            endLine,
            hash,
            symbols,
            terms,
            length,
          })),
        });
      }
      const dims = meta.dims ?? 0;
      if (meta.space !== undefined && dims > 0) {
        this.#space = meta.space;
        const blob = payload.subarray(4 + length);
        const floats = new Float32Array(
          blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
        );
        meta.vectors.forEach((hash, row) => {
          this.#vectors.set(hash, floats.slice(row * dims, (row + 1) * dims));
        });
      }
      this.#rebuildDocs();
    } catch {
      // The index is derived data: one that does not open is rebuilt from the files.
      this.#files.clear();
      this.#vectors.clear();
      this.#space = undefined;
    }
  }

  #scheduleSave(): void {
    if (this.options.key === undefined || this.#closed) return;
    clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => this.save(), 2_000);
    this.#saveTimer.unref?.();
  }

  /** Writes the index now (atomically); nothing is written without a key. */
  save(): void {
    clearTimeout(this.#saveTimer);
    const key = this.options.key;
    if (key === undefined) return;
    const used = new Set(this.#docs.map((doc) => doc.hash));
    const hashes = [...this.#vectors.keys()].filter((hash) => used.has(hash));
    const dims = hashes.length === 0 ? 0 : (this.#vectors.get(hashes[0] as string)?.length ?? 0);
    const files: Record<string, unknown> = {};
    for (const [path, file] of this.#files) {
      files[path] = {
        m: file.mtimeMs,
        s: file.size,
        c: file.chunks.map((c) => [c.startLine, c.endLine, c.hash, c.symbols, c.terms, c.length]),
      };
    }
    const meta = Buffer.from(
      JSON.stringify({ version: 1, space: this.#space, dims, files, vectors: hashes }),
      "utf8",
    );
    const blob = new Float32Array(hashes.length * dims);
    hashes.forEach((hash, row) => {
      blob.set(this.#vectors.get(hash) as Float32Array, row * dims);
    });
    const head = Buffer.alloc(4);
    head.writeUInt32LE(meta.length, 0);
    const payload = gzipSync(Buffer.concat([head, meta, Buffer.from(blob.buffer)]));
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(this.#aad());
    const sealed = Buffer.concat([cipher.update(payload), cipher.final()]);
    mkdirSync(dirname(this.options.store), { recursive: true });
    const tmp = `${this.options.store}.tmp`;
    writeFileSync(tmp, Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), sealed]), { mode: 0o600 });
    renameSync(tmp, this.options.store);
  }

  // ---- keeping up with the files ----

  #rebuildDocs(): void {
    this.#docs = [];
    for (const file of this.#files.values()) this.#docs.push(...file.chunks);
    this.#bm25 = undefined;
    this.#fileBm25 = undefined;
  }

  #index(path: string, text: string, stat: { mtimeMs: number; size: number }): void {
    const chunks = chunkFile(path, text).map((chunk) => {
      const terms = countTerms(tokenize(chunk.text));
      // Where a section lives and what it declares say a lot about it: weigh them up.
      countTerms(tokenize(path.replace(/\.[^.]+$/, "")), 2, terms);
      countTerms(tokenize(chunk.symbols.join(" ")), 3, terms);
      const length = Object.values(terms).reduce((sum, count) => sum + count, 0);
      return {
        path,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        hash: chunkHash(path, chunk.text),
        symbols: chunk.symbols,
        terms,
        length,
      };
    });
    this.#files.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, chunks });
  }

  /** Brings the sections up to date with the files: re-reads only what changed, drops what vanished or became hidden. */
  async refresh(): Promise<{ files: number; parsed: number; pruned: number }> {
    if (this.#refreshing !== undefined) {
      await this.#refreshing;
      return { files: this.#files.size, parsed: 0, pruned: 0 };
    }
    let result = { files: 0, parsed: 0, pruned: 0 };
    const run = (async () => {
      const listed = await this.options.listFiles();
      this.#truncated = listed.truncated;
      const present = new Set(listed.files.filter(searchable));
      let parsed = 0;
      let pruned = 0;
      for (const path of [...this.#files.keys()]) {
        if (!present.has(path)) {
          this.#files.delete(path);
          pruned += 1;
        }
      }
      let sinceYield = 0;
      const paths = [...present];
      let next = 0;
      const workers = Array.from({ length: Math.min(8, paths.length) }, async () => {
        while (next < paths.length) {
          const path = paths[next] as string;
          next += 1;
          const known = this.#files.get(path);
          let stat: { mtimeMs: number; size: number };
          let text: string | undefined;
          if (this.options.readFile !== undefined) {
            const read = await this.options.readFile(
              path,
              known === undefined ? undefined : { size: known.size, mtimeMs: known.mtimeMs },
              MAX_FILE_BYTES,
            );
            if (read === undefined || read.size > MAX_FILE_BYTES) {
              if (this.#files.delete(path)) pruned += 1;
              continue;
            }
            if (read.unchanged === true && known !== undefined) continue;
            stat = { size: read.size, mtimeMs: read.mtimeMs };
            text = read.text;
          } else {
            const absolute = join(this.options.root, ...path.split("/"));
            try {
              stat = statSync(absolute);
            } catch {
              continue;
            }
            if (stat.size > MAX_FILE_BYTES) {
              if (this.#files.delete(path)) pruned += 1;
              continue;
            }
            if (known !== undefined && known.mtimeMs === stat.mtimeMs && known.size === stat.size)
              continue;
            try {
              text = readFileSync(absolute, "utf8");
            } catch {
              continue;
            }
          }
          if (text === undefined || text.includes("\u0000")) {
            if (this.#files.delete(path)) pruned += 1;
            continue;
          }
          this.#index(path, text, stat);
          parsed += 1;
          sinceYield += 1;
          // Long first builds yield so the host's other work keeps moving.
          if (sinceYield >= 100) {
            sinceYield = 0;
            await new Promise((done) => setImmediate(done));
          }
        }
      });
      await Promise.all(workers);
      if (parsed > 0 || pruned > 0) {
        this.#rebuildDocs();
        this.#scheduleSave();
        this.#watchDirs();
      }
      this.#lastRefresh = Date.now();
      result = { files: present.size, parsed, pruned };
    })();
    this.#refreshing = run;
    try {
      await run;
    } finally {
      this.#refreshing = undefined;
    }
    return result;
  }

  /** Refreshes when the last refresh is older than `maxAgeMs`. */
  async fresh(maxAgeMs = 2_000): Promise<void> {
    if (Date.now() - this.#lastRefresh >= maxAgeMs || this.#refreshing !== undefined) {
      await this.refresh();
    }
  }

  /**
   * Embeds the sections that have no vector in the model in force, in the
   * background and in batches. A failure stops the run and is not retried
   * for a few minutes; the keyword half keeps answering meanwhile.
   */
  embedPending(signal?: AbortSignal): Promise<void> {
    if (this.#embedding !== undefined) return this.#embedding;
    const embedder = this.options.embedder?.();
    if (embedder === undefined) return Promise.resolve();
    if (Date.now() - this.#embedFailedAt < 5 * 60_000) return Promise.resolve();
    this.#useSpace(embedder);
    const run = (async () => {
      const limit = this.options.maxEmbedded ?? 60_000;
      const missing = new Map<string, Set<string>>();
      let budget = Math.max(0, limit - this.#vectors.size);
      for (const doc of this.#docs) {
        if (budget === 0) break;
        if (this.#vectors.has(doc.hash)) continue;
        let set = missing.get(doc.path);
        if (set === undefined) {
          set = new Set();
          missing.set(doc.path, set);
        }
        if (!set.has(doc.hash)) {
          set.add(doc.hash);
          budget -= 1;
        }
      }
      let embedded = 0;
      let queue: { hash: string; input: string }[] = [];
      const flush = async () => {
        if (queue.length === 0) return;
        const batch = queue;
        queue = [];
        const vectors = await embedder.embed(
          batch.map((item) => item.input),
          signal,
        );
        // The model may have changed while the request was out: such vectors are another space.
        if (this.#space !== embedder.id) throw new Error("the embedding model changed");
        batch.forEach((item, at) => {
          const vector = vectors[at];
          if (vector !== undefined) this.#vectors.set(item.hash, vector);
        });
        embedded += batch.length;
        this.#scheduleSave();
      };
      try {
        for (const [path, hashes] of missing) {
          if (this.#closed) return;
          let text: string;
          if (this.options.readFile !== undefined) {
            // The core reads it, under the same confinement as the indexing
            // pass; `known` stays undefined because the text itself is needed.
            const read = await this.options.readFile(path, undefined, MAX_FILE_BYTES);
            if (read?.text === undefined) continue;
            text = read.text;
          } else {
            try {
              const absolute = join(this.options.root, ...path.split("/"));
              // Not followed: a file swapped for a link after listing must not
              // carry content from outside the project into the embedding model
              // (lstat describes the link itself, so one is not a file here).
              if (!lstatSync(absolute).isFile()) continue;
              text = readFileSync(absolute, "utf8");
            } catch {
              continue;
            }
          }
          for (const chunk of chunkFile(path, text)) {
            const hash = chunkHash(path, chunk.text);
            if (!hashes.has(hash) || this.#vectors.has(hash)) continue;
            queue.push({ hash, input: embeddingInput(path, chunk.text) });
            if (queue.length >= 64) await flush();
          }
        }
        await flush();
        if (embedded > 0) {
          this.options.record?.(
            "code index embedded",
            `${embedded} sections → ${embedder.destination}`,
          );
        }
      } catch (error) {
        this.#embedFailedAt = Date.now();
        this.options.record?.(
          "code index embedding failed",
          `${embedded} sections → ${embedder.destination}; ${(error as Error).message.slice(0, 200)}`,
        );
      }
    })();
    this.#embedding = run.finally(() => {
      this.#embedding = undefined;
    });
    return this.#embedding;
  }

  /** Vectors from another model are not comparable: switching models starts the vectors over. */
  #useSpace(embedder: Embedder): void {
    if (this.#space === embedder.id) return;
    this.#space = embedder.id;
    this.#vectors.clear();
    this.#embedFailedAt = 0;
  }

  /**
   * Watches the directories that hold indexed files (all of the tree where
   * the platform watches recursively) and refreshes and embeds a moment
   * after changes settle, so the index is current before it is asked.
   * Without watching, searches still refresh themselves.
   */
  watch(): void {
    if (this.#watching || this.#closed) return;
    this.#watching = true;
    if (process.platform === "win32" || process.platform === "darwin") {
      this.#watchDir(this.options.root, true);
      return;
    }
    this.#watchDirs();
  }

  #changed = (): void => {
    clearTimeout(this.#watchTimer);
    this.#watchTimer = setTimeout(() => {
      void this.refresh()
        .then(() => this.embedPending())
        .catch(() => undefined);
    }, 1_500);
    this.#watchTimer.unref?.();
  };

  #watchDir(dir: string, recursive: boolean): void {
    try {
      const watcher = watch(dir, { recursive, persistent: false }, this.#changed);
      watcher.on("error", () => watcher.close());
      this.#watchers.push(watcher);
    } catch {
      // Not watchable (gone, or out of watches): searches still refresh themselves.
    }
  }

  /** Linux watches per directory; a recursive watch there would also walk dependency folders. */
  #watchDirs(): void {
    if (
      !this.#watching ||
      this.#closed ||
      process.platform === "win32" ||
      process.platform === "darwin"
    ) {
      return;
    }
    const dirs = new Set<string>(["", ".git"]);
    for (const path of this.#files.keys()) {
      const at = path.lastIndexOf("/");
      dirs.add(at < 0 ? "" : path.slice(0, at));
    }
    for (const dir of dirs) {
      if (this.#watched.has(dir) || this.#watched.size >= 2_000) continue;
      this.#watched.add(dir);
      this.#watchDir(join(this.options.root, ...dir.split("/").filter(Boolean)), false);
    }
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#watchTimer);
    for (const watcher of this.#watchers) watcher.close();
    this.#watchers = [];
    this.#watched.clear();
    if (this.#saveTimer !== undefined) this.save();
  }

  // ---- searching ----

  /**
   * Hybrid ranking: BM25 over identifier-aware terms, cosine over the
   * vectors (when a model is in force and has covered sections), and
   * symbol-name hits, fused by reciprocal rank. Each ranking only has to
   * put the right section high, not agree on scales.
   */
  async search(
    query: string,
    options: { limit?: number; path?: string; signal?: AbortSignal } = {},
  ): Promise<SearchResult> {
    const limit = Math.min(Math.max(1, options.limit ?? 8), 30);
    const prefix = (options.path ?? "").replace(/\\/g, "/").replace(/^\.?\/+|\/+$/g, "");
    const inScope = (doc: IndexedChunk) =>
      prefix === "" || doc.path === prefix || doc.path.startsWith(`${prefix}/`);
    this.#bm25 ??= new Bm25(this.#docs as Bm25Doc[]);
    if (this.#fileBm25 === undefined) {
      const byFile = new Map<string, { terms: TermCounts; length: number }>();
      this.#fileChunks = new Map();
      this.#docs.forEach((doc, at) => {
        const whole = byFile.get(doc.path) ?? {
          terms: Object.create(null) as TermCounts,
          length: 0,
        };
        for (const [term, count] of Object.entries(doc.terms)) {
          whole.terms[term] = (whole.terms[term] ?? 0) + count;
        }
        whole.length += doc.length;
        byFile.set(doc.path, whole);
        const list = this.#fileChunks.get(doc.path) ?? [];
        list.push(at);
        this.#fileChunks.set(doc.path, list);
      });
      this.#fileNames = [...byFile.keys()];
      this.#fileBm25 = new Bm25([...byFile.values()]);
    }
    const lists: { weight: number; tag: string; ranked: number[] }[] = [];
    const fileLists: { weight: number; ranked: string[] }[] = [];
    const queryTerms = tokenize(query);
    const scopedFile = (path: string) =>
      prefix === "" || path === prefix || path.startsWith(`${prefix}/`);
    fileLists.push({
      weight: 1,
      ranked: [...this.#fileBm25.score(queryTerms).entries()]
        .map(([at, score]) => [this.#fileNames[at] as string, score] as const)
        .filter(([path]) => scopedFile(path))
        .sort((a, b) => b[1] - a[1])
        .slice(0, DEPTH)
        .map(([path]) => path),
    });
    // The file's own name: "feishu" means feishu.service.ts before a file that mentions it once.
    const wanted = new Set(queryTerms);
    const named = this.#fileNames
      .filter(scopedFile)
      .map((path) => {
        const parts = new Set(
          tokenize(path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "")),
        );
        let shared = 0;
        for (const part of parts) if (wanted.has(part)) shared += 1;
        return [path, shared] as const;
      })
      .filter(([, shared]) => shared > 0)
      .sort((a, b) => b[1] - a[1]);
    if (named.length > 0) fileLists.push({ weight: 0.5, ranked: named.map(([path]) => path) });

    const keyword = [...this.#bm25.score(queryTerms).entries()]
      .filter(([doc]) => inScope(this.#docs[doc] as IndexedChunk))
      .sort((a, b) => b[1] - a[1])
      .slice(0, DEPTH)
      .map(([doc]) => doc);
    lists.push({ weight: 1, tag: "k", ranked: keyword });

    const idents = [
      ...new Set((query.match(/[A-Za-z_$][\w$]{2,}/g) ?? []).map((w) => w.toLowerCase())),
    ];
    if (idents.length > 0) {
      const symbolScores: [number, number][] = [];
      this.#docs.forEach((doc, at) => {
        if (!inScope(doc) || doc.symbols.length === 0) return;
        let best = 0;
        for (const symbol of doc.symbols) {
          const name = symbol.toLowerCase();
          for (const ident of idents) {
            if (name === ident) best = Math.max(best, 3);
            else if (ident.length >= 4 && name.includes(ident)) best = Math.max(best, 2);
            else if (name.length >= 4 && ident.includes(name)) best = Math.max(best, 1);
          }
        }
        if (best > 0) symbolScores.push([at, best]);
      });
      symbolScores.sort((a, b) => b[1] - a[1]);
      lists.push({
        weight: 0.8,
        tag: "s",
        ranked: symbolScores.slice(0, DEPTH).map(([doc]) => doc),
      });
    }

    let mode: SearchResult["mode"] = "keywords";
    let note: string | undefined;
    let coverage = 0;
    const embedder = this.options.embedder?.();
    if (embedder !== undefined) {
      this.#useSpace(embedder);
      const covered = this.#docs.filter((doc) => this.#vectors.has(doc.hash)).length;
      coverage = this.#docs.length === 0 ? 0 : covered / this.#docs.length;
      if (covered > 0) {
        try {
          const [vector] = await embedder.embed([query], options.signal);
          if (vector !== undefined) {
            const scored: [number, number][] = [];
            this.#docs.forEach((doc, at) => {
              const other = this.#vectors.get(doc.hash);
              if (other !== undefined && other.length === vector.length && inScope(doc)) {
                scored.push([at, dot(vector, other)]);
              }
            });
            scored.sort((a, b) => b[1] - a[1]);
            lists.push({ weight: 1, tag: "v", ranked: scored.slice(0, DEPTH).map(([doc]) => doc) });
            mode = "hybrid";
          }
        } catch (error) {
          note = `the embedding model could not be reached (${(error as Error).message.slice(0, 120)}); ranked by keywords and symbols only`;
        }
      }
      if (coverage < 1) void this.embedPending();
    }

    const fused = new Map<number, { score: number; via: Set<string> }>();
    for (const { weight, tag, ranked } of lists) {
      ranked.forEach((doc, rank) => {
        const entry = fused.get(doc) ?? { score: 0, via: new Set<string>() };
        entry.score += weight / (RRF_K + rank + 1);
        entry.via.add(tag);
        fused.set(doc, entry);
      });
    }
    const fileScore = new Map<string, number>();
    for (const { weight, ranked } of fileLists) {
      ranked.forEach((path, rank) => {
        fileScore.set(path, (fileScore.get(path) ?? 0) + weight / (RRF_K + rank + 1));
        // A file found only as a whole still offers its first section.
        const first = this.#fileChunks.get(path)?.[0];
        if (
          first !== undefined &&
          ![...(this.#fileChunks.get(path) ?? [])].some((at) => fused.has(at))
        ) {
          fused.set(first, { score: 0, via: new Set(["k"]) });
        }
      });
    }
    for (const [doc, entry] of fused) {
      const path = (this.#docs[doc] as IndexedChunk).path;
      entry.score = (entry.score + (fileScore.get(path) ?? 0)) * weightOf(path);
    }
    const perFile = new Map<string, number>();
    const hits: SearchHit[] = [];
    for (const [doc, entry] of [...fused.entries()].sort((a, b) => b[1].score - a[1].score)) {
      const chunk = this.#docs[doc] as IndexedChunk;
      const seen = perFile.get(chunk.path) ?? 0;
      // Two sections of one file at most: the rest of the answer goes to other places.
      if (seen >= 2) continue;
      perFile.set(chunk.path, seen + 1);
      hits.push({
        path: chunk.path,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        symbols: chunk.symbols,
        score: entry.score,
        via: ["k", "v", "s"].filter((tag) => entry.via.has(tag)).join(""),
      });
      if (hits.length >= limit) break;
    }
    if (this.#truncated) {
      note = `${note === undefined ? "" : `${note}; `}the project has more files than the index takes, so some are not searched`;
    }
    return { hits, mode, coverage, ...(note === undefined ? {} : { note }) };
  }
}
