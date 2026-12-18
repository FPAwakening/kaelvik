import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  extractSymbols,
  indexableOf,
  indexPathFor,
  loadIndex,
  outline,
  rebuildIndex,
  scanIndexable,
  searchSymbols,
  withRepoIndex,
} from "./repo-index.js";

describe("extractSymbols", () => {
  it("reads C sharp declarations", () => {
    const cs = `using System;
namespace Erp.Inventory {
    public class StockService : IStockService {
        private readonly Repo _repo;
        public async Task<Stock> GetAsync(int id) {
            return null;
        }
        private void Recalculate() { }
    }
    public interface IStockService {
        Task<Stock> GetAsync(int id);
    }
}
`;
    const symbols = extractSymbols("a/StockService.cs", cs);
    const names = symbols.map((s) => `${s.kind}:${s.name}`);
    expect(names).toContain("type:StockService");
    expect(names).toContain("type:IStockService");
    expect(names).toContain("function:GetAsync");
    expect(symbols.find((s) => s.name === "StockService")?.line).toBe(3);
  });

  it("reads typescript declarations", () => {
    const ts = `export class Foo {}
export interface Bar { x: number }
export async function loadAll() {}
const helper = async (x: number) => x * 2;
export const MAX = 3;
`;
    const names = extractSymbols("b.ts", ts).map((s) => `${s.kind}:${s.name}`);
    expect(names).toEqual(["type:Foo", "type:Bar", "function:loadAll", "function:helper"]);
  });

  it("reads python, go and rust declarations", () => {
    expect(
      extractSymbols(
        "c.py",
        "class Animal:\n    def speak(self):\n        pass\ndef top():\n    pass\n",
      ).map((s) => s.name),
    ).toEqual(["Animal", "speak", "top"]);
    expect(
      extractSymbols(
        "d.go",
        "type Server struct {\n}\nfunc (s *Server) Serve() {\n}\nfunc main() {\n}\n",
      ).map((s) => s.name),
    ).toEqual(["Server", "Serve", "main"]);
    expect(
      extractSymbols("e.rs", "pub struct Config {}\npub fn build() {}\nfn private_one() {}\n").map(
        (s) => `${s.kind}:${s.name}`,
      ),
    ).toEqual(["type:Config", "function:build", "function:private_one"]);
  });

  it("caps pathological files instead of scanning forever", () => {
    const huge = `${"public class X {}\n".repeat(25_000)}`;
    const symbols = extractSymbols("big.cs", huge);
    expect(symbols.length).toBeLessThanOrEqual(500);
  });
});

describe("the incremental index", () => {
  const root = join(tmpdir(), `kaelvik-index-test-${process.pid}`);
  const store = join(root, "store", "index.json");
  const work = join(root, "work");

  const write = (rel: string, text: string) => {
    const absolute = join(work, ...rel.split("/"));
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, text);
  };

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("builds, increments and prunes", async () => {
    mkdirSync(work, { recursive: true });
    write("src/alpha.ts", "export class Alpha {}\nexport function alphaGo() {}\n");
    write("src/nested/beta.cs", "public class Beta {\n    public void Run() {\n    }\n}\n");
    write("node_modules/ignored.ts", "export class Ignored {}\n");
    write("README.md", "# not indexable\n");

    expect(scanIndexable(work)).toEqual(["src/alpha.ts", "src/nested/beta.cs"]);

    const first = await rebuildIndex(work, store);
    expect(first.parsed).toBe(2);
    expect(first.symbols).toBeGreaterThanOrEqual(3);

    // nothing changed: nothing re-parsed
    const second = await rebuildIndex(work, store);
    expect(second.parsed).toBe(0);

    // one file changes: only it is re-parsed; a deleted file is pruned
    write("src/alpha.ts", "export class AlphaRenamed {}\n");
    rmSync(join(work, "src/nested/beta.cs"));
    const third = await rebuildIndex(work, store);
    expect(third.parsed).toBe(1);
    expect(third.pruned).toBe(1);

    const index = loadIndex(store);
    const hits = searchSymbols(index, "alpharenamed");
    expect(hits.length).toBe(1);
    expect(hits[0]?.path).toBe("src/alpha.ts");
    expect(searchSymbols(index, "beta").length).toBe(0);
  });

  it("recovers from a corrupt store by rebuilding", async () => {
    mkdirSync(join(work, "corrupt"), { recursive: true });
    writeFileSync(store, "not json at all{");
    const result = await rebuildIndex(work, store);
    expect(result.files).toBeGreaterThan(0);
  });

  it("ranks types before functions and exact matches first", async () => {
    mkdirSync(work, { recursive: true });
    await rebuildIndex(work, store);
    const index = loadIndex(store);
    const hits = searchSymbols(index, "alpha");
    expect(hits[0]?.kind).toBe("type");
  });

  it("outlines within the character budget", async () => {
    await rebuildIndex(work, store);
    const index = loadIndex(store);
    const map = outline(index, 400);
    expect(map.length).toBeLessThanOrEqual(420);
    expect(map).toContain("src");
    expect(map).toContain("Alpha");
  });

  it("hashes the workspace into a per-repo store path", () => {
    const a = indexPathFor("/ud", "C:/repos/one");
    const b = indexPathFor("/ud", "C:/repos/two");
    expect(a).not.toBe(b);
    expect(a).toContain("repo-index");
  });
});

describe("an index bounded by the core's file list", () => {
  const root = mkdtempSync(join(tmpdir(), "kaelvik-index-core-"));
  const work = join(root, "work");
  const outside = join(root, "outside");
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const write = (dir: string, rel: string, text: string) => {
    const absolute = join(dir, ...rel.split("/"));
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, text);
  };
  const tools = {
    list: async () => [],
    invoke: async () => ({ content: "", isError: false }),
  };

  it("keeps the same extensions and skipped directories as the walk", () => {
    expect(
      indexableOf([
        "src/a.ts",
        "README.md",
        "node_modules/x/b.ts",
        ".hidden/c.ts",
        "deep/.git/d.ts",
        "lib/e.py",
      ]),
    ).toEqual(["lib/e.py", "src/a.ts"]);
  });

  it("shows nothing from files the core does not list, and never follows a link", async () => {
    write(work, "src/open.ts", "export class OpenThing {}\n");
    write(work, "conf/prod/secret.ts", "export class ProdSecretKeys {}\n");
    write(outside, "elsewhere.ts", "export class OutsideThing {}\n");
    if (process.platform !== "win32") {
      symlinkSync(join(outside, "elsewhere.ts"), join(work, "src", "linked.ts"));
    }
    const store = join(root, "store", "index.json");
    const listed: string[] = ["src/open.ts", "src/linked.ts"];
    const gateway = withRepoIndex(tools, {
      root: work,
      store,
      throttleMs: 0,
      listFiles: async () => ({ files: listed, truncated: false }),
    });
    const search = async (pattern: string) =>
      (
        await gateway.invoke(
          { id: "s", name: "symbol_search", arguments: { pattern } },
          new AbortController().signal,
        )
      ).content;
    expect(await search("OpenThing")).toContain("src/open.ts");
    // A protected or hidden file is not in the core's list, so not in the index.
    expect(await search("ProdSecretKeys")).toMatch(/^No symbol/);
    // A link is not read even if it shows up in the list.
    expect(await search("OutsideThing")).toMatch(/^No symbol/);
  });

  it("reads file contents through the supplied core reader, not the filesystem", async () => {
    const store = join(root, "store3", "index.json");
    let reads = 0;
    const gateway = withRepoIndex(tools, {
      root: work,
      store,
      throttleMs: 0,
      listFiles: async () => ({ files: ["virtual/only.ts"], truncated: false }),
      readFile: async (path) => {
        reads += 1;
        return path === "virtual/only.ts"
          ? { size: 33, mtimeMs: 10, text: "export class CoreMediated{}\n" }
          : undefined;
      },
    });
    const outcome = await gateway.invoke(
      { id: "s", name: "symbol_search", arguments: { pattern: "CoreMediated" } },
      new AbortController().signal,
    );
    expect(outcome.content).toContain("virtual/only.ts:1");
    expect(reads).toBeGreaterThan(0);
  });

  it("says so when the core cannot list the files", async () => {
    const gateway = withRepoIndex(tools, {
      root: work,
      store: join(root, "store2", "index.json"),
      throttleMs: 0,
      listFiles: async () => {
        throw new Error("no security core is open for this project");
      },
    });
    const outcome = await gateway.invoke(
      { id: "s", name: "repo_outline", arguments: {} },
      new AbortController().signal,
    );
    expect(outcome.isError).toBe(true);
    expect(outcome.content).toContain("no security core");
  });
});
