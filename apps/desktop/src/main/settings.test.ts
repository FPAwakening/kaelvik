import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PolicyDlp } from "@kaelvik/protocol";
import { describe, expect, it } from "vitest";
import {
  networkAllowFrom,
  resolveDlp,
  type Sealer,
  SettingsError,
  SettingsStore,
} from "./settings.js";

/** Stands in for the credential store: reversible, and visibly not plain text. */
const sealer: Sealer = {
  available: () => true,
  seal: (text) => Buffer.from(Buffer.from(text).toString("base64")),
  open: (data) => Buffer.from(data.toString(), "base64").toString(),
};
const file = () => join(mkdtempSync(join(tmpdir(), "kaelvik-settings-")), "settings.bin");
const fast = {
  name: "Fast",
  baseUrl: "https://a.example/v1/",
  model: "fast-1",
  apiKey: "key-fast",
  contextTokens: 32000,
};
const strong = {
  name: "Strong",
  baseUrl: "https://b.example/v1",
  model: "strong-1",
  apiKey: "key-strong",
  contextTokens: 200000,
};

describe("SettingsStore", () => {
  it("starts from the model in the environment the first time, and from what was saved afterwards", async () => {
    const path = file();
    const first = new SettingsStore(path, sealer);
    await first.load(fast);
    expect(first.profile("main")).toMatchObject({ model: "fast-1", apiKey: "key-fast" });
    await first.save({ models: [{ ...strong }], roles: { main: "new:0" } });

    const second = new SettingsStore(path, sealer);
    await second.load(fast);
    expect(second.view().models.map((model) => model.name)).toEqual(["Strong"]);
  });

  it("keeps an unsaved environment model identity across starts, without binding credentials or silently switching endpoints", async () => {
    const path = file();
    const first = new SettingsStore(path, sealer);
    await first.load(fast);
    const id = first.profile("main")?.id;
    expect(id).toBeTruthy();
    const reopened = new SettingsStore(path, sealer);
    await reopened.load({
      ...fast,
      baseUrl: fast.baseUrl.replace(/\/+$/, ""),
      name: "Different label",
      apiKey: "rotated",
    });
    expect(reopened.profile("main")?.id).toBe(id);
    expect(reopened.profile("main")?.apiKey).toBe("rotated");
    const changed = new SettingsStore(path, sealer);
    await changed.load({ ...fast, model: "other-model" });
    expect(changed.profile("main")?.id).not.toBe(id);
    await changed.load({ ...fast, baseUrl: strong.baseUrl });
    expect(changed.profile("main")?.id).not.toBe(id);
    await changed.load({ ...fast, protocol: "anthropic" });
    expect(changed.profile("main")?.id).not.toBe(id);
  });

  it("never shows keys to the interface and does not leave them readable on disk", async () => {
    const path = file();
    const store = new SettingsStore(path, sealer);
    await store.load();
    await store.save({ models: [fast], roles: {} });
    const view = store.view();
    expect(JSON.stringify(view)).not.toContain("key-fast");
    expect(view.models[0]).toMatchObject({
      name: "Fast",
      hasKey: true,
      baseUrl: "https://a.example/v1",
    });
    expect(readFileSync(path, "utf8")).not.toContain("key-fast");
  });

  it("keeps a stored key when a profile is saved again without one", async () => {
    const store = new SettingsStore(file(), sealer);
    await store.load();
    await store.save({ models: [fast], roles: {} });
    const id = store.view().models[0]?.id ?? "";
    await store.save({
      models: [{ ...fast, id, apiKey: "", name: "Renamed" }],
      roles: { main: id },
    });
    expect(store.profile("main")).toMatchObject({ name: "Renamed", apiKey: "key-fast" });
  });

  it("keeps a sensible reply limit per model and drops one that makes no sense", async () => {
    const store = new SettingsStore(file(), sealer);
    await store.load();
    await store.save({
      models: [
        { ...fast, maxOutputTokens: 32000.7 },
        { ...strong, maxOutputTokens: 12 },
      ],
      roles: {},
    });
    const [first, second] = store.view().models;
    expect(first?.maxOutputTokens).toBe(32000);
    expect(second).not.toHaveProperty("maxOutputTokens");
  });

  it("keeps the OpenAI Responses protocol choice through save and reload", async () => {
    const path = file();
    const store = new SettingsStore(path, sealer);
    await store.load();
    await store.save({ models: [{ ...fast, protocol: "openai-responses" }], roles: {} });
    expect(store.view().models[0]?.protocol).toBe("openai-responses");

    const again = new SettingsStore(path, sealer);
    await again.load();
    expect(again.profile("main")?.protocol).toBe("openai-responses");
  });

  it("gives each job its model, and the main one to a job that has none", async () => {
    const store = new SettingsStore(file(), sealer);
    await store.load();
    await store.save({ models: [strong, fast], roles: { main: "new:0", summary: "new:1" } });
    expect(store.profile("main")?.model).toBe("strong-1");
    expect(store.profile("summary")?.model).toBe("fast-1");

    const [first] = store.view().models;
    await store.save({
      models: [{ ...strong, id: first?.id ?? "", apiKey: "" }],
      roles: { main: first?.id ?? "" },
    });
    // The model that summarized is gone: the main one does it.
    expect(store.profile("summary")?.model).toBe("strong-1");

    await store.save({ models: [], roles: {} });
    expect(store.profile("main")).toBeUndefined();
  });

  it("switches the model for a job without touching anything else", async () => {
    const store = new SettingsStore(file(), sealer);
    await store.load();
    await store.save({ models: [strong, fast], roles: { main: "new:0" } });
    const second = store.view().models[1]?.id ?? "";
    await store.assign("main", second);
    expect(store.profile("main")).toMatchObject({ model: "fast-1", apiKey: "key-fast" });
    await store.assign("main", "no-such-id");
    expect(store.profile("main")?.model).toBe("fast-1");
  });

  it("refuses an incomplete profile and says which one", async () => {
    const store = new SettingsStore(file(), sealer);
    await store.load();
    await expect(store.save({ models: [{ ...fast, apiKey: "" }], roles: {} })).rejects.toThrow(
      /Fast.*API Key/,
    );
    await expect(
      store.save({ models: [{ ...fast, baseUrl: "a.example" }], roles: {} }),
    ).rejects.toThrow(SettingsError);
    await expect(store.save({ models: [{ ...fast, model: " " }], roles: {} })).rejects.toThrow(
      SettingsError,
    );
    expect(store.view().models).toEqual([]);
  });

  it("keeps external tool servers, hides their environment, and keeps it when saved again without one", async () => {
    const path = file();
    const store = new SettingsStore(path, sealer);
    await store.load();
    const server = {
      name: "files",
      commandLine: 'npx -y "@x/server files" C:/work',
      env: "TOKEN=abc123\nMODE = fast",
      enabled: true,
      dir: "",
      network: "",
    };
    await store.save({ models: [fast], roles: {}, mcp: [server] });
    expect(store.mcpServers()[0]).toMatchObject({
      command: "npx",
      args: ["-y", "@x/server files", "C:/work"],
      env: { TOKEN: "abc123", MODE: "fast" },
    });
    const [shown] = store.view().mcp;
    expect(shown).toMatchObject({
      commandLine: 'npx -y "@x/server files" C:/work',
      envKeys: ["TOKEN", "MODE"],
    });
    expect(JSON.stringify(store.view())).not.toContain("abc123");
    expect(readFileSync(path, "utf8")).not.toContain("abc123");

    const id = store.view().models[0]?.id ?? "";
    await store.save({
      models: [{ ...fast, id, apiKey: "" }],
      roles: {},
      mcp: [{ ...server, id: shown?.id ?? "", env: "", enabled: false }],
    });
    expect(store.mcpServers()[0]).toMatchObject({
      env: { TOKEN: "abc123", MODE: "fast" },
      enabled: false,
    });
    // Saving the models alone leaves the servers as they are.
    await store.assign("main", id);
    expect(store.mcpServers()).toHaveLength(1);

    const bad = (mcp: (typeof server)[]) =>
      store.save({ models: [{ ...fast, id, apiKey: "" }], roles: {}, mcp });
    await expect(bad([{ ...server, commandLine: " " }])).rejects.toThrow(/启动命令/);
    await expect(bad([server, server])).rejects.toThrow(/重复/);
    await expect(bad([{ ...server, env: "no equals sign" }])).rejects.toThrow(/名称=值/);
    await expect(bad([{ ...server, dir: "C:/other" }])).rejects.toThrow(/工作区内/);
    await expect(bad([{ ...server, dir: "../up" }])).rejects.toThrow(/工作区内/);
  });

  it("keeps the token caps through save and reload, and clears them on zero", async () => {
    const path = file();
    const store = new SettingsStore(path, sealer);
    await store.load();
    await store.save({
      models: [fast],
      roles: {},
      budgets: { sessionTokens: 50000, sessionCost: 2.5 },
    });
    expect(store.view().budgets).toEqual({
      sessionTokens: 50000,
      dailyTokens: 0,
      sessionCost: 2.5,
      dailyCost: 0,
    });

    const second = new SettingsStore(path, sealer);
    await second.load();
    expect(second.budgets?.sessionTokens).toBe(50000);
    expect(second.budgets?.sessionCost).toBe(2.5);
    // A save that says nothing about budgets keeps them.
    const id = second.view().models[0]?.id ?? "";
    await second.save({ models: [{ ...fast, id, apiKey: "" }], roles: { main: id } });
    expect(second.budgets?.sessionTokens).toBe(50000);
    // Zero clears.
    await second.save({
      models: [{ ...fast, id, apiKey: "" }],
      roles: { main: id },
      budgets: { sessionTokens: 0, sessionCost: 0 },
    });
    expect(second.budgets).toBeUndefined();
  });

  it("keeps the summoning key through save and reload, and disables it cleanly", async () => {
    const path = file();
    const store = new SettingsStore(path, sealer);
    await store.load();
    await store.save({
      models: [fast],
      roles: {},
      hotkey: { enabled: true, accelerator: "" },
    });
    // An empty chord gets the default.
    expect(store.hotkey).toEqual({ accelerator: "CommandOrControl+Alt+K" });
    expect(store.view().hotkey).toEqual({
      enabled: true,
      accelerator: "CommandOrControl+Alt+K",
    });

    const second = new SettingsStore(path, sealer);
    await second.load();
    expect(second.hotkey).toEqual({ accelerator: "CommandOrControl+Alt+K" });

    const id = second.view().models[0]?.id ?? "";
    await second.save({
      models: [{ ...fast, id, apiKey: "" }],
      roles: {},
      hotkey: { enabled: false, accelerator: "CommandOrControl+Alt+K" },
    });
    expect(second.hotkey).toBeUndefined();
    expect(second.view().hotkey.enabled).toBe(false);
    // A chord that names no key part is refused.
    await expect(
      second.save({
        models: [{ ...fast, id, apiKey: "" }],
        roles: {},
        hotkey: { enabled: true, accelerator: "just words" },
      }),
    ).rejects.toThrow();
  });

  it("lets overlapping saves land one after another on the shared .tmp file", async () => {
    const path = file();
    const store = new SettingsStore(path, sealer);
    await store.load();
    await Promise.all([
      store.save({ models: [fast], roles: { main: "new:0" } }),
      store.saveHotkey({ enabled: true, accelerator: "CommandOrControl+Alt+K" }),
    ]);
    const again = new SettingsStore(path, sealer);
    await again.load();
    expect(again.profile("main")).toMatchObject({ model: "fast-1" });
    expect(again.hotkey).toEqual({ accelerator: "CommandOrControl+Alt+K" });
  });

  it("keeps the personal network allowlist across saves and clears it on an empty list", async () => {
    const path = file();
    const store = new SettingsStore(path, sealer);
    await store.load();
    await store.save({ models: [fast], roles: {} });
    await store.saveNetworkAllow("intranet.corp.example\n*.svc.corp.example:8443");
    expect(store.networkAllow).toEqual(["intranet.corp.example", "*.svc.corp.example:8443"]);

    // An unrelated save must not drop it.
    await store.save({ models: [{ ...strong }], roles: { main: "new:0" } });
    expect(store.networkAllow).toEqual(["intranet.corp.example", "*.svc.corp.example:8443"]);

    // It survives sealing: a fresh store reads it back.
    const second = new SettingsStore(path, sealer);
    await second.load();
    expect(second.view().networkAllow).toBe("intranet.corp.example\n*.svc.corp.example:8443");

    // Clearing the text clears the stored list.
    await second.saveNetworkAllow("");
    expect(second.networkAllow).toEqual([]);
    expect(second.view().networkAllow).toBe("");
  });

  it("refuses a batch with a bad line and stores nothing", async () => {
    const store = new SettingsStore(file(), sealer);
    await store.load();
    await expect(store.saveNetworkAllow("good.example\nnot a host")).rejects.toBeInstanceOf(
      SettingsError,
    );
    expect(store.networkAllow).toEqual([]);
  });

  it("parses the one-per-line list as the core does", () => {
    expect(
      networkAllowFrom(
        "  INTRANET.corp.example  \n\n*.svc.corp.example:8443\nintranet.corp.example",
      ),
    ).toEqual(["intranet.corp.example", "*.svc.corp.example:8443"]);
    expect(networkAllowFrom("bad host")).toBe("bad host");
    expect(networkAllowFrom("host.example:99999")).toBe("host.example:99999");
    expect(networkAllowFrom("")).toEqual([]);
  });
});

describe("resolveDlp", () => {
  const mine = (domains: string[]) => ({
    scope: "full" as const,
    restore: true,
    rules: { domains },
  });
  const org = (combine: "only" | "merge" | "off", domains: string[]): PolicyDlp => ({
    scope: "full",
    restore: false,
    rules: { combine, domains },
  });

  it("feeds the organization's domains when it combines alone", () => {
    const mode = resolveDlp(org("only", ["corp.internal"]), mine(["dev.local"]));
    expect(mode.domains).toEqual(["corp.internal"]);
  });

  it("unions both sides' domains under merge", () => {
    const mode = resolveDlp(org("merge", ["corp.internal", "git.corp"]), mine(["dev.local"]));
    expect(mode.domains).toEqual(["corp.internal", "git.corp", "dev.local"]);
  });

  it("keeps only the person's domains when the organization's rules are off or absent", () => {
    expect(resolveDlp(org("off", ["corp.internal"]), mine(["dev.local"])).domains).toEqual([
      "dev.local",
    ]);
    expect(resolveDlp({ scope: "secrets", restore: true }, mine(["dev.local"])).domains).toEqual([
      "dev.local",
    ]);
  });

  it("leaves domains unset when neither side names any", () => {
    expect(resolveDlp(org("only", []), mine([])).domains).toBeUndefined();
  });
});
