import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionPolicy } from "@kaelvik/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeSamplePackages } from "./fixtures.js";
import { type AuditEntry, defaultFetcher, ExtensionError, ExtensionManager } from "./manager.js";
import type { HeroCardContent, ThemeContent } from "./manifest.js";
import { buildMarket } from "./publish.js";
import { PERMISSIONS_BY_TYPE } from "./schema.js";
import { generateSigningKey, sha256Hex, signManifest } from "./signing.js";
import { resolveSources } from "./sources.js";

describe("installing from a market", () => {
  let root: string;
  let market: string;
  let audit: AuditEntry[];
  let policy: ExtensionPolicy | undefined;
  let manager: ExtensionManager;
  const key = generateSigningKey();
  let packages: { hero: string; theme: string };

  const sourceFor = (dir: string, keys: Record<string, string> = { test: key.publicKey }) => ({
    id: "test",
    name: "测试市场",
    url: pathToFileURL(join(dir, "index.json")).toString(),
    keys,
  });

  async function publishHero(
    version: string,
    out = market,
    signer = { id: "test", privateKey: key.privateKey },
    engines = { kaelvik: ">=0.0.0" },
  ) {
    const path = join(packages.hero, "extension.json");
    const source = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...source, version, engines }));
    await buildMarket({ packages: [packages.hero], out, name: "Test market", key: signer });
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kaelvik-market-"));
    packages = await writeSamplePackages(join(root, "src"));
    market = join(root, "market");
    await buildMarket({
      packages: [packages.hero, packages.theme],
      out: market,
      name: "测试市场",
      key: { id: "test", privateKey: key.privateKey },
    });
    audit = [];
    policy = undefined;
    manager = new ExtensionManager({
      dir: join(root, "data"),
      appVersion: "0.0.0",
      rules: () => resolveSources({ policy, environment: [sourceFor(market)] }),
      audit: (entry) => {
        audit.push(entry);
      },
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("lists what the market offers", async () => {
    const catalog = await manager.catalog();
    expect(catalog.problems).toEqual([]);
    expect(
      catalog.items.map((item) => [item.id, item.type, item.updatable, item.installed]),
    ).toEqual([
      ["kaelvik.theme-celadon", "theme", false, undefined],
      ["kaelvik.hero-card", "hero-card", false, undefined],
    ]);
    expect((await manager.details("test", "kaelvik.hero-card")).permissions).toEqual([
      "ui.home-card",
    ]);
  });

  it("re-verifies runtime declarations on activation and honors type, source and file revocation", async () => {
    const declarations = [
      ["mcp", { serverId: "configured", tools: ["search"] }],
      ["sop", { procedureId: "fix-defect" }],
      ["hook", { event: "before_tool", tools: ["file_delete"], effect: "deny", reason: "review" }],
      [
        "subagent",
        { name: "inspector", description: "Inspect", instructions: "Read", tools: ["file_read"] },
      ],
    ] as const;
    const sources = [];
    for (const [type, entry] of declarations) {
      const dir = join(root, "src", type);
      await mkdir(dir);
      await writeFile(
        join(dir, "extension.json"),
        JSON.stringify({
          id: `author.${type}`,
          name: type,
          version: "1.0.0",
          type,
          description: type,
          author: { name: "Test author" },
          engines: { kaelvik: ">=0.0.0" },
          permissions: PERMISSIONS_BY_TYPE[type],
          entry: "runtime.json",
        }),
      );
      await writeFile(join(dir, "runtime.json"), JSON.stringify(entry));
      sources.push(dir);
    }
    await buildMarket({
      packages: sources,
      out: market,
      name: "Runtime test market",
      key: { id: "test", privateKey: key.privateKey },
    });
    for (const [type, entry] of declarations) {
      const id = `author.${type}`;
      expect((await manager.install("test", id)).status).toBe("active");
      expect((await manager.active(type))[0]?.content).toEqual(entry);
      await manager.setEnabled(id, false);
      expect(await manager.active(type)).toEqual([]);
      await manager.setEnabled(id, true);
    }
    policy = { types: ["hook"] };
    for (const [type] of declarations) {
      expect(await manager.active(type)).toHaveLength(type === "hook" ? 1 : 0);
    }
    policy = { sources: [] };
    expect(await manager.active("hook")).toEqual([]);
    policy = undefined;
    const [beforeChange] = await manager.active("hook");
    await writeFile(join(root, "data", "packages", "author.hook", "1.0.0", "runtime.json"), "{}");
    expect(await manager.active("hook")).toEqual([]);
    await expect(beforeChange?.read("runtime.json")).rejects.toThrow(ExtensionError);
  });

  it("installs, disables, enables and uninstalls, writing each step to the audit log", async () => {
    const installed = await manager.install("test", "kaelvik.hero-card");
    expect(installed.status).toBe("active");
    const [card] = await manager.active<HeroCardContent>("hero-card");
    expect(card?.content.defaultArt).toBe("dot");
    expect((await card?.read("art/dot.png"))?.length).toBeGreaterThan(0);

    expect((await manager.setEnabled("kaelvik.hero-card", false)).status).toBe("disabled");
    expect(await manager.active("hero-card")).toEqual([]);
    expect((await manager.setEnabled("kaelvik.hero-card", true)).status).toBe("active");
    await manager.uninstall("kaelvik.hero-card");
    expect(await manager.installed()).toEqual([]);
    expect(audit.map((entry) => entry.action)).toEqual([
      "installed",
      "disabled",
      "enabled",
      "uninstalled",
    ]);
    expect(audit[0]?.detail).toMatch(/签名密钥 test/);
  });

  it("applies a theme's tokens only", async () => {
    await manager.install("test", "kaelvik.theme-celadon");
    const [theme] = await manager.active<ThemeContent>("theme");
    expect(theme?.content.accent).toEqual({ colour: "#3fb8a0", ink: "#04130f" });
  });

  it("refuses a package signed by a key the source does not trust, and records the refusal", async () => {
    manager = new ExtensionManager({
      dir: join(root, "data"),
      appVersion: "0.0.0",
      rules: () =>
        resolveSources({
          environment: [sourceFor(market, { test: generateSigningKey().publicKey })],
        }),
      audit: (entry) => {
        audit.push(entry);
      },
    });
    await expect(manager.install("test", "kaelvik.hero-card")).rejects.toThrow(/签名校验失败/);
    expect(audit).toMatchObject([{ action: "rejected", id: "kaelvik.hero-card" }]);
    expect(await manager.installed()).toEqual([]);
  });

  it("refuses a file that differs from what was signed", async () => {
    await writeFile(
      join(market, "extensions", "kaelvik.hero-card", "1.0.0", "art", "dot.png"),
      "tampered",
    );
    await expect(manager.install("test", "kaelvik.hero-card")).rejects.toThrow(
      /哈希与签名清单不一致/,
    );
    expect(await manager.installed()).toEqual([]);
  });

  it("refuses a manifest that differs from the index", async () => {
    const path = join(market, "extensions", "kaelvik.hero-card", "1.0.0", "manifest.json");
    await writeFile(path, (await readFile(path, "utf8")).replace("英雄卡", "英雄卡 "));
    await expect(manager.install("test", "kaelvik.hero-card")).rejects.toThrow(
      /哈希与市场索引不一致/,
    );
  });

  it("stops using an extension whose files change on disk after installation", async () => {
    await manager.install("test", "kaelvik.hero-card");
    await writeFile(
      join(root, "data", "packages", "kaelvik.hero-card", "1.0.0", "art", "dot.png"),
      "changed",
    );
    expect(await manager.active("hero-card")).toEqual([]);
    expect((await manager.installed())[0]?.status).toBe("broken");
    await expect(manager.read("kaelvik.hero-card", "art/dot.png")).rejects.toThrow(ExtensionError);
  });

  it("keeps a same-id listing from another source separate, even with the same signing key", async () => {
    const id = "kaelvik.hero-card";
    await manager.install("test", id);
    const other = join(root, "mirror");
    await publishHero("2.0.0", other);
    policy = { sources: [{ ...sourceFor(other), id: "mirror" }, sourceFor(market)] };
    const entries = (await manager.catalog()).items.filter((item) => item.id === id);
    expect(entries[0]?.source.id).toBe("mirror");
    expect(entries[0]?.installed).toBeUndefined();
    expect(entries[0]?.blocked).toBeTruthy();
    expect(entries[0]?.updatable).toBe(false);
    expect(entries[1]?.installed?.version).toBe("1.0.0");
    await expect(manager.install("mirror", id)).rejects.toThrow(ExtensionError);
    await expect(manager.update(id)).rejects.toThrow(ExtensionError);
    expect((await manager.installed())[0]).toMatchObject({
      version: "1.0.0",
      source: "test",
      status: "active",
    });
  });

  it("blocks removed sources and revoked or replaced keys on every use, including saved readers", async () => {
    const id = "kaelvik.hero-card";
    await manager.install("test", id);
    const [old] = await manager.active("hero-card");
    expect(old).toBeDefined();
    for (const sources of [
      [],
      [sourceFor(join(root, "another-market"))],
      [sourceFor(market, {})],
      [sourceFor(market, { test: generateSigningKey().publicKey })],
    ]) {
      policy = { sources };
      expect((await manager.installed())[0]?.status).toBe("blocked");
      expect(await manager.active("hero-card")).toEqual([]);
      await expect(manager.setEnabled(id, true)).rejects.toThrow(ExtensionError);
      await expect(manager.read(id, "hero.json")).rejects.toThrow(ExtensionError);
      await expect(old?.read("hero.json")).rejects.toThrow(ExtensionError);
      await expect(manager.update(id)).rejects.toThrow(ExtensionError);
    }
    policy = undefined;
    expect(await manager.active("hero-card")).toHaveLength(1);
  });

  it("rejects a changed listing until the new version has been reviewed", async () => {
    const id = "kaelvik.hero-card";
    const digest = async () => {
      const item = (await manager.catalog()).items.find((item) => item.id === id);
      if (!item) throw new Error("Missing listing");
      return item.sha256;
    };
    const first = await digest();
    await publishHero("1.1.0");
    await expect(manager.details("test", id, first)).rejects.toThrow(ExtensionError);
    await expect(manager.install("test", id, first)).rejects.toThrow(ExtensionError);
    expect(await manager.installed()).toEqual([]);
    const second = await digest();
    expect((await manager.install("test", id, second)).version).toBe("1.1.0");
    await publishHero("1.2.0");
    await expect(manager.update(id, second)).rejects.toThrow(ExtensionError);
    expect((await manager.installed())[0]?.version).toBe("1.1.0");
    expect((await manager.update(id, await digest())).version).toBe("1.2.0");
  });

  it("leaves the existing version intact when a policy changes during the download", async () => {
    const id = "kaelvik.hero-card";
    await manager.install("test", id);
    await publishHero("1.1.0");
    const updating = new ExtensionManager({
      dir: join(root, "data"),
      appVersion: "0.0.0",
      rules: () => resolveSources({ policy, environment: [sourceFor(market)] }),
      fetch: async (url, limit) => {
        const bytes = await defaultFetcher(url, limit);
        if (url.endsWith("/hero.json")) policy = { disabled: true };
        return bytes;
      },
    });
    await expect(updating.update(id)).rejects.toThrow(ExtensionError);
    policy = undefined;
    expect((await updating.installed())[0]).toMatchObject({ version: "1.0.0", status: "active" });
    expect(await readdir(join(root, "data", "packages", id))).toEqual(["1.0.0"]);
  });

  it("preserves valid v1 installations written before digest pinning", async () => {
    const id = "kaelvik.hero-card";
    await manager.install("test", id);
    const file = join(root, "data", "state.json");
    const state = JSON.parse(await readFile(file, "utf8"));
    delete state.installed[id].sourceUrlHash;
    delete state.installed[id].manifestHash;
    await writeFile(file, JSON.stringify(state));
    const migrated = new ExtensionManager({
      dir: join(root, "data"),
      appVersion: "0.0.0",
      rules: () => resolveSources({ policy, environment: [sourceFor(market)] }),
    });
    expect(await migrated.active("hero-card")).toHaveLength(1);
    policy = { sources: [] };
    expect(await migrated.active("hero-card")).toEqual([]);
  });

  it("does not switch publishers on update even when both keys are trusted by the source", async () => {
    const id = "kaelvik.hero-card";
    await manager.install("test", id);
    const other = generateSigningKey();
    policy = { sources: [sourceFor(market, { test: key.publicKey, other: other.publicKey })] };
    await publishHero("2.0.0", market, { id: "other", privateKey: other.privateKey });
    await expect(manager.update(id)).rejects.toThrow(ExtensionError);
    expect((await manager.installed())[0]).toMatchObject({ version: "1.0.0", status: "active" });
  });

  it("only moves forward except for a verified one-step offline rollback after restart", async () => {
    const id = "kaelvik.hero-card";
    await manager.install("test", id);
    await expect(manager.update(id)).rejects.toThrow(ExtensionError);
    await publishHero("0.9.0");
    await expect(manager.install("test", id)).rejects.toThrow(ExtensionError);
    for (const version of ["1.1.0", "1.2.0"]) {
      await publishHero(version);
      await manager.update(id);
    }
    const dir = join(root, "data", "packages", id);
    expect((await readdir(dir)).sort()).toEqual(["1.1.0", "1.2.0"]);
    await manager.setEnabled(id, false);
    const restarted = new ExtensionManager({
      dir: join(root, "data"),
      appVersion: "0.0.0",
      rules: () => resolveSources({ policy, environment: [sourceFor(market)] }),
      fetch: async () => {
        throw new Error("Offline");
      },
      audit: (entry) => {
        audit.push(entry);
      },
    });
    expect((await restarted.installed())[0]?.previousVersion).toBe("1.1.0");
    policy = { sources: [] };
    await expect(restarted.rollback(id)).rejects.toThrow(ExtensionError);
    policy = undefined;
    const restored = await restarted.rollback(id);
    expect(restored).toMatchObject({ version: "1.1.0", enabled: false, status: "disabled" });
    expect(restored.previousVersion).toBeUndefined();
    expect(audit.at(-1)).toMatchObject({ action: "updated", version: "1.1.0" });
    expect(await readdir(dir)).toEqual(["1.1.0"]);
    await expect(restarted.rollback(id)).rejects.toThrow(ExtensionError);
    await restarted.setEnabled(id, true);
    expect(await restarted.active("hero-card")).toHaveLength(1);
  });

  it("does not commit an incomplete rollback or remove the working version", async () => {
    const id = "kaelvik.hero-card";
    await manager.install("test", id);
    await publishHero("1.1.0");
    await manager.update(id);
    await writeFile(join(root, "data", "packages", id, "1.0.0", "art", "dot.png"), "changed");
    await expect(manager.rollback(id)).rejects.toThrow(ExtensionError);
    expect(audit.at(-1)?.action).toBe("rejected");
    expect((await manager.installed())[0]).toMatchObject({ version: "1.1.0", status: "active" });
  });

  it("rechecks the host version on startup and before a rollback", async () => {
    const id = "kaelvik.hero-card";
    await publishHero("1.0.0", market, undefined, { kaelvik: "<1.0.0" });
    await manager.install("test", id);
    const newerDesktop = () =>
      new ExtensionManager({
        dir: join(root, "data"),
        appVersion: "2.0.0",
        rules: () => resolveSources({ environment: [sourceFor(market)] }),
      });
    expect(await newerDesktop().active("hero-card")).toEqual([]);
    await publishHero("1.1.0");
    await manager.update(id);
    const restarted = newerDesktop();
    await expect(restarted.rollback(id)).rejects.toThrow(ExtensionError);
    expect((await restarted.installed())[0]?.version).toBe("1.1.0");
  });

  it("authenticates the signed v1 engine spelling before normalization, even after restart", async () => {
    const id = "kaelvik.hero-card";
    const path = join(market, "extensions", id, "1.0.0", "manifest.json");
    const indexPath = join(market, "index.json");
    const index = JSON.parse(await readFile(indexPath, "utf8"));
    const manifest = JSON.parse(await readFile(path, "utf8"));
    const legacy = JSON.stringify(
      signManifest({ ...manifest, engines: { cirqua: ">=0.0.0" } }, "test", key.privateKey),
    );
    index.extensions.find((item: { id: string }) => item.id === id).sha256 = sha256Hex(legacy);
    await writeFile(path, legacy);
    await writeFile(indexPath, JSON.stringify(index));
    expect((await manager.details("test", id)).engines).toEqual({ kaelvik: ">=0.0.0" });
    expect((await manager.install("test", id)).status).toBe("active");
    const restarted = new ExtensionManager({
      dir: join(root, "data"),
      appVersion: "0.0.0",
      rules: () => resolveSources({ environment: [sourceFor(market)] }),
    });
    expect(await restarted.active("hero-card")).toHaveLength(1);
  });

  it("allows a personal market with an explicitly trusted key and blocks it on removal", async () => {
    const personal = new ExtensionManager({
      dir: join(root, "personal"),
      appVersion: "0.0.0",
      rules: (sources) => resolveSources({ policy, environment: [], personal: sources }),
    });
    const id = "kaelvik.hero-card";
    expect(await personal.setPersonalSources([sourceFor(market, {})])).toBeUndefined();
    await expect(personal.install("test", id)).rejects.toThrow(ExtensionError);
    expect(await personal.setPersonalSources([sourceFor(market)])).toBeUndefined();
    expect((await personal.install("test", id)).status).toBe("active");
    for (const restrictions of [{ disabled: true }, { sources: [] }]) {
      policy = restrictions;
      expect(await personal.setPersonalSources([])).toBeTruthy();
      expect(await personal.personalSources()).toHaveLength(1);
    }
    policy = undefined;
    expect(await personal.setPersonalSources([])).toBeUndefined();
    expect((await personal.installed())[0]?.status).toBe("blocked");
    expect(
      await personal.setPersonalSources([
        sourceFor(market, { "kaelvik-official-2026": key.publicKey }),
      ]),
    ).toBeTruthy();
  });

  it("updates to a newer version, keeping whether it was enabled", async () => {
    await manager.install("test", "kaelvik.hero-card");
    await manager.setEnabled("kaelvik.hero-card", false);
    const source = JSON.parse(await readFile(join(packages.hero, "extension.json"), "utf8"));
    await writeFile(
      join(packages.hero, "extension.json"),
      JSON.stringify({ ...source, version: "1.1.0" }),
    );
    await buildMarket({
      packages: [packages.hero, packages.theme],
      out: market,
      name: "测试市场",
      key: { id: "test", privateKey: key.privateKey },
    });
    const [item] = (await manager.catalog()).items.filter(
      (entry) => entry.id === "kaelvik.hero-card",
    );
    expect(item?.updatable).toBe(true);
    const updated = await manager.update("kaelvik.hero-card");
    expect([updated.version, updated.enabled, updated.status]).toEqual([
      "1.1.0",
      false,
      "disabled",
    ]);
    expect(audit.at(-1)).toMatchObject({ action: "updated", version: "1.1.0" });
  });

  it("follows the organization's policy", async () => {
    await manager.install("test", "kaelvik.hero-card");
    policy = { types: ["theme"] };
    expect((await manager.installed())[0]?.status).toBe("blocked");
    expect(await manager.active("hero-card")).toEqual([]);
    await expect(manager.install("test", "kaelvik.hero-card")).rejects.toThrow(/不允许这类扩展/);
    policy = { disabled: true };
    expect((await manager.catalog()).items).toEqual([]);
    await expect(manager.setEnabled("kaelvik.hero-card", true)).rejects.toThrow(/关闭扩展中心/);
    policy = undefined;
    expect((await manager.installed())[0]?.status).toBe("active");
  });

  it("writes its errors in the language the host sets, and zh-CN otherwise", async () => {
    policy = { disabled: true };
    const { setExtensionsLocale } = await import("./text.js");
    try {
      setExtensionsLocale("en");
      await expect(manager.install("test", "kaelvik.hero-card")).rejects.toThrow(
        /does not allow|turned the extension market off/,
      );
      setExtensionsLocale("zh-CN");
      await expect(manager.install("test", "kaelvik.hero-card")).rejects.toThrow(
        /组织策略已关闭扩展中心/,
      );
    } finally {
      setExtensionsLocale("zh-CN");
    }
    policy = undefined;
  });

  it("reports a source it cannot read without failing the others", async () => {
    manager = new ExtensionManager({
      dir: join(root, "data"),
      appVersion: "0.0.0",
      rules: () =>
        resolveSources({
          environment: [
            sourceFor(market),
            { id: "gone", name: "不存在", url: pathToFileURL(join(root, "none.json")).toString() },
          ],
        }),
    });
    const catalog = await manager.catalog();
    expect(catalog.items).toHaveLength(2);
    expect(catalog.problems.map((problem) => problem.source)).toEqual(["不存在"]);
  });

  it("keeps the person's sources and refuses malformed ones", async () => {
    expect(
      await manager.setPersonalSources([
        { id: "team", name: "团队", url: "https://team.example/index.json" },
      ]),
    ).toBeUndefined();
    expect(await manager.personalSources()).toHaveLength(1);
    const withMine = new ExtensionManager({
      dir: join(root, "data"),
      appVersion: "0.0.0",
      rules: (personal) => resolveSources({ personal }),
    });
    expect((await withMine.rules()).sources.map((source) => source.id)).toEqual([
      "official",
      "team",
    ]);
    expect(
      await manager.setPersonalSources([{ id: "team", name: "团队", url: "javascript:alert(1)" }]),
    ).toMatch(/https/);
    expect(
      await manager.setPersonalSources([
        { id: "official", name: "x", url: "https://x/index.json" },
      ]),
    ).toMatch(/重复/);
  });
});
