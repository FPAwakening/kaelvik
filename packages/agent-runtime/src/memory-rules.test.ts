import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCall } from "@kaelvik/engine";
import { Redactor } from "@kaelvik/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withHooks } from "./hooks.js";
import {
  type MemoryRule,
  memoryGate,
  memoryVeto,
  parseMemoryRules,
  readMemoryRules,
  saveMemoryRules,
} from "./memory-rules.js";

const rule: MemoryRule = {
  id: "r-one",
  enabled: true,
  tool: "file_write",
  equals: "docs/note.txt",
  reason: "Private local explanation",
};
const signal = new AbortController().signal;
const call = (name: string, args: ToolCall["arguments"]): ToolCall => ({
  id: "c",
  name,
  arguments: args,
});
describe("personal memory rules", () => {
  let base: string;
  let home: string;
  let workspace: string;
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "kaelvik-guard-"));
    home = join(base, "data");
    workspace = join(base, "project");
    await Promise.all([mkdir(home), mkdir(workspace)]);
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });
  it("ignores a workspace copy and preserves a confirmed revision across instances", async () => {
    await writeFile(join(workspace, "memory-guard.json"), "bad");
    const initial = await readMemoryRules(home, [workspace]);
    expect(initial.rules).toEqual([]);
    const saved = await saveMemoryRules(home, [workspace], initial.revision, [rule]);
    expect(await readMemoryRules(home, [workspace])).toEqual(saved);
    await expect(saveMemoryRules(home, [workspace], initial.revision, [])).rejects.toThrow("stale");
    const race = await Promise.allSettled([
      saveMemoryRules(home, [workspace], saved.revision, []),
      saveMemoryRules(home, [workspace], saved.revision, [{ ...rule, enabled: false }]),
    ]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
  it.each(["../outside", "/abs", "C:/data", "docs/../private", "x//a", "docs/"])(
    "rejects a nonportable path %s",
    (path) => {
      expect(() => parseMemoryRules([{ ...rule, equals: path }])).toThrow();
    },
  );
  it("rejects extra fields, duplicate IDs, excess rules and unsupported tools", () => {
    for (const bad of [
      [{ ...rule, extra: true }],
      [rule, rule],
      Array(65).fill(rule),
      [{ ...rule, tool: "unknown" }],
    ]) {
      expect(() => parseMemoryRules(bad)).toThrow();
    }
  });
  it("checks the selected tool and its whole argument without exposing the argument or local reason", async () => {
    let current = await saveMemoryRules(home, [workspace], "initial", [rule]);
    const invoke = vi.fn(async () => ({ isError: false, content: "ok" }));
    const record = vi.fn();
    const gw = withHooks(
      { list: async () => [], invoke },
      { cwd: workspace, hooks: [], record, memoryGuard: memoryGate(home, () => [workspace]) },
    );
    const request = call("file_write", { path: "./docs/note.txt", content: "private-value" });
    const no = await gw.invoke(request, signal);
    expect(no.isError).toBe(true);
    expect(no.content).toContain(rule.id);
    expect(invoke).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith("memory-guard", "deny r-one");
    expect(JSON.stringify([no, record.mock.calls])).not.toMatch(
      /private-value|Private local|note\.txt/,
    );
    expect((await gw.invoke(call("file_read", { path: "docs/note.txt" }), signal)).isError).toBe(
      false,
    );
    expect(
      (await gw.invoke(call("file_write", { path: "docs/note.txt.bak" }), signal)).isError,
    ).toBe(false);
    expect((await gw.invoke(call("file_write", {}), signal)).isError).toBe(true);
    current = await saveMemoryRules(home, [workspace], current.revision, [
      { ...rule, enabled: false },
    ]);
    expect((await gw.invoke(request, signal)).isError).toBe(false);
    await saveMemoryRules(home, [workspace], current.revision, []);
    expect((await gw.invoke(request, signal)).isError).toBe(false);
  });
  it("compares restored file and memory values privately, before command hooks", async () => {
    const redactor = new Redactor({ restore: true });
    const original = `sk-${"x9Y8".repeat(9)}`;
    const masked = redactor.mask(original).text;
    expect(masked).not.toBe(original);
    const shellRule: MemoryRule = { ...rule, id: "r-command", tool: "shell_run", equals: original };
    await saveMemoryRules(home, [workspace], "initial", [
      { ...rule, equals: original },
      { ...rule, id: "r-memory", tool: "remember", equals: original },
      shellRule,
    ]);
    const record = vi.fn();
    const invoke = vi.fn(async () => ({ isError: false, content: "ok" }));
    const gw = withHooks(
      { list: async () => [], invoke },
      {
        cwd: workspace,
        hooks: [{ event: "before_tool", match: "file_write", command: "exit 7" }],
        record,
        memoryGuard: memoryGate(home, () => [workspace], redactor),
      },
    );
    expect((await gw.invoke(call("file_write", { path: masked }), signal)).content).toContain(
      rule.id,
    );
    expect((await gw.invoke(call("remember", { text: masked }), signal)).content).toContain(
      "r-memory",
    );
    expect(record.mock.calls).toEqual([
      ["memory-guard", "deny r-one"],
      ["memory-guard", "deny r-memory"],
    ]);
    expect(invoke).not.toHaveBeenCalled();
    expect((await gw.invoke(call("shell_run", { command: masked }), signal)).isError).toBe(false);
    expect(invoke).toHaveBeenCalledWith(call("shell_run", { command: masked }), signal);
  });
  it("matches exact shell command and trimmed remember fact only", () => {
    expect(
      memoryVeto(
        [{ ...rule, tool: "shell_run", equals: "npm publish" }],
        call("shell_run", { command: "npm publish --dry-run" }),
        workspace,
      ),
    ).toBeUndefined();
    expect(
      memoryVeto(
        [{ ...rule, tool: "shell_run", equals: "npm publish" }],
        call("shell_run", { command: "npm publish" }),
        workspace,
      ),
    ).toEqual({ id: rule.id });
    expect(
      memoryVeto(
        [{ ...rule, tool: "remember", equals: "a fact" }],
        call("remember", { text: " a fact " }),
        workspace,
      ),
    ).toEqual({ id: rule.id });
  });
  it("pauses covered tools for bad data, hard links and overlapping writable roots", async () => {
    const file = join(home, "memory-guard.json");
    const req = call("file_write", { path: "demo" });
    const gate = memoryGate(home, () => [workspace]);
    await writeFile(file, "{");
    expect(await gate(req, workspace)).toEqual({});
    expect(await gate(call("file_read", {}), workspace)).toBeUndefined();
    await writeFile(file, JSON.stringify({ version: 1, scope: "user", rules: [] }));
    await link(file, join(workspace, "other"));
    expect(await gate(req, workspace)).toEqual({});
    await rm(join(workspace, "other"));
    expect(await gate(req, workspace)).toBeUndefined();
    expect(await memoryGate(home, () => [base])(req, workspace)).toEqual({});
    await expect(saveMemoryRules(home, [base], "initial", [])).rejects.toThrow("overlap");
  });
});
