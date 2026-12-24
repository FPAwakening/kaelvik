import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HOOK_EVENTS } from "@kaelvik/agent-runtime";
import { expect, test } from "vitest";
import { DEV_HOOK_EVENTS } from "../market-dev.js";
import { DevelopmentBench } from "./market-dev.js";

test("developer state and traces are window-local and policy changes revoke even an in-flight choice", async () => {
  let allowed = true;
  let finish: (path: string) => void = () => undefined;
  const bench = new DevelopmentBench({
    version: "1.0.0",
    allowed: async () => allowed,
    pick: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    save: async () => undefined,
  });
  expect((await bench.run("state")).enabled).toBe(false);
  expect((await bench.run("enable")).enabled).toBe(true);
  const next = bench.run("loadDir");
  await new Promise((resolve) => setTimeout(resolve, 0));
  allowed = false;
  expect(await bench.run("state")).toEqual({ allowed: false, enabled: false, logs: [] });
  finish("no such file");
  expect(await next).toEqual({ allowed: false, enabled: false, logs: [] });
  expect(await bench.run("enable")).toEqual({ allowed: false, enabled: false, logs: [] });
});

test("developer pack integrity, policy and unrecognized inputs fail closed", async () => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "market-dev-"));
  try {
    const path = join(root, "dev.json");
    await writeFile(path, '{"secret":"private content"}');
    const bench = new DevelopmentBench({
      version: "1.0.0",
      allowed: async () => true,
      pick: async () => path,
      save: async () => path,
    });
    expect((await bench.run("loadPack")).logs).toEqual([]);
    await bench.run("enable");
    const rejected = await bench.run("loadPack");
    expect(rejected.loaded).toBeUndefined();
    expect(rejected.logs[0]?.result).toBe("invalid");
    expect(JSON.stringify(rejected)).not.toContain("private content");
    expect(JSON.stringify(rejected)).not.toContain(path);
    const unsupported = await bench.run("simulate", "private input");
    expect(unsupported.logs[0]?.input).toBeUndefined();
    await bench.run("save");
    expect(await readFile(path, "utf8")).toBe('{"secret":"private content"}');
    expect((await bench.run("disable")).logs).toEqual([]);
  } finally {
    if (dirname(await realpath(root)) === temp) await rm(root, { recursive: true, force: true });
  }
});

test("all host event fixtures are safe and only before_tool can deny", async () => {
  expect(new Set(DEV_HOOK_EVENTS)).toEqual(new Set(HOOK_EVENTS));
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "market-dev-fixtures-"));
  try {
    await writeFile(
      join(root, "extension.json"),
      JSON.stringify({
        id: "sample.guard",
        name: "Guard",
        author: { name: "Sample" },
        version: "1.0.0",
        type: "hook",
        description: "Test",
        engines: { kaelvik: ">=0.0.0" },
        permissions: ["agent.hook"],
        entry: "hook.json",
      }),
    );
    await writeFile(
      join(root, "hook.json"),
      JSON.stringify({
        event: "before_tool",
        tools: ["file_delete"],
        effect: "deny",
        reason: "Synthetic",
      }),
    );
    const bench = new DevelopmentBench({
      version: "1.0.0",
      allowed: async () => true,
      pick: async () => root,
      save: async () => undefined,
    });
    await bench.run("enable");
    expect((await bench.run("loadDir")).loaded?.id).toBe("sample.guard");
    for (const event of DEV_HOOK_EVENTS) {
      const payload =
        event === "before_tool"
          ? { event, tool: "file_delete" }
          : event === "after_tool"
            ? { event, tool: "file_delete", isError: true }
            : { event };
      expect((await bench.run("simulate", payload)).logs[0]).toMatchObject({
        input: payload,
        result: event === "before_tool" ? "deny" : "noRule",
      });
    }
    const bad = await bench.run("simulate", { event: "prompt", prompt: "PRIVATE_FIXTURE" });
    expect(bad.logs[0]?.input).toBeUndefined();
    expect(JSON.stringify(bad)).not.toContain("PRIVATE_FIXTURE");
  } finally {
    if (dirname(await realpath(root)) === temp) await rm(root, { force: true, recursive: true });
  }
});
