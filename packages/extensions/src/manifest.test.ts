import { describe, expect, it } from "vitest";
import { validate } from "./json-schema.js";
import { tokenValueProblem, validateEntry, validateIndex, validateManifest } from "./manifest.js";
import { evaluateMarketHook, type MarketHookEntry } from "./points.js";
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
  it("allows only the registered ID, permission and adapter pairing", () => {
    const h = {
      ...good,
      id: "kaelvik.horon-context",
      type: "integration",
      permissions: ["integration.horon-context"],
      entry: "integration.json",
      files: [{ path: "integration.json", sha256: "a".repeat(64), size: 20 }],
    };
    expect(validateManifest(h).ok).toBe(true);
    expect(validateManifest({ ...h, id: "someone.horon-context" }).ok).toBe(false);
    expect(validateManifest({ ...h, permissions: ["integration.magpie"] }).ok).toBe(false);
    expect(
      validateManifest({ ...h, permissions: ["integration.horon-context", "integration.magpie"] })
        .ok,
    ).toBe(false);
    const paths = new Set(["integration.json"]);
    expect(validateEntry("integration", '{"adapter":"horon-context"}', paths, h.id).ok).toBe(true);
    expect(validateEntry("integration", '{"adapter":"magpie"}', paths, h.id).ok).toBe(false);
    expect(
      validateEntry("integration", '{"adapter":"horon-context","command":"x"}', paths, h.id).ok,
    ).toBe(false);
    expect(validateEntry("integration", '{"adapter":"magpie"}', paths, "kaelvik.magpie").ok).toBe(
      true,
    );
  });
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

  it("accepts declarative runtime entries without executable configuration", () => {
    expect(validateEntry("skill", "# Release\n1. Tag it.", files).ok).toBe(true);
    expect(
      validateEntry("mcp", JSON.stringify({ serverId: "org-search", tools: ["look_up"] }), files)
        .ok,
    ).toBe(true);
    expect(validateEntry("sop", JSON.stringify({ procedureId: "fix-defect" }), files).ok).toBe(
      true,
    );
    expect(
      validateEntry(
        "hook",
        JSON.stringify({
          event: "before_tool",
          tools: ["file_write"],
          effect: "deny",
          reason: "Read only",
        }),
        files,
      ).ok,
    ).toBe(true);
    expect(
      validateEntry(
        "subagent",
        JSON.stringify({
          name: "investigate",
          description: "Project analyzer",
          instructions: "Cite lines",
          tools: ["file_read", "file_search"],
        }),
        files,
      ).ok,
    ).toBe(true);
  });

  it("cannot add commands, endpoints, wider workflow permissions, or writable roles", () => {
    const entries = [
      ["mcp", { name: "fs", command: "npx fs" }],
      ["mcp", { serverId: "ok", tools: ["search"], command: "npx fs" }],
      ["mcp", { serverId: "ok", tools: ["search"], url: "https://example.invalid" }],
      ["mcp", { serverId: "https://example.invalid", tools: ["search"] }],
      ["mcp", { serverId: "ok", tools: ["*"] }],
      ["mcp", { serverId: "ok", tools: ["search", "search"] }],
      ["sop", { procedureId: "fix-defect", tools: ["shell_run"] }],
      ["sop", { procedures: [{ id: "x" }] }],
      ["hook", { event: "before_tool", tools: ["shell_run"], effect: "allow", reason: "anything" }],
      ["hook", { event: "before_tool", tools: ["file_list"], effect: "deny", reason: " " }],
      ["hook", { event: "before_tool", tools: ["*"], effect: "deny", reason: "anything" }],
      [
        "hook",
        {
          event: "before_tool",
          tools: ["file_list"],
          effect: "deny",
          reason: "Rule",
          command: "echo 1",
        },
      ],
      [
        "subagent",
        { name: "a", description: "Analyze", instructions: "Read", tools: ["shell_run"] },
      ],
      [
        "subagent",
        {
          name: "a",
          description: "Analyze",
          instructions: "Read",
          tools: ["file_read"],
          writable: true,
        },
      ],
    ] as const;
    for (const [type, entry] of entries)
      expect(validateEntry(type, JSON.stringify(entry), files).ok).toBe(false);
    for (const property of ["__proto__", "constructor", "toString"]) {
      expect(validateEntry("sop", `{"procedureId":"fix-defect","${property}":{}}`, files).ok).toBe(
        false,
      );
      expect(
        validateEntry(
          "hook",
          `{"event":"before_tool","tools":["file_list"],"effect":"deny","reason":"Rule","${property}":{}}`,
          files,
        ).ok,
      ).toBe(false);
    }
  });

  it("makes a deterministic veto using only the canonical tool name", () => {
    const rule: MarketHookEntry = {
      event: "before_tool",
      tools: ["mcp", "file_delete"],
      effect: "deny",
      reason: "review",
    };
    expect(evaluateMarketHook(rule, { event: "before_tool", tool: "mcp__server__lookup" })).toBe(
      "deny",
    );
    expect(evaluateMarketHook(rule, { event: "before_tool", tool: "file_delete" })).toBe("deny");
    expect(evaluateMarketHook(rule, { event: "before_tool", tool: "file_read" })).toBe("pass");
  });
});
