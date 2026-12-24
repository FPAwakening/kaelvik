import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildMarket, generateSigningKey } from "@kaelvik/extensions";
import { expect, it, vi } from "vitest";
import type { PolicyInfo } from "../shared.js";
import { Market } from "./market.js";

it("authorizes Horon only under the current matching project's rule, type and trust", async () => {
  const temp = resolve(tmpdir());
  const root = await mkdtemp(join(temp, "kaelvik-horon-test-"));
  try {
    const key = generateSigningKey();
    const out = join(root, "market");
    const pkg = resolve(
      import.meta.dirname,
      "../../../../scripts/market/packages/kaelvik.horon-context",
    );
    const index = await buildMarket({
      packages: [pkg],
      out,
      name: "Horon",
      key: { id: "test", privateKey: key.privateKey },
    });
    const entry = index.extensions[0];
    if (!entry) throw Error("Fixture");
    const source = {
      id: "local",
      name: "Fixture",
      url: pathToFileURL(join(out, "index.json")).href,
      keys: { test: key.publicKey },
    };
    vi.stubEnv("KAELVIK_MARKET_SOURCES", JSON.stringify([source]));
    const market = new Market({
      dir: join(root, "data"),
      appVersion: "0.0.0",
      auditor: () => ({ recordExtension: async () => {} }),
    });
    const personal: PolicyInfo = {
      version: 0,
      signed: false,
      managed: false,
      procedures: [],
      network: { mode: "allowlist", allow: [], state: "advisory" },
      gates: [],
      standards: "",
      repository: "",
    };
    expect(await market.activeHoron(() => personal)).toBeUndefined();
    expect(await market.install(source.id, entry.id, entry.sha256)).toHaveProperty("state");
    expect(await market.activeHoron(() => personal)).toHaveProperty("digest");
    let managed: PolicyInfo = {
      ...personal,
      signed: true,
      managed: true,
      extensions: { sources: [source], types: ["integration"] },
    };
    await market.applyPolicy(managed);
    expect(await market.activeHoron(() => managed)).toHaveProperty("digest");
    const original = await market.activeHoron(() => managed);
    expect(await market.activeHoron(() => ({ ...managed, degraded: true }))).toBeUndefined();
    expect(await market.activeHoron(() => undefined)).toBeUndefined();
    expect(await market.activeHoron(() => personal)).toBeUndefined();
    expect(
      await market.activeHoron(() => ({
        ...managed,
        extensions: { sources: [source], types: ["integration", "skill"] },
      })),
    ).toBeUndefined();
    expect(
      await market.activeHoron(() => ({
        ...managed,
        project: { key: "project", name: "Project", role: "none" },
      })),
    ).toBeUndefined();
    managed = { ...managed, extensions: { sources: [source], types: [] } };
    await market.applyPolicy(managed);
    expect(await market.activeHoron(() => managed)).toBeUndefined();
    managed = { ...managed, extensions: { sources: [source], types: ["integration"] } };
    await market.applyPolicy(managed);
    await market.setEnabled(entry.id, false);
    expect(await market.activeHoron(() => managed)).toBeUndefined();
    await market.setEnabled(entry.id, true);
    expect(await market.activeHoron(() => managed)).toHaveProperty("digest");
    expect((await market.activeHoron(() => managed))?.digest).not.toEqual(original?.digest);
  } finally {
    vi.unstubAllEnvs();
    if (dirname(root) === temp && basename(root).startsWith("kaelvik-horon-test-"))
      await rm(root, { recursive: true, force: true });
  }
});
