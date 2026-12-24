import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { McpClient } from "@kaelvik/agent-runtime";
import { buildMarket, generateSigningKey } from "@kaelvik/extensions";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PolicyInfo } from "../shared.js";
import type { Conversation } from "./context.js";
import { Market } from "./market.js";
import { marketGuard, referenceMetadata } from "./market-runtime.js";

const personal: PolicyInfo = {
  version: 0,
  signed: false,
  procedures: [],
  network: { mode: "allowlist", allow: [], state: "advisory" },
  gates: [],
  standards: "",
  repository: "",
  managed: false,
};

const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function signedMarket() {
  const dir = await mkdtemp(join(tmpdir(), "kaelvik-runtime-"));
  dirs.push(dir);
  const sourceDir = join(dir, "source");
  await mkdir(sourceDir);
  await writeFile(
    join(sourceDir, "extension.json"),
    JSON.stringify({
      id: "test.runtime-hook",
      version: "1.0.0",
      type: "hook",
      name: "Hook",
      description: "Refuse shell calls",
      author: { name: "Tester" },
      engines: { kaelvik: ">=0.0.0" },
      permissions: ["agent.hook"],
      entry: "hook.json",
    }),
  );
  await writeFile(
    join(sourceDir, "hook.json"),
    JSON.stringify({
      event: "before_tool",
      tools: ["shell_run"],
      effect: "deny",
      reason: "A test veto",
    }),
  );
  const key = generateSigningKey();
  const out = join(dir, "out");
  await buildMarket({
    packages: [sourceDir],
    out,
    name: "Local",
    key: { id: "test", privateKey: key.privateKey },
  });
  const source = {
    id: "local",
    name: "Local",
    url: pathToFileURL(join(out, "index.json")).href,
    keys: { test: key.publicKey },
  };
  vi.stubEnv("KAELVIK_MARKET_SOURCES", JSON.stringify([source]));
  const data = join(dir, "data");
  const create = () =>
    new Market({
      dir: data,
      appVersion: "0.1.1",
      auditor: () => ({ recordExtension: async () => {} }),
    });
  const market = create();
  const item = (await market.catalog()).items[0];
  if (!item) throw new Error("Fixture package was not listed");
  expect(await market.install(source.id, item.id, item.sha256)).toHaveProperty("state");
  return { source, market, create, data };
}

describe("market runtime authorization", () => {
  it("returns only reference-compatible, core-permitted names from known running connectors", async () => {
    const client = (id: string, name: string, names: string[], running = true) =>
      ({
        spec: {
          id,
          name,
          command: "https://private.example/mcp",
          env: { TOKEN: "fixture-not-shared" },
        },
        running,
        tools: names.map((tool) => ({ name: tool, description: "not shared", parameters: {} })),
      }) as unknown as McpClient;
    const clients = [
      client("org-erp", "ERP", ["allowed", "denied", "a/b", "a:b"]),
      client("org-other", "Other", ["other"]),
      client("org-not-ready", "Stopped", ["hidden"], false),
    ];
    const result = await referenceMetadata(
      [
        { id: "org-erp", name: "ERP" },
        { id: "org-not-ready", name: "Stopped" },
        { id: "org-invalid\n", name: "Invalid" },
      ],
      clients,
      async (names) => names.filter((name) => name !== "mcp__ERP__denied"),
    );
    expect(result).toEqual([
      { name: "ERP", serverId: "org-erp", ready: true, tools: ["allowed"] },
      { name: "Stopped", serverId: "org-not-ready", ready: false, tools: [] },
    ]);
    expect(
      await referenceMetadata([{ id: "org-erp", name: "ERP" }], clients, async () => []),
    ).toEqual([]);
  });
  it("requires explicit signed organization sources and kinds for new runtime entry points", async () => {
    const { source, market } = await signedMarket();
    expect(await market.activeRuntime("hook", personal)).toHaveLength(1);
    const managed = { ...personal, managed: true };
    expect(await market.activeRuntime("hook", managed)).toEqual([]);
    const signed = { ...managed, signed: true };
    expect(await market.activeRuntime("hook", signed)).toEqual([]);
    const extensions = { sources: [source], types: ["hook"] as const };
    const allowed: PolicyInfo = {
      ...signed,
      extensions: { ...extensions, types: [...extensions.types] },
    };
    await market.applyPolicy(allowed);
    expect(await market.activeRuntime("hook", allowed)).toHaveLength(1);
    expect(await market.activeRuntime("hook", { ...allowed, degraded: true })).toEqual([]);
    expect(await market.activeRuntime("hook", personal)).toEqual([]);
    const mismatch: PolicyInfo = {
      ...allowed,
      extensions: { sources: [source], types: ["hook", "mcp"] },
    };
    // Even if this project allows a type, a different, currently loaded policy
    // must not provide the authorization to this project's conversation.
    expect(await market.activeRuntime("hook", mismatch)).toEqual([]);
    await market.applyPolicy({ ...allowed, extensions: { sources: [source], types: [] } });
    expect(await market.activeRuntime("hook", allowed)).toEqual([]);
    await market.applyPolicy(allowed);
    await market.setEnabled("test.runtime-hook", false);
    expect(await market.activeRuntime("hook", allowed)).toEqual([]);
  });
  it("combines authorized external refusals with signed market guards without granting tools", async () => {
    const { market } = await signedMarket();
    const conversation = {
      core: { recordExtension: async () => undefined },
    } as unknown as Conversation;
    const extension = vi.fn(async (tool: string) =>
      tool === "file_delete" ? "additional refusal" : undefined,
    );
    const guard = marketGuard(market, conversation, () => personal, undefined, extension);
    expect(await guard("file_read")).toBeUndefined();
    expect(await guard("file_delete")).toBe("additional refusal");
    expect(await guard("shell_run")).toBeTruthy();
    expect(extension.mock.calls).toEqual([["file_read"], ["file_delete"]]);
    const failed = marketGuard(
      market,
      conversation,
      () => personal,
      undefined,
      async () => {
        throw new Error("invalid additional guard");
      },
    );
    expect(await failed("file_read")).toBeTruthy();
  });

  it("keeps selections across market recreation, independent per project and session, corrupt fail-closed", async () => {
    const { market, create, data } = await signedMarket();
    const entry = { id: "test.mcp", digest: "a".repeat(64) };
    await market.saveRuntimeSelection("project-a", "session-a", "mcp", entry);
    await market.saveRuntimeSelection("project-a", "session-a", "sop", {
      id: "test.sop",
      digest: "b".repeat(64),
    });
    const restarted = create();
    expect(await restarted.runtimeSelection("project-a", "session-a", "mcp")).toEqual(entry);
    expect(await restarted.runtimeSelection("project-b", "session-a", "mcp")).toBeNull();
    expect(await restarted.runtimeSelection("project-a", "session-b", "mcp")).toBeNull();
    await restarted.saveRuntimeSelection("project-a", "session-a", "sop", null);
    expect(await restarted.runtimeSelection("project-a", "session-a", "mcp")).toEqual(entry);
    const folder = join(data, "runtime-selections");
    const files = await readdir(folder);
    expect(files).toHaveLength(1);
    await writeFile(join(folder, files[0] ?? ""), "broken");
    expect(await restarted.runtimeSelection("project-a", "session-a", "mcp")).toEqual({
      id: "",
      digest: "",
    });
    await restarted.saveRuntimeSelection("project-a", "session-a", "mcp", null);
    expect(await restarted.runtimeSelection("project-a", "session-a", "mcp")).toBeNull();
  });
});
