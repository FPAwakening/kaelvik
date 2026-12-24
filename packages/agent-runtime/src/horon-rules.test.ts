import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { evaluateHoronRules, readHoronRules } from "./horon-rules.js";

function fixture() {
  return {
    concepts: [
      [1, "\u4e0a\u6e38 \u{1f680}", "sensor", 1, "permanent", null, null],
      [2, "off", "sensor", 0, "permanent", null, null],
      [3, "gate", "guard", 0, null, "AND", null],
      [4, "alt", "logic", 0, null, "OR", null],
      [5, "blocked", "guard", 0, null, "AND", null],
      [6, "permitted", "guard", 0, null, "OR", null],
      [7, "inhibited", "guard", 0, null, "OR", null],
    ],
    sensor_hooks: [],
    tool_guards: [
      [10, 3, "file_write", null, "2026-01-01", null],
      [11, 5, "file_write", null, "2026-01-01", "kaelvik"],
      [12, 6, "shell_run", "", "2026-01-01", null],
      [13, 7, "file_delete", null, "2026-01-01", null],
    ],
    compose_members: [
      [3, 1, 1],
      [4, 1, 1],
      [4, 2, 2],
      [5, 2, 1],
      [6, 4, 1],
      [7, 4, 1],
    ],
    inhibitions: [[7, 1, "2026-01-01"]],
    aliases: [['q\\"\u{1f642}', 1]],
  };
}
const version = (rules: Record<string, unknown>) =>
  createHash("sha256")
    .update(
      JSON.stringify(
        Object.fromEntries(
          Object.keys(rules)
            .sort()
            .map((k) => [k, rules[k]]),
        ),
      ),
    )
    .digest("hex");
const response = (rules: Record<string, unknown>) =>
  JSON.stringify({ version: version(rules), rules });

describe("Horon static rule snapshots", () => {
  it("matches upstream's canonical UTF-8 digest and evaluates immutable AND/OR and inhibition gates", () => {
    const rules = fixture();
    // Independently generated with Python's json.dumps(ensure_ascii=False, sort_keys=True, separators=...).
    expect(version(rules)).toBe("04f1c21297954103c7d6c8074443edd75c8475daae5efd951a51849ae5c753fe");
    const raw = response(rules);
    const reviewed = readHoronRules(raw);
    expect(reviewed?.guards).toEqual([
      { id: 10, tool: "file_write", deny: false },
      { id: 11, tool: "file_write", deny: true },
      { id: 12, tool: "shell_run", deny: false },
      { id: 13, tool: "file_delete", deny: true },
    ]);
    if (!reviewed) throw Error("fixture");
    expect(reviewed.tools).toEqual(["file_delete", "file_write", "shell_run"]);
    expect(evaluateHoronRules(reviewed, { name: "file_write" })).toBe(true);
    expect(evaluateHoronRules(reviewed, { name: "file_delete" })).toBe(true);
    expect(evaluateHoronRules(reviewed, { name: "shell_run" })).toBe(false);
    expect(evaluateHoronRules(reviewed, { name: "mcp__other__file_write" })).toBe(false);
    expect(evaluateHoronRules(reviewed, { name: "file_read" })).toBe(false);
    expect(readHoronRules(`${raw}\n`)?.digest).not.toBe(reviewed.digest);
    expect(readHoronRules(`${raw}\n`)?.version).toBe(reviewed.version);
    expect(JSON.stringify(reviewed)).not.toMatch(/gate|blocked|inhibited|permitted|off|q\\/);
  });
  it("refuses the whole snapshot for a wrong digest, duplicate key, dynamic or unsupported node/tool, or cyclic graph", () => {
    const r = fixture();
    for (const invalid of [
      { ...r, sensor_hooks: [[20, 1, "tool_call", null, ".*", "2026-01-01", null, null, null]] },
      {
        ...r,
        concepts: r.concepts.map((c) =>
          c[0] === 1 ? [1, c[1], "sensor", 1, "session", null, null] : c,
        ),
      },
      {
        ...r,
        concepts: r.concepts.map((c) =>
          c[0] === 4 ? [4, c[1], "logic", 0, null, "CHAIN", null] : c,
        ),
      },
      {
        ...r,
        concepts: r.concepts.map((c) =>
          c[0] === 1 ? [1, c[1], "sensor", 1, "permanent", null, "action"] : c,
        ),
      },
      {
        ...r,
        tool_guards: r.tool_guards.map((g) =>
          g[0] === 10 ? [10, 3, "file_.*", null, "2026-01-01", null] : g,
        ),
      },
      {
        ...r,
        tool_guards: r.tool_guards.map((g) =>
          g[0] === 10 ? [10, 3, "mcp", null, "2026-01-01", null] : g,
        ),
      },
      {
        ...r,
        tool_guards: r.tool_guards.map((g) =>
          g[0] === 10 ? [10, 3, "file_write", ".*", "2026-01-01", null] : g,
        ),
      },
      {
        ...r,
        tool_guards: r.tool_guards.map((g) =>
          g[0] === 10 ? [10, 3, "file_write", null, "2026-01-01", "codex"] : g,
        ),
      },
      { ...r, compose_members: [...r.compose_members, [4, 6, 3]] },
      { ...r, compose_members: [...r.compose_members, [6, 99, 2]] },
      { ...r, compose_members: [...r.compose_members, [4, 3, 2]] },
      { ...r, aliases: [...r.aliases, ...r.aliases] },
      { ...r, concepts: [...r.concepts, ...r.concepts] },
      { ...r, tool_guards: [] },
    ])
      expect(readHoronRules(response(invalid))).toBeUndefined();
    expect(readHoronRules(JSON.stringify({ version: "f".repeat(64), rules: r }))).toBeUndefined();
    expect(readHoronRules(response(r).replace('"rules":', '"rules":{},"rules":'))).toBeUndefined();
    expect(
      readHoronRules(response(r).replace('"concepts":', '"conc\\u0065pts":[],"concepts":')),
    ).toBeUndefined();
    expect(
      readHoronRules(response(r).replace('"concepts":[[1,', '"concepts":[[1.0,')),
    ).toBeUndefined();
    expect(readHoronRules(response(r) + " ".repeat(65536))).toBeUndefined();
  });
});
