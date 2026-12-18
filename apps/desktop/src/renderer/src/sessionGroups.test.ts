import { describe, expect, it } from "vitest";
import { groupSessions } from "./sessionGroups.js";

const now = new Date(2026, 10, 30, 15, 0).getTime();
const hour = 60 * 60 * 1000;

describe("session groups", () => {
  const sessions = [
    { id: "old", title: "old", updatedAt: now - 30 * 24 * hour },
    { id: "today", title: "t", updatedAt: now - hour },
    { id: "yday", title: "y", updatedAt: now - 20 * hour },
    { id: "week", title: "w", updatedAt: now - 3 * 24 * hour },
    { id: "pin", title: "p", updatedAt: now - 40 * 24 * hour, pinned: true },
    { id: "gone", title: "g", updatedAt: now, archived: true },
    { id: "busy", title: "b", updatedAt: now - 10 * 24 * hour, state: "running" as const },
  ];

  it("puts pinned first, then today, yesterday, the past week and older", () => {
    const { groups, archived } = groupSessions(sessions, now, false);
    expect(groups.map((group) => [group.key, group.sessions.map((item) => item.id)])).toEqual([
      ["pinned", ["pin"]],
      ["today", ["today", "busy"]],
      ["yesterday", ["yday"]],
      ["week", ["week"]],
      ["older", ["old"]],
    ]);
    expect(archived).toBe(1);
  });

  it("lists archived conversations only when asked", () => {
    const { groups } = groupSessions(sessions, now, true);
    expect(groups.at(-1)?.sessions.map((item) => item.id)).toEqual(["gone"]);
  });
});
