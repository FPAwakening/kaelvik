import { describe, expect, it } from "vitest";
import { validate } from "./json-schema.js";
import { tokenValueProblem, validateEntry, validateIndex, validateManifest } from "./manifest.js";
import { MANIFEST_SCHEMA } from "./schema.js";

const good = {
  manifestVersion: 1,
  id: "kaelvik.hero-card",
  name: "英雄卡",
  version: "1.2.3",
  type: "hero-card",
  description: "首页卡片",
  author: { name: "Kaelvik" },
  engines: { kaelvik: ">=0.0.0" },
  permissions: ["ui.home-card"],
  entry: "hero.json",
  files: [
    { path: "hero.json", sha256: "a".repeat(64), size: 10 },
    { path: "art/a.webp", sha256: "b".repeat(64), size: 10 },
  ],
  signature: { algorithm: "ed25519", keyId: "k", value: "c".repeat(128) },
};

describe("validateManifest", () => {
  it("accepts a complete manifest", () => {
    expect(validateManifest(good, "0.0.0")).toEqual({ ok: true, value: good });
  });

  it("accepts a name and a description given per locale, and refuses malformed ones", () => {
    const localized = {
      ...good,
      name: { "zh-CN": "英雄卡", en: "Hero card" },
      description: { "zh-CN": "首页卡片", en: "The home card" },
    };
    expect(validateManifest(localized, "0.0.0")).toEqual({ ok: true, value: localized });
    expect(validateManifest({ ...good, name: { English: "x" } }).ok).toBe(false);
    expect(validateManifest({ ...good, name: { en: "" } }).ok).toBe(false);
    expect(validateManifest({ ...good, name: { en: "x".repeat(41) } }).ok).toBe(false);
    expect(validateManifest({ ...good, description: { en: 3 } }).ok).toBe(false);
  });

  it("names every missing or malformed field", () => {
    const result = validateManifest({ ...good, id: "Hero", version: "1", signature: undefined });
    expect(result.ok).toBe(false);
    const errors = result.ok ? [] : result.errors.join("\n");
    expect(errors).toMatch(/\$\.id: does not match/);
    expect(errors).toMatch(/\$\.version: does not match/);
    expect(errors).toMatch(/\$\.signature: must be object/);
  });

  it("refuses unknown fields, unknown types and permissions of another type", () => {
    expect(validateManifest({ ...good, script: "x.js" }).ok).toBe(false);
    expect(validateManifest({ ...good, type: "plugin" }).ok).toBe(false);
    const result = validateManifest({ ...good, permissions: ["ui.home-card", "agent.mcp"] });
    expect(result.ok ? "" : result.errors.join()).toMatch(/不能申请「agent.mcp」/);
  });

  it("refuses paths that climb out of the package or are absolute", () => {
    for (const path of ["../x.json", "/etc/passwd", "a/../../b", "a\\b", ".hidden", "C:/x"]) {
      const files = [{ path, sha256: "a".repeat(64), size: 1 }, ...good.files];
      expect(validateManifest({ ...good, files }).ok, path).toBe(false);
    }
  });

  it("accepts pre-rename engine ranges and returns the canonical engine name", () => {
    const legacy = { ...good, engines: { cirqua: ">=0.0.0" } };
    const checked = validateManifest(legacy, "1.4.0");
    expect(checked.ok).toBe(true);
    if (checked.ok) expect(checked.value.engines).toEqual({ kaelvik: ">=0.0.0" });
    expect(validateManifest({ ...good, engines: {} }).ok).toBe(false);
  });

  it("requires the entry among the files and a compatible desktop", () => {
    expect(validateManifest({ ...good, entry: "missing.json" }).ok).toBe(false);
    const result = validateManifest({ ...good, engines: { kaelvik: ">=2.0.0" } }, "1.4.0");
    expect(result.ok ? "" : result.errors.join()).toMatch(/需要 Kaelvik >=2.0.0/);
  });

  it("checks a dev build's engines floor against the release line it was cut after", () => {
    expect(validateManifest(good, "0.0.0-dev.63f4968").ok).toBe(true);
    expect(validateManifest(good, "1.4.0-dev.5+g63f4968").ok).toBe(true);
    const floor = { ...good, engines: { kaelvik: ">=1.4.0" } };
    expect(validateManifest(floor, "1.4.0-dev.5+g63f4968").ok).toBe(true);
    expect(validateManifest(floor, "1.3.9-dev.5+g63f4968").ok).toBe(false);
  });

  it("publishes a schema that validates itself as JSON", () => {
    expect(JSON.parse(JSON.stringify(MANIFEST_SCHEMA))).toEqual(MANIFEST_SCHEMA);
    expect(validate({ type: "object" }, MANIFEST_SCHEMA)).toEqual([]);
  });
});

describe("validateIndex", () => {
  it("accepts a listing and refuses duplicates", () => {
    const entry = {
      id: "kaelvik.hero-card",
      name: "英雄卡",
      type: "hero-card",
      version: "1.0.0",
      manifest: "extensions/kaelvik.hero-card/1.0.0/manifest.json",
      sha256: "a".repeat(64),
    };
    expect(validateIndex({ indexVersion: 1, name: "m", extensions: [entry] }).ok).toBe(true);
    expect(validateIndex({ indexVersion: 1, name: "m", extensions: [entry, entry] }).ok).toBe(
      false,
    );
    expect(validateIndex({ indexVersion: 2, name: "m", extensions: [] }).ok).toBe(false);
  });
});

describe("validateEntry", () => {
  const files = new Set(["hero.json", "art/a.webp"]);

  it("checks a hero card's artwork against the package", () => {
    const card = {
      title: "t",
      sub: "s",
      defaultArt: "a",
      artwork: [{ id: "a", label: "A", file: "art/a.webp" }],
    };
    expect(validateEntry("hero-card", JSON.stringify(card), files).ok).toBe(true);
    const missing = { ...card, artwork: [{ id: "b", label: "B", file: "art/b.webp" }] };
    expect(validateEntry("hero-card", JSON.stringify(missing), files).ok).toBe(false);
    expect(validateEntry("hero-card", "not json", files).ok).toBe(false);
  });

  it("lets a theme set only known design tokens, with plain values", () => {
    const theme = {
      accent: { colour: "#112233", ink: "#ffffff" },
      dark: { "--bg": "color-mix(in srgb, var(--accent) 3%, #0b0c0f)" },
    };
    expect(validateEntry("theme", JSON.stringify(theme), files).ok).toBe(true);
    expect(validateEntry("theme", JSON.stringify({ dark: { "--evil": "red" } }), files).ok).toBe(
      false,
    );
    expect(
      validateEntry("theme", JSON.stringify({ dark: { "--bg": "url(https://x/y.png)" } }), files)
        .ok,
    ).toBe(false);
    expect(validateEntry("theme", JSON.stringify({ script: "alert(1)" }), files).ok).toBe(false);
  });

  it("refuses CSS that could load resources or break out of the value", () => {
    expect(tokenValueProblem("#0b0c0f")).toBeUndefined();
    expect(tokenValueProblem('"Inter", "PingFang SC", sans-serif')).toBeUndefined();
    expect(tokenValueProblem("red; background: url(x)")).toBeDefined();
    expect(tokenValueProblem("image(x)")).toBeDefined();
    expect(tokenValueProblem("env(safe-area-inset-top)")).toBeDefined();
    expect(tokenValueProblem("var(x)")).toBeDefined();
    expect(tokenValueProblem("}</style>")).toBeDefined();
  });

  it("checks the reserved kinds' shapes", () => {
    expect(validateEntry("skill", "# Release\n1. Tag it.", files).ok).toBe(true);
    expect(validateEntry("mcp", JSON.stringify({ name: "fs", command: "npx fs" }), files).ok).toBe(
      true,
    );
    expect(validateEntry("sop", JSON.stringify({ procedures: [{ id: "x" }] }), files).ok).toBe(
      false,
    );
  });
});
