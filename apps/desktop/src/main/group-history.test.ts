import { describe, expect, it } from "vitest";
import type { Group, GroupMessage } from "../groups.js";
import { groupHeaders, locateGroupHistory, searchGroupHistory } from "./group-history.js";

const mask = (text: string) => text.replaceAll("FORBIDDEN", "[masked]");
const message = (
  id: string,
  topic: string,
  text: string,
  state: GroupMessage["state"] = "done",
): GroupMessage => ({
  id,
  topic,
  text,
  state,
  sender: "lead",
  name: "Reader",
  binding: "internal identity",
  at: 10,
  targets: [],
  depth: 0,
});
const group = (id: string, messages: GroupMessage[]): Group => ({
  id,
  messages,
  title: "Design log",
  scene: "internal task evidence",
  revision: 10,
  updated: 100,
  mode: "manual",
  paused: true,
  archived: true,
  topic: "active",
  topics: [
    { id: "old", title: "First discussion", tokens: 0, automatic: 0, budget: 60000 },
    { id: "active", title: "Current discussion", tokens: 0, automatic: 0, budget: 60000 },
  ],
  tasks: [],
  decisions: [],
  members: [],
  leader: "lead",
});
describe("group public history", () => {
  it("lists masked group headers without reading history or member details", () => {
    const g = group("a", [message("m", "old", "private secret")]);
    g.title = "Group FORBIDDEN";
    Object.defineProperty(g, "messages", {
      get: () => {
        throw new Error("must not read history");
      },
    });
    expect(groupHeaders([g], mask)).toEqual([
      { id: "a", title: "Group [masked]", updated: 100, archived: true },
    ]);
  });
  it("pages completed messages in all topics, with stable append positions and no mutation", () => {
    const a = group(
      "a",
      Array.from({ length: 70 }, (_, i) =>
        message(`m${i}`, i < 35 ? "old" : "active", `needle ${i}`),
      ),
    );
    const b = group("b", [message("other", "old", "needle")]);
    const original = structuredClone(a);
    let page = searchGroupHistory([b, a], { query: "NEEDLE" }, mask);
    expect(page.hits).toHaveLength(20);
    expect(page.hits[0]?.message).toBe("m69");
    expect(page.next).toBeDefined();
    const found = page.hits;
    // Append after obtaining a cursor: no duplicate or offset shift.
    a.messages.push(message("new", "active", "needle"));
    while (page.next) {
      page = searchGroupHistory([b, a], { query: "needle", cursor: page.next }, mask);
      found.push(...page.hits);
    }
    expect(found).toHaveLength(71);
    expect(new Set(found.map((h) => h.message)).size).toBe(71);
    expect(found.some((h) => h.topic === "old" && h.group === "a")).toBe(true);
    expect(found.at(-1)?.message).toBe("other");
    a.messages.pop();
    expect(a).toEqual(original);
  });

  it("scans bounded row chunks even when no result matches", () => {
    const g = group("a", [
      message("old", "old", "needle"),
      ...Array.from({ length: 600 }, (_, i) => message(`m${i}`, "active", "no match")),
    ]);
    let masks = 0;
    const track = (v: string) => {
      masks++;
      return v;
    };
    const first = searchGroupHistory([g], { query: "needle" }, track);
    expect(first.hits).toHaveLength(0);
    expect(first.next).toBeDefined();
    expect(masks).toBeLessThanOrEqual(1024);
    if (!first.next) throw new Error("missing continuation");
    const next = searchGroupHistory([g], { query: "needle", cursor: first.next }, track);
    expect(next.hits).toHaveLength(0);
    if (!next.next) throw new Error("missing continuation");
    const final = searchGroupHistory([g], { query: "needle", cursor: next.next }, track);
    expect(final.hits[0]?.message).toBe("old");
    expect(final.next).toBeUndefined();
  });

  it("applies redaction before matching and only returns public fields", () => {
    const g = group("a", [
      message("sensitive", "old", "public body FORBIDDEN"),
      message("unfinished", "old", "private-attempt needle", "running"),
      message("failed", "old", "failure needle", "failed"),
    ]);
    g.title = "FORBIDDEN";
    expect(searchGroupHistory([g], { query: "FORBIDDEN" }, mask).hits).toEqual([]);
    expect(searchGroupHistory([g], { query: "needle" }, mask).hits).toEqual([]);
    expect(searchGroupHistory([g], { query: "internal identity" }, mask).hits).toEqual([]);
    const page = searchGroupHistory([g], { query: "public" }, mask);
    expect(page.hits).toHaveLength(1);
    expect(page.hits[0]).toMatchObject({ message: "sensitive", groupTitle: "[masked]" });
    expect(JSON.stringify(page)).not.toMatch(/FORBIDDEN|internal identity|internal task evidence/);
  });

  it("locates the exact same-topic context, including an archived/non-current topic", () => {
    const g = group("a", [
      message("earlier", "old", "FORBIDDEN"),
      message("foreign", "active", "not in this topic"),
      message("target", "old", "needle"),
      message("run", "old", "not completed", "running"),
      message("later", "old", "public reply"),
    ]);
    const location = { group: "a", topic: "old", message: "target" };
    const before = structuredClone(g);
    const context = locateGroupHistory([g], location, mask);
    expect(context.location).toEqual(location);
    expect(context.messages.map((m) => m.id)).toEqual(["earlier", "target", "later"]);
    expect(context.messages[0]?.text).toBe("[masked]");
    expect(JSON.stringify(context)).not.toMatch(/FORBIDDEN|binding|private-attempt/);
    expect(g).toEqual(before);
    expect(() => locateGroupHistory([g], { ...location, group: "another" }, mask)).toThrow();
    expect(() => locateGroupHistory([g], { ...location, topic: "active" }, mask)).toThrow();
    expect(() => locateGroupHistory([g], { ...location, message: "run" }, mask)).toThrow();
  });

  it("rejects invalid bounds, nonexistent groups and cross-filter cursors", () => {
    const a = group("a", [message("a", "old", "word")]);
    const b = group("b", [message("b", "old", "word")]);
    expect(() => searchGroupHistory([a], { query: " " }, mask)).toThrow();
    expect(() => searchGroupHistory([a], { query: "x".repeat(201) }, mask)).toThrow();
    expect(() => searchGroupHistory([a], { query: "word", group: "b" }, mask)).toThrow();
    expect(() =>
      searchGroupHistory([a], { query: "word", cursor: { group: "a", before: 4 } }, mask),
    ).toThrow();
    expect(() =>
      searchGroupHistory(
        [a, b],
        { query: "word", group: "b", cursor: { group: "a", before: 0 } },
        mask,
      ),
    ).toThrow();
  });
});
