import { describe, expect, it } from "vitest";
import {
  parseExtensionPolicy,
  parseGates,
  parseMarketSource,
  parseNetwork,
  parsePermissionPolicy,
  parseProcedures,
} from "./index.js";

const step = { title: "检查", tools: ["file_read"], prompt: "Read only." };

describe("parseProcedures", () => {
  it("accepts a well-formed list and drops fields it does not know", () => {
    const parsed = parseProcedures([
      { id: "release", title: "发布", steps: [{ ...step, extra: 1 }], note: "x" },
    ]);
    expect(parsed).toEqual([{ id: "release", title: "发布", steps: [step] }]);
  });

  it("says what is wrong instead of accepting a malformed list", () => {
    expect(parseProcedures({})).toMatch(/list/);
    expect(parseProcedures([{ id: "a", title: "A", steps: [] }])).toMatch(/at least one step/);
    expect(parseProcedures([{ id: "Bad Id", title: "A", steps: [step] }])).toMatch(/lowercase/);
    expect(
      parseProcedures([{ id: "a", title: "A", steps: [{ ...step, tools: ["format_disk"] }] }]),
    ).toMatch(/format_disk/);
    const twice = { id: "a", title: "A", steps: [step] };
    expect(parseProcedures([twice, twice])).toMatch(/twice/);
  });
});

describe("parseNetwork", () => {
  it("accepts host names, subdomain wildcards and ports, and drops repeats", () => {
    expect(
      parseNetwork({
        mode: "allowlist",
        allow: ["git.corp.example", "*.corp.example:8443", "git.corp.example"],
      }),
    ).toEqual({ mode: "allowlist", allow: ["git.corp.example", "*.corp.example:8443"] });
    expect(parseNetwork({ mode: "open", allow: [] })).toEqual({ mode: "open", allow: [] });
  });

  it("says what is wrong with anything else", () => {
    expect(parseNetwork({ mode: "sometimes", allow: [] })).toMatch(/mode/);
    expect(parseNetwork({ mode: "allowlist" })).toMatch(/list/);
    for (const bad of ["http://example.com", "Example.com", "*", "host:99999", "a b"]) {
      expect(parseNetwork({ mode: "allowlist", allow: [bad] })).toMatch(/not a valid/);
    }
  });
});

describe("parseGates", () => {
  it("accepts checks with or without a time limit", () => {
    expect(
      parseGates([
        { title: " tests ", command: "npm test" },
        { title: "lint", command: "npm run lint", timeoutSeconds: 90.7 },
      ]),
    ).toEqual([
      { title: "tests", command: "npm test" },
      { title: "lint", command: "npm run lint", timeoutSeconds: 90 },
    ]);
  });

  it("says what is wrong with anything else", () => {
    expect(parseGates("npm test")).toMatch(/list/);
    expect(parseGates([{ title: "no command" }])).toMatch(/title and a command/);
    expect(parseGates([{ title: "t", command: "c", timeoutSeconds: 0 }])).toMatch(/time limit/);
  });
});

describe("parseExtensionPolicy", () => {
  const key = "ab".repeat(32);

  it("accepts the market switch, a mirror and the kinds allowed", () => {
    expect(
      parseExtensionPolicy({
        disabled: false,
        sources: [
          {
            id: "intranet",
            name: "内网镜像",
            url: "https://mirror.corp/market/index.json",
            keys: { corp: key.toUpperCase() },
          },
        ],
        types: ["theme", "theme", "hero-card", "hook", "subagent", "mcp", "sop"],
      }),
    ).toEqual({
      sources: [
        {
          id: "intranet",
          name: "内网镜像",
          url: "https://mirror.corp/market/index.json",
          keys: { corp: key },
        },
      ],
      types: ["theme", "hero-card", "hook", "subagent", "mcp", "sop"],
    });
    expect(parseExtensionPolicy({ disabled: true })).toEqual({ disabled: true });
  });

  it("refuses unknown fields, kinds, schemes and keys", () => {
    expect(parseExtensionPolicy([])).toMatch(/object/);
    expect(parseExtensionPolicy({ allow: [] })).toMatch(/not an extension policy field/);
    expect(parseExtensionPolicy({ types: ["plugin"] })).toMatch(/must list only/);
    expect(parseExtensionPolicy({ disabled: "yes" })).toMatch(/true or false/);
    expect(parseMarketSource({ id: "a", name: "a", url: "ftp://x/index.json" })).toMatch(/https/);
    expect(parseMarketSource({ id: "a", name: "a", url: "https://u:p@x/index.json" })).toMatch(
      /password/,
    );
    expect(parseMarketSource({ id: "A b", name: "a", url: "https://x" })).toMatch(/lowercase/);
    expect(parseMarketSource({ id: "a", name: "a", url: "https://x", keys: { k: "12" } })).toMatch(
      /64 hexadecimal/,
    );
    expect(
      parseExtensionPolicy({
        sources: [
          { id: "a", name: "a", url: "https://x" },
          { id: "a", name: "b", url: "https://y" },
        ],
      }),
    ).toMatch(/twice/);
  });
});

describe("parsePermissionPolicy", () => {
  it("keeps well-formed rules and protected paths and drops empty parts", () => {
    expect(
      parsePermissionPolicy({
        rules: [{ effect: "deny", kind: "command", pattern: " git push --force ", note: "" }],
        protectedPaths: [{ pattern: "deploy/prod/", mode: "hidden", note: "生产配置" }],
        localAllow: true,
      }),
    ).toEqual({
      rules: [{ effect: "deny", kind: "command", pattern: "git push --force" }],
      protectedPaths: [{ pattern: "deploy/prod/", mode: "hidden", note: "生产配置" }],
    });
    expect(parsePermissionPolicy({ localAllow: false })).toEqual({ localAllow: false });
    expect(parsePermissionPolicy({})).toEqual({});
  });

  it("says what is wrong with a malformed one", () => {
    expect(parsePermissionPolicy([])).toMatch(/object/);
    expect(parsePermissionPolicy({ rules: [{ effect: "x", kind: "tool", pattern: "a" }] })).toMatch(
      /effect/,
    );
    expect(
      parsePermissionPolicy({ rules: [{ effect: "allow", kind: "tool", pattern: "a\nb" }] }),
    ).toMatch(/control/);
    expect(parsePermissionPolicy({ protectedPaths: [{ pattern: "./", mode: "hidden" }] })).toMatch(
      /name a path/,
    );
    expect(
      parsePermissionPolicy({
        rules: Array.from({ length: 201 }, () => ({ effect: "deny", kind: "tool", pattern: "x" })),
      }),
    ).toMatch(/at most 200/);
  });
});
