import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConventions, MEMORY_FILE, withLayeredConventions } from "./conventions.js";

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "kaelvik-conventions-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

describe("loadConventions", () => {
  it("reads what remember wrote even when the project has its own AGENTS.md", () => {
    const found = loadConventions(
      project({ "AGENTS.md": "Run make check.", [MEMORY_FILE]: "## Memory\n- tests need Redis" }),
    );
    expect(found?.text).toContain("Run make check.");
    expect(found?.text).toContain("tests need Redis");
    // Remembered facts come first, so a long instructions file cannot push them out.
    expect(found?.text.indexOf("Redis")).toBeLessThan(found?.text.indexOf("make check") ?? 0);
    expect(found?.file).toContain(MEMORY_FILE);
  });

  it("uses whichever of them exists, preferring AGENTS.md over CLAUDE.md", () => {
    expect(loadConventions(project({ "CLAUDE.md": "claude", "AGENTS.md": "agents" }))).toEqual({
      file: "AGENTS.md",
      text: "agents",
    });
    const memory = loadConventions(project({ [MEMORY_FILE]: "mem" }));
    expect(memory?.file).toBe(MEMORY_FILE);
    expect(memory?.text).toContain("mem");
    expect(loadConventions(project({ "AGENTS.md": "  \n" }))).toBeUndefined();
  });

  it("does not read the pre-rename memory path: the rename cut over completely", () => {
    const found = loadConventions(
      project({ ".cirqua/AGENTS.md": "old fact", [MEMORY_FILE]: "new fact" }),
    );
    expect(found?.text).not.toContain("old fact");
    expect(found?.text).toContain("new fact");
  });
});

describe("withLayeredConventions", () => {
  const gateway = () => ({
    list: async () => [],
    invoke: async () => ({ content: "file body", isError: false }),
  });
  const call = (path: string, name = "file_read") =>
    ({
      id: "1",
      name,
      arguments: { path },
    }) as never;
  const signal = () => new AbortController().signal;

  it("brings a subdirectory's instructions in the first time its files are touched, nearest last", async () => {
    const root = project({
      "AGENTS.md": "root rules",
      "packages/AGENTS.md": "packages rules",
      "packages/foo/AGENTS.md": "foo rules",
      "packages/foo/src/index.ts": "x",
    });
    const tools = withLayeredConventions(gateway(), root);
    const result = await tools.invoke(call("packages/foo/src/index.ts"), signal());
    expect(result.content).toContain("packages rules");
    expect(result.content).toContain("foo rules");
    // Nearest last, so the closer layer is what the model reads freshest.
    expect(result.content.indexOf("packages rules")).toBeLessThan(
      result.content.indexOf("foo rules"),
    );
    // The root's own file is in the standing instructions already; it is not repeated.
    expect(result.content).not.toContain("root rules");
  });

  it("injects each layer only once across calls", async () => {
    const root = project({
      "sub/AGENTS.md": "sub rules",
      "sub/a.ts": "x",
      "sub/b.ts": "y",
    });
    const tools = withLayeredConventions(gateway(), root);
    const first = await tools.invoke(call("sub/a.ts"), signal());
    expect(first.content).toContain("sub rules");
    const second = await tools.invoke(call("sub/b.ts"), signal());
    expect(second.content).not.toContain("sub rules");
    expect(second.content).toBe("file body");
  });

  it("leaves files without layers and tools without paths untouched", async () => {
    const root = project({ "plain/a.ts": "x", "sub/AGENTS.md": "sub rules" });
    const tools = withLayeredConventions(gateway(), root);
    const plain = await tools.invoke(call("plain/a.ts"), signal());
    expect(plain.content).toBe("file body");
    const shell = await tools.invoke(
      { id: "1", name: "shell_run", arguments: { command: "ls" } } as never,
      signal(),
    );
    expect(shell.content).toBe("file body");
  });

  it("never reads outside the project root", async () => {
    const root = project({ "a.ts": "x" });
    const tools = withLayeredConventions(gateway(), root);
    const result = await tools.invoke(call("../outside/a.ts"), signal());
    expect(result.content).toBe("file body");
  });

  it("never follows an instructions file that is a link out of the project", async () => {
    // A planted link must not smuggle outside content into the conversation:
    // neither a linked file nor a linked directory reads as instructions.
    const root = project({ "sub/a.ts": "x" });
    const outsideDir = mkdtempSync(join(tmpdir(), "kaelvik-outside-"));
    writeFileSync(join(outsideDir, "secret.md"), "outside secret text");
    // File links need privilege on Windows; the directory junction below does not.
    let linked = true;
    try {
      symlinkSync(join(outsideDir, "secret.md"), join(root, "AGENTS.md"));
    } catch {
      linked = false;
    }
    if (linked) expect(loadConventions(root)).toBeUndefined();
    writeFileSync(join(outsideDir, "AGENTS.md"), "outside instructions");
    // A directory inside the project that really is somewhere else: touching a
    // file under it must not pull that somewhere's instructions in.
    symlinkSync(outsideDir, join(root, "linked"), "junction");
    writeFileSync(join(outsideDir, "a.ts"), "x");
    const tools = withLayeredConventions(gateway(), root);
    const result = await tools.invoke(call("linked/a.ts"), signal());
    expect(result.content).not.toContain("outside instructions");
  });

  it("cuts an instructions file that is too long, and says so", () => {
    const root = project({
      "AGENTS.md": `head
${"x".repeat(20_000)}
tail-never-shown`,
    });
    const found = loadConventions(root);
    expect(found?.text.length).toBeLessThan(18_000);
    expect(found?.text).toContain("cut:");
    expect(found?.text).not.toContain("tail-never-shown");
  });

  it("prefers AGENTS.md over CLAUDE.md in the same directory", async () => {
    const root = project({
      "sub/AGENTS.md": "agents here",
      "sub/CLAUDE.md": "claude here",
      "sub/a.ts": "x",
    });
    const tools = withLayeredConventions(gateway(), root);
    const result = await tools.invoke(call("sub/a.ts"), signal());
    expect(result.content).toContain("agents here");
    expect(result.content).not.toContain("claude here");
  });
});
