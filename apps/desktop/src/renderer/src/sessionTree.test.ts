import { describe, expect, it } from "vitest";
import type { SessionSummary } from "../../shared.js";
import { sessionTree } from "./sessionTree.js";

const session = (
  id: string,
  updatedAt: number,
  extra?: Partial<SessionSummary>,
): SessionSummary => ({
  id,
  title: id,
  updatedAt,
  ...extra,
});

describe("sessionTree", () => {
  it("nests children and orders roots by their newest branch", () => {
    const rows = sessionTree(
      [
        session("root-old", 10),
        session("root-new", 40),
        session("child", 30, { parent: "root-old", fork: 2 }),
        session("grandchild", 35, { parent: "child", fork: 3 }),
      ],
      false,
    ).rows;
    expect(rows.map((row) => [row.session.id, row.depth])).toEqual([
      ["root-new", 0],
      ["root-old", 0],
      ["child", 1],
      ["grandchild", 2],
    ]);
  });

  it("keeps conversations whose parent is missing as detached roots", () => {
    const rows = sessionTree([session("child", 1, { parent: "gone", fork: 2 })], false).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detached).toBe(true);
  });

  it("does not loop forever on cyclic lineage", () => {
    const rows = sessionTree(
      [session("a", 1, { parent: "b", fork: 1 }), session("b", 2, { parent: "a", fork: 1 })],
      false,
    ).rows;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.depth === 0)).toBe(true);
  });

  it("counts archived conversations and only shows them when asked", () => {
    const sessions = [session("root", 1), session("old", 2, { archived: true })];
    expect(sessionTree(sessions, false)).toEqual({
      rows: [{ session: sessions[0], depth: 0, detached: false }],
      archived: 1,
    });
    expect(sessionTree(sessions, true).rows).toHaveLength(2);
  });
});
