import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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
    vi.stubEnv("XDG_CONFIG_HOME", join(root, "xdg"));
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
      home: root,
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
  it("routes through the assigned agent only and withdraws its model, skills and tools together", async () => {
    const dir = join(root, ".kaelvik", "magpie-agent");
    const creds = join(dir, "credentials");
    await mkdir(creds, { recursive: true });
    await mkdir(join(dir, "skills", "triage"), { recursive: true });
    await writeFile(join(dir, "skills", "triage", "SKILL.md"), "Read the assigned sample.");
    await writeFile(join(dir, "instructions.md"), "Use the assigned glossary.");
    const modelFile = join(creds, "model.json"),
      mcpFile = join(creds, "mcp.json");
    const model = {
      endpoint: "http://127.0.0.1:3425/v1",
      token: "fixture-model-key",
      model: "group/assigned",
      context: 65536,
      output: 8192,
      images: false,
    };
    await writeFile(modelFile, JSON.stringify(model));
    const router = {
      type: "http",
      url: "http://127.0.0.1:3425/mcp/magpie/hub/kaelvik",
      headers: { Authorization: "Bearer fixture-router-key" },
    };
    await writeFile(mcpFile, JSON.stringify({ mcpServers: { magpie: router } }));
    const consent = {
      ...options,
      agent: true,
      mcp: true,
      skills: true,
      instructions: true,
      auto: false,
    };
    const before = settings.profile("main")?.id ?? "";
    const view = await integration.run("sync", consent);
    expect(view).toMatchObject({
      models: ["group/assigned"],
      skills: ["triage"],
      instructions: true,
    });
    expect(JSON.stringify(view)).not.toMatch(/fixture-.*-key|assigned glossary/);
    const active = settings.profile("main");
    expect(active?.apiKey).toBe("");
    expect(settings.profile("summary")).toBe(active);
    expect(settings.byId(before)).toBeUndefined();
    expect(settings.backups("main")).toEqual([]);
    const server = integration.servers[0];
    expect(server?.command).toBe(router.url);
    expect(await server?.headers?.()).toEqual(router.headers);
    await integration.run("sync", consent);
    expect(await server?.headers?.()).toEqual(router.headers);
    expect(api).not.toHaveBeenCalled();
    api.mockResolvedValueOnce(Response.json({ ok: true }));
    const url = `${model.endpoint}/chat/completions`;
    await active?.transport?.(url, { method: "POST" });
    expect(api).toHaveBeenLastCalledWith(
      url,
      expect.objectContaining({ redirect: "error", method: "POST", headers: expect.any(Headers) }),
    );
    const init = api.mock.calls.at(-1) as unknown as [string, RequestInit];
    expect(new Headers(init[1].headers).get("authorization")).toBe("Bearer fixture-model-key");
    await writeFile(mcpFile, JSON.stringify({ mcpServers: {} }));
    await expect(server?.headers?.()).rejects.toThrow();
    await integration.reconcile();
    expect(integration.servers).toEqual([]);
    expect(settings.profile("main")?.model).toBe(model.model);
    await rm(modelFile);
    await expect(active?.transport?.(url, { method: "POST" })).rejects.toThrow();
    await integration.reconcile();
    expect(settings.integrated).toEqual([]);
    expect(settings.profile("main")).toBeUndefined();
    expect(settings.canAuto).toBe(false);
    expect(integration.skills).toEqual([]);
    expect(integration.instructions).toBe("");
    expect(api).toHaveBeenCalledTimes(1);
    await integration.run("disconnect");
    expect(settings.profile("main")?.id).toBe(before);
  });
  it("refuses another port or unscoped router without silently switching models", async () => {
    const creds = join(root, ".kaelvik", "magpie-agent", "credentials");
    await mkdir(creds, { recursive: true });
    const file = join(creds, "model.json");
    const entry = {
      model: "group/only",
      endpoint: "http://127.0.0.1:3426/v1",
      token: "fixture-key",
      images: false,
    };
    const consent = { ...options, agent: true, mcp: true, auto: false };
    await writeFile(file, JSON.stringify(entry));
    expect(await integration.run("sync", consent)).toHaveProperty("error");
    expect(settings.profile("main")).toBeUndefined();
    await writeFile(file, JSON.stringify({ ...entry, endpoint: "http://127.0.0.1:3425/v1" }));
    await writeFile(
      join(creds, "mcp.json"),
      JSON.stringify({ mcpServers: { magpie: { url: "http://127.0.0.1:3425/mcp/magpie/hub" } } }),
    );
    expect(await integration.run("sync", consent)).toHaveProperty("error");
    expect(integration.servers).toEqual([]);
    expect(await integration.run("sync", { ...consent, mcp: false })).toMatchObject({
      models: ["group/only"],
    });
    const active = settings.profile("main");
    signed = true;
    await expect(
      active?.transport?.("http://127.0.0.1:3425/v1/chat/completions", { method: "POST" }),
    ).rejects.toThrow();
    expect(api).not.toHaveBeenCalled();
    await integration.reconcile();
    expect(settings.integrated).toEqual([]);
  });
  it("reads assigned library links but not unassigned siblings or folders outside the library", async (ctx) => {
    const dir = join(root, ".kaelvik", "magpie-agent");
    const base = join(root, "xdg", "magpie", "library", "skills");
    await mkdir(join(dir, "credentials"), { recursive: true });
    await mkdir(join(dir, "skills"), { recursive: true });
    await writeFile(
      join(dir, "credentials", "model.json"),
      JSON.stringify({
        endpoint: "http://127.0.0.1:3425/v1",
        token: "fixture-token",
        model: "group/test",
        images: false,
      }),
    );
    for (const name of ["included", "not-assigned"]) {
      await mkdir(join(base, name), { recursive: true });
      await writeFile(join(base, name, "SKILL.md"), `Sample skill ${name}`);
    }
    const linkType = process.platform === "win32" ? "junction" : "dir";
    try {
      await symlink(join(base, "included"), join(dir, "skills", "included"), linkType);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM")
        return ctx.skip("Directory links unavailable on this host");
      throw error;
    }
    const consent = { ...options, agent: true, skills: true, auto: false };
    expect(await integration.run("sync", consent)).toMatchObject({ skills: ["included"] });
    const unrelated = join(root, "unassigned-folder");
    await mkdir(unrelated);
    await symlink(unrelated, join(dir, "skills", "wrong-folder"), linkType);
    expect(await integration.run("sync", consent)).toHaveProperty("error");
    expect(integration.skills).toEqual([]);
    expect(settings.profile("main")).toBeUndefined();
    expect(api).not.toHaveBeenCalled();
  });
  it("checks the gateway identity and validates the model metadata", async () => {
    expect(await integration.run("sync", { ...options, agent: "true" })).toHaveProperty("error");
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
