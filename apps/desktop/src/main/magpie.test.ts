import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Magpie, profiles } from "./magpie.js";
import { Market } from "./market.js";
import { SettingsStore } from "./settings.js";

const options = {
  port: 3425,
  models: true,
  skills: false,
  instructions: false,
  mcp: false,
  auto: true,
};

describe("Magpie integration", () => {
  let root: string;
  let market: Market;
  let settings: SettingsStore;
  let integration: Magpie;
  let signed: boolean;
  const api = vi.fn(async (url: string) => {
    if (url.endsWith("/api/hello")) return Response.json({ name: "magpie", version: "1" });
    if (url.endsWith("/v1/models"))
      return Response.json({ data: [{ id: "group/one" }, { id: "test/chat" }] });
    throw Error("offline");
  });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kv-integration-"));
    vi.stubEnv("KAELVIK_MARKET_SOURCES", undefined);
    vi.stubGlobal("fetch", api);
    signed = false;
    settings = new SettingsStore(join(root, "settings.bin"), {
      available: () => true,
      seal: (text) => Buffer.from(text),
      open: (data) => data.toString(),
    });
    await settings.load({
      name: "Personal",
      apiKey: "local",
      contextTokens: 32000,
      model: "personal",
      baseUrl: "http://127.0.0.1:3333/v1",
    });
    market = new Market({ dir: root, appVersion: "0.1.0", auditor: () => undefined });
    integration = new Magpie({
      settings,
      market,
      changed: async () => {},
      signed: () => signed,
      status: () => undefined,
    });
    market.magpie = integration;
    const { items, problems } = await market.catalog();
    expect(problems).toHaveLength(1);
    const entry = items.find((i) => i.id === "kaelvik.magpie");
    expect(entry).toBeDefined();
    expect(await market.install("official", "kaelvik.magpie", entry?.sha256)).toHaveProperty(
      "state",
    );
    api.mockClear();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  it("loads only an approved model catalog, applies removals and redacts log contents", async () => {
    expect(await integration.run("sync", { ...options, port: "443/other" })).toHaveProperty(
      "error",
    );
    expect(api).not.toHaveBeenCalled();
    await integration.run("sync", options);
    expect(settings.integrated).toHaveLength(2);
    const selected = settings.integrated[0]?.id ?? "";
    await settings.assign("main", selected);
    expect(settings.profile("main")?.model).toBe("group/one");
    expect(settings.view().models.map((m) => m.model)).toEqual(["personal"]);
    api
      .mockResolvedValueOnce(Response.json({ name: "magpie", version: "2" }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "group/one" }] }));
    await integration.tick();
    expect(settings.integrated.map((m) => m.model)).toEqual(["group/one"]);
    expect(JSON.stringify((await market.state()).logs)).not.toMatch(/magpie-kaelvik|group\/one/);
    await market.applyPolicy({ signed: true, managed: true, extensions: { types: ["theme"] } });
    expect(settings.integrated).toEqual([]);
    expect(settings.profile("main")?.model).toEqual("personal");
    expect(await integration.run("sync", options)).toHaveProperty("error");
  });
  it("will not start an unauthorized router and removes a granted one even offline", async () => {
    signed = true;
    expect(await integration.run("sync", { ...options, mcp: true })).toHaveProperty("error");
    expect(integration.servers).toHaveLength(0);
    signed = false;
    await integration.run("sync", { ...options, mcp: true });
    expect(integration.servers[0]?.command).toBe("http://127.0.0.1:3425/mcp/magpie/hub");
    api.mockRejectedValueOnce(Error("sensitive diagnostic"));
    expect(await integration.run("sync", options)).toHaveProperty("error");
    expect(settings.magpie?.options.mcp).toBe(false);
    expect(integration.servers).toHaveLength(0);
    expect(JSON.stringify((await market.state()).logs)).not.toContain("sensitive diagnostic");
    await integration.tick();
    expect((await integration.view()).failure).toBeUndefined();
  });
  it("refuses changed package files before another request", async () => {
    await integration.run("sync", options);
    await writeFile(join(root, "packages", "kaelvik.magpie", "1.0.0", "integration.json"), "{}");
    api.mockClear();
    await integration.tick();
    expect(settings.integrated).toEqual([]);
    expect(api).not.toHaveBeenCalled();
    expect((await market.state()).installed[0]?.status).toBe("broken");
  });
  it("checks the gateway identity and validates the model metadata", async () => {
    api.mockResolvedValueOnce(Response.json({ name: "wrong", version: "1" }));
    expect(await integration.run("sync", options)).toHaveProperty("error");
    expect(settings.magpie).toBeUndefined();
    expect(
      profiles(3425, [
        { id: "x" },
        {
          id: "x",
          context_window: 50000,
          max_output_tokens: 2048,
          modalities: { input: ["text", "image"] },
        },
        { id: "invalid\nline" },
      ]),
    ).toMatchObject([{ model: "x", vision: true, contextTokens: 50000, maxOutputTokens: 2048 }]);
    expect(() => profiles(3425, {})).toThrow();
  });
});
