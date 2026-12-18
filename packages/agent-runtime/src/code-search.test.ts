import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ToolGateway } from "@kaelvik/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bm25, countTerms, stem, tokenize } from "./bm25.js";
import { chunkFile, searchable } from "./code-chunks.js";
import { CodeIndex, codeIndexPathFor, indexKeyFrom } from "./code-index.js";
import { closeCodeIndexes, withCodeSearch } from "./code-search.js";
import { CoreGateway } from "./core-gateway.js";
import { createOpenAiEmbedder, type Embedder } from "./embedding.js";

describe("tokenize", () => {
  it("splits identifiers, keeps them whole, stems and drops noise", () => {
    const tokens = tokenize("loadSessionHistory(user_id) HTTPServer parse2D the sessions");
    expect(tokens).toEqual(
      expect.arrayContaining([
        "load",
        "session",
        "history",
        "loadsessionhistory",
        "user",
        "id",
        "http",
        "server",
      ]),
    );
    expect(tokens).not.toContain("the");
    expect(stem("sessions")).toBe("session");
    expect(stem("policies")).toBe("policy");
    expect(stem("class")).toBe("class");
  });

  it("reads Chinese as bigrams", () => {
    expect(tokenize("会话切换")).toEqual(["会话", "话切", "切换"]);
    expect(tokenize("加密store")).toEqual(["加密", "store"]);
  });
});

describe("Bm25", () => {
  it("treats words like constructor and toString as plain words", () => {
    const text = "class Foo { constructor() { this.toString(); } hasOwnProperty() {} }";
    const terms = countTerms(tokenize(text));
    expect(terms.constructor).toBe(1);
    const scores = new Bm25([
      { terms, length: 5 },
      { terms: countTerms(tokenize("bar")), length: 1 },
    ]).score(tokenize("constructor"));
    expect(Number.isFinite(scores.get(0))).toBe(true);
  });

  it("ranks the document that uses the rare term most", () => {
    const docs = ["alpha beta beta", "alpha gamma", "alpha alpha alpha"].map((text) => {
      const terms = countTerms(tokenize(text));
      return { terms, length: tokenize(text).length };
    });
    const scores = new Bm25(docs).score(tokenize("beta"));
    expect([...scores.keys()]).toEqual([0]);
    const both = new Bm25(docs).score(tokenize("alpha gamma"));
    const best = [...both.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    expect(best).toBe(1);
  });
});

describe("chunkFile", () => {
  it("cuts at declarations and keeps the comment above with them", () => {
    const lines = [
      'import { x } from "y";',
      "",
      "/** Loads the history. */",
      "export function loadHistory() {",
      ...Array.from({ length: 10 }, (_, i) => `  step(${i});`),
      "}",
      "",
      "// Saves it again.",
      "export class Saver {",
      ...Array.from({ length: 10 }, (_, i) => `  field${i} = ${i};`),
      "}",
    ];
    const chunks = chunkFile("a.ts", lines.join("\n"));
    const saver = chunks.find((chunk) => chunk.symbols.includes("Saver"));
    expect(saver?.text.startsWith("// Saves it again.")).toBe(true);
    expect(chunks.find((chunk) => chunk.symbols.includes("loadHistory"))?.text).toContain(
      "/** Loads the history. */",
    );
    // Every line is covered, in order.
    expect(chunks[0]?.startLine).toBe(1);
    expect(chunks.at(-1)?.endLine).toBe(lines.length);
  });

  it("windows long bodies and cuts markdown at headings", () => {
    const long = [
      "fn big() {",
      ...Array.from({ length: 200 }, (_, i) => `    let v${i} = ${i};`),
      "}",
    ];
    const chunks = chunkFile("big.rs", long.join("\n"));
    expect(chunks.length).toBeGreaterThan(3);
    expect(
      Math.max(...chunks.map((chunk) => chunk.endLine - chunk.startLine + 1)),
    ).toBeLessThanOrEqual(60);
    const md = chunkFile(
      "README.md",
      `# Title\n${"intro\n".repeat(8)}## Install\n${"step\n".repeat(8)}\`\`\`\n# not a heading\n\`\`\`\n`,
    );
    expect(md.map((chunk) => chunk.text.split("\n")[0])).toEqual(["# Title", "## Install"]);
  });

  it("knows what it searches", () => {
    expect(searchable("src/a.ts")).toBe(true);
    expect(searchable("docs/x.md")).toBe(true);
    expect(searchable("pnpm-lock.yaml")).toBe(false);
    expect(searchable("dist/app.min.js")).toBe(false);
    expect(searchable("img/logo.png")).toBe(false);
  });
});

/** A stand-in embedding model: bag of concepts, where synonyms share a concept. */
const CONCEPTS: Record<string, string> = {
  login: "auth",
  signin: "auth",
  sign: "auth",
  authenticate: "auth",
  credential: "auth",
  password: "auth",
  retry: "retry",
  backoff: "retry",
  again: "retry",
  attempt: "retry",
  money: "price",
  price: "price",
  cost: "price",
  invoice: "price",
};
const DIMS = 64;
function fakeVector(text: string): number[] {
  const vector = new Array<number>(DIMS).fill(0);
  for (const token of tokenize(text)) {
    const concept = CONCEPTS[token];
    if (concept === undefined) continue;
    let h = 0;
    for (const ch of concept) h = (h * 31 + ch.charCodeAt(0)) % DIMS;
    vector[h] = (vector[h] ?? 0) + 1;
  }
  vector[DIMS - 1] = 0.01;
  return vector;
}
let embedRequests: { url: string; inputs: string[]; auth?: string }[] = [];
const fakeFetch = (async (url: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as { input: string[]; model: string };
  const headers = init.headers as Record<string, string>;
  embedRequests.push({
    url,
    inputs: body.input,
    ...(headers.authorization ? { auth: headers.authorization } : {}),
  });
  return new Response(
    JSON.stringify({
      data: body.input.map((text, index) => ({ index, embedding: fakeVector(text) })).reverse(),
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}) as unknown as typeof fetch;

function walk(root: string, dir = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(root, rel));
    else out.push(rel);
  }
  return out.sort();
}

let root: string;
let data: string;
let hidden: Set<string>;
const write = (path: string, text: string) => {
  mkdirSync(join(root, ...path.split("/").slice(0, -1)), { recursive: true });
  writeFileSync(join(root, ...path.split("/")), text);
};
const listFiles = async () => ({
  files: walk(root).filter((path) => !hidden.has(path)),
  truncated: false,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kaelvik-code-"));
  data = mkdtempSync(join(tmpdir(), "kaelvik-code-data-"));
  hidden = new Set();
  embedRequests = [];
  write(
    "src/auth.ts",
    "/** Checks a person's password and opens a session. */\nexport async function signIn(name: string, password: string) {\n  const user = await users.find(name);\n  return verify(user, password);\n}\n",
  );
  write(
    "src/http.ts",
    "/** Sends a request, trying again with exponential backoff. */\nexport async function sendWithBackoff(url: string) {\n  for (let attempt = 0; attempt < 5; attempt++) {\n    await sleep(2 ** attempt * 100);\n  }\n}\n",
  );
  write(
    "src/billing.rs",
    "/// Totals the invoice lines.\npub fn invoice_total(lines: &[Line]) -> u64 {\n    lines.iter().map(|l| l.cost).sum()\n}\n",
  );
  write("docs/guide.md", "# 使用指南\n\n会话切换时只读取最后一页历史，其余在后台补齐。\n");
});

afterEach(() => {
  closeCodeIndexes();
  rmSync(root, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

function embedder(model = "m1"): Embedder {
  return createOpenAiEmbedder({
    baseUrl: "https://embed.corp/v1",
    model,
    fetch: fakeFetch,
    headers: { authorization: "Bearer k" },
  });
}

describe("CodeIndex", () => {
  it("finds code by keywords and symbol names with no model at all", async () => {
    const index = new CodeIndex({ root, store: join(data, "i.bin"), listFiles });
    await index.refresh();
    const result = await index.search("sendWithBackoff");
    expect(result.mode).toBe("keywords");
    expect(result.hits[0]?.path).toBe("src/http.ts");
    expect(result.hits[0]?.via).toContain("s");
    expect((await index.search("会话切换 历史")).hits[0]?.path).toBe("docs/guide.md");
    expect(embedRequests).toHaveLength(0);
  });

  it("finds code by meaning once sections are embedded", async () => {
    const index = new CodeIndex({
      root,
      store: join(data, "i.bin"),
      listFiles,
      embedder: () => embedder(),
    });
    await index.refresh();
    // "login" appears nowhere in the code: only the vectors can connect it to signIn.
    expect((await index.search("login")).hits).toHaveLength(0);
    await index.embedPending();
    expect(index.vectors).toBe(index.sections);
    const result = await index.search("login");
    expect(result.mode).toBe("hybrid");
    expect(result.coverage).toBe(1);
    expect(result.hits[0]?.path).toBe("src/auth.ts");
    expect(result.hits[0]?.via).toBe("v");
    expect((await index.search("how much money is owed")).hits[0]?.path).toBe("src/billing.rs");
    // Sections are sent with their path, and every request goes to the configured endpoint.
    expect(
      embedRequests.every((request) => request.url === "https://embed.corp/v1/embeddings"),
    ).toBe(true);
    expect(embedRequests[0]?.inputs.some((input) => input.startsWith("src/auth.ts\n"))).toBe(true);
  });

  it("re-reads only changed files and drops vanished and newly hidden ones", async () => {
    const index = new CodeIndex({ root, store: join(data, "i.bin"), listFiles });
    expect((await index.refresh()).parsed).toBe(4);
    expect((await index.refresh()).parsed).toBe(0);
    write("src/http.ts", "export function fetchQuota() {\n  return 1;\n}\n");
    const again = await index.refresh();
    expect(again.parsed).toBe(1);
    expect((await index.search("backoff")).hits.map((hit) => hit.path)).not.toContain(
      "src/http.ts",
    );
    expect((await index.search("fetchQuota")).hits[0]?.path).toBe("src/http.ts");
    hidden.add("src/billing.rs");
    expect((await index.refresh()).pruned).toBe(1);
    expect((await index.search("invoice total")).hits.map((hit) => hit.path)).not.toContain(
      "src/billing.rs",
    );
  });

  it("never carries a symbolic link's target into the embedding model", async () => {
    // A link planted inside the project points outside it; the local keyword
    // index is the project's own business, but nothing of the target may be
    // sent to the embedding endpoint.
    const outside = join(data, "outside-secret.ts");
    writeFileSync(outside, "export const outsideSecretToken = 'do-not-embed-this';\n");
    const { symlinkSync } = await import("node:fs");
    try {
      symlinkSync(outside, join(root, "src", "linked.ts"));
    } catch {
      console.log("cannot create symlinks here; the link-confinement test did not run");
      return;
    }
    const index = new CodeIndex({
      root,
      store: join(data, "i.bin"),
      listFiles,
      embedder: () => embedder(),
    });
    await index.refresh();
    embedRequests = [];
    await index.embedPending();
    const sent = embedRequests.flatMap((request) => request.inputs).join("\n");
    expect(sent).not.toContain("do-not-embed-this");
    expect(sent).not.toContain("src/linked.ts");
  });

  it("keeps vectors of unchanged sections and starts over when the model changes", async () => {
    let model = "m1";
    const index = new CodeIndex({
      root,
      store: join(data, "i.bin"),
      listFiles,
      embedder: () => embedder(model),
    });
    await index.refresh();
    await index.embedPending();
    const first = embedRequests.flatMap((request) => request.inputs).length;
    write("src/auth.ts", `${readFileSync(join(root, "src/auth.ts"), "utf8")}// touched\n`);
    await index.refresh();
    embedRequests = [];
    await index.embedPending();
    // Only the changed file's section went out again.
    expect(embedRequests.flatMap((request) => request.inputs)).toHaveLength(1);
    model = "m2";
    embedRequests = [];
    await index.search("login");
    await index.embedPending();
    expect(embedRequests.flatMap((request) => request.inputs).length).toBeGreaterThanOrEqual(first);
  });

  it("stores the index encrypted, reopens it with the key and rebuilds without it", async () => {
    const key = indexKeyFrom(randomBytes(32).toString("hex"));
    const store = codeIndexPathFor(data, root);
    const index = new CodeIndex({ root, store, key, listFiles, embedder: () => embedder() });
    await index.refresh();
    await index.embedPending();
    index.save();
    const bytes = readFileSync(store);
    expect(bytes.subarray(0, 5).toString()).toBe("KVCI1");
    // Neither code nor identifiers are readable on disk.
    for (const plain of ["signIn", "invoice", "password", "会话"]) {
      expect(bytes.includes(Buffer.from(plain))).toBe(false);
    }
    const reopened = new CodeIndex({ root, store, key, listFiles, embedder: () => embedder() });
    expect(reopened.sections).toBe(index.sections);
    expect(reopened.vectors).toBe(index.vectors);
    embedRequests = [];
    expect((await reopened.refresh()).parsed).toBe(0);
    expect((await reopened.search("login")).hits[0]?.path).toBe("src/auth.ts");
    // Only the query itself was embedded.
    expect(embedRequests.flatMap((request) => request.inputs)).toEqual(["login"]);
    const wrong = new CodeIndex({ root, store, key: randomBytes(32), listFiles });
    expect(wrong.sections).toBe(0);
    const keyless = new CodeIndex({ root, store: join(data, "none.bin"), listFiles });
    await keyless.refresh();
    keyless.save();
    expect(() => readFileSync(join(data, "none.bin"))).toThrow();
  });

  it("keeps answering by keywords when the model fails", async () => {
    let up = true;
    const flaky: Embedder = {
      id: "flaky",
      destination: "embed.corp",
      async embed(texts) {
        if (!up) throw new Error("connection refused");
        return embedder().embed(texts);
      },
    };
    const index = new CodeIndex({
      root,
      store: join(data, "i.bin"),
      listFiles,
      embedder: () => flaky,
    });
    await index.refresh();
    await index.embedPending();
    up = false;
    const result = await index.search("sendWithBackoff");
    expect(result.mode).toBe("keywords");
    expect(result.note).toContain("could not be reached");
    expect(result.hits[0]?.path).toBe("src/http.ts");
  });
});

describe("codebase_search", () => {
  const base: ToolGateway = {
    list: async () => [],
    invoke: async () => ({ content: "base", isError: false }),
  };

  it("answers with ranked sections and their code, and records the search", async () => {
    const records: string[] = [];
    const tools = withCodeSearch(base, {
      root,
      store: join(data, "t.bin"),
      listFiles,
      watch: false,
      record: (what, detail) => records.push(`${what} | ${detail}`),
    });
    expect((await tools.list()).map((tool) => tool.name)).toEqual(["codebase_search"]);
    const signal = new AbortController().signal;
    const answer = await tools.invoke(
      { id: "1", name: "codebase_search", arguments: { query: "retry with backoff" } },
      signal,
    );
    expect(answer.isError).toBe(false);
    expect(answer.content).toContain("## 1. src/http.ts:1-");
    expect(answer.content).toContain("    2| export async function sendWithBackoff");
    expect(answer.content).toContain("no embedding model in use");
    expect(records.some((line) => line.startsWith("codebase_search: retry with backoff |"))).toBe(
      true,
    );
    const scoped = await tools.invoke(
      {
        id: "2",
        name: "codebase_search",
        arguments: { query: "function", path: "src/billing.rs" },
      },
      signal,
    );
    expect(scoped.content).not.toContain("src/http.ts");
    expect(
      (await tools.invoke({ id: "3", name: "codebase_search", arguments: {} }, signal)).isError,
    ).toBe(true);
    expect((await tools.invoke({ id: "4", name: "other", arguments: {} }, signal)).content).toBe(
      "base",
    );
  });
});

describe("the file set comes from the security core", () => {
  it("leaves out ignored, protected and hidden files exactly as file_search does", async () => {
    write(".gitignore", "generated/\n");
    write("generated/big.ts", "export function signInGenerated() {}\n");
    write(".env", "PASSWORD=hunter2\n");
    write("conf/prod/keys.ts", "export const signInKey = 'prod';\n");
    const core = new CoreGateway({
      binary: resolve(
        import.meta.dirname,
        "../../../target/debug",
        process.platform === "win32" ? "kaelvik-core.exe" : "kaelvik-core",
      ),
      workspace: root,
      auditLog: join(data, "audit.jsonl"),
      snapshots: join(data, "snapshots"),
      sessions: join(data, "sessions"),
      approve: async () => true,
    });
    try {
      await core.setRules({ project: { protected: [{ pattern: "conf/prod/", mode: "hidden" }] } });
      const index = new CodeIndex({
        root,
        store: join(data, "core.bin"),
        listFiles: () => core.indexFiles(),
        readFile: (path, known, maxBytes) => core.readIndexFile(path, known, maxBytes),
      });
      await index.refresh();
      const paths = (await index.search("signIn sign in password", { limit: 20 })).hits.map(
        (hit) => hit.path,
      );
      expect(paths).toContain("src/auth.ts");
      for (const unseen of ["generated/big.ts", ".env", "conf/prod/keys.ts"]) {
        expect(paths).not.toContain(unseen);
      }
    } finally {
      await core.close();
    }
  });
});
