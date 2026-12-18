import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UsageLedger } from "./usage-ledger.js";

const dirs: string[] = [];
function ledger(): UsageLedger {
  const dir = mkdtempSync(join(tmpdir(), "kaelvik-ledger-"));
  dirs.push(dir);
  return new UsageLedger(join(dir, "usage-ledger.jsonl"));
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("UsageLedger", () => {
  it("totals everything for 'all' and nothing before any entry", () => {
    const l = ledger();
    expect(l.totals("all")).toEqual({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 });
    l.add({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 2 });
    l.add({ inputTokens: 4, outputTokens: 1, cachedInputTokens: 0 });
    expect(l.totals("all")).toEqual({ inputTokens: 14, outputTokens: 6, cachedInputTokens: 2 });
  });

  it("serves repeated queries from the cache and still sees every new entry", () => {
    const l = ledger();
    l.add({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 });
    expect(l.totals("all").inputTokens).toBe(10);
    // Entries appended after the first query extend the cache in line: the
    // next query must not lose them to a stale snapshot.
    l.add({ inputTokens: 20, outputTokens: 5, cachedInputTokens: 0 });
    l.add({ inputTokens: 30, outputTokens: 5, cachedInputTokens: 0 });
    expect(l.totals("all")).toEqual({ inputTokens: 60, outputTokens: 15, cachedInputTokens: 0 });
    // And repeated queries stay coherent, however often they run.
    for (let i = 0; i < 5; i += 1) {
      expect(l.totals("all").inputTokens).toBe(60);
    }
  });

  it("picks up what changed underneath it on the next query", () => {
    const l = ledger();
    l.add({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 });
    expect(l.totals("all").inputTokens).toBe(10);
    // A file that grew beneath the cache — another writer's line, or a repair —
    // is read again rather than served stale.
    const file = (l as unknown as { file: string }).file;
    const grown = `${readFileSync(file, "utf8")}${JSON.stringify({ at: new Date().toISOString(), usage: { inputTokens: 7, outputTokens: 3, cachedInputTokens: 0 } })}
`;
    writeFileSync(file, grown);
    expect(l.totals("all").inputTokens).toBe(17);
  });

  it("counts only entries inside the range", () => {
    const l = ledger();
    l.add({ inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 });
    // An old line predating today must not enter today's total but stays in 'all'.
    const old = new Date();
    old.setFullYear(old.getFullYear() - 1);
    const file = (l as unknown as { file: string }).file;
    writeFileSync(
      file,
      `${JSON.stringify({ at: old.toISOString(), usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0 } })}\n${JSON.stringify({ at: new Date().toISOString(), usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 } })}\n`,
    );
    expect(l.totals("today")).toEqual({ inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 });
    expect(l.totals("year")).toEqual({ inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 });
    expect(l.totals("all")).toEqual({ inputTokens: 101, outputTokens: 51, cachedInputTokens: 0 });
  });

  it("skips corrupt lines instead of failing", () => {
    const l = ledger();
    const file = (l as unknown as { file: string }).file;
    writeFileSync(
      file,
      `not json\n${JSON.stringify({ at: "bad-date", usage: { inputTokens: 9, outputTokens: 9, cachedInputTokens: 0 } })}\n`,
    );
    expect(l.totals("all")).toEqual({ inputTokens: 9, outputTokens: 9, cachedInputTokens: 0 });
    expect(l.totals("today")).toEqual({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 });
  });
});

describe("UsageLedger.insights", () => {
  const now = new Date(2026, 11, 6, 12, 0, 0);
  const at = (daysAgo: number) => new Date(now.getTime() - daysAgo * 86_400_000).toISOString();
  const usage = (input: number, output: number, cached = 0) => ({
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: cached,
  });
  const timing = {
    totalMs: 10_000,
    waitMs: 1000,
    thinkMs: 2000,
    outputMs: 3000,
    toolMs: 3500,
    modelCalls: 4,
    toolCalls: 6,
  };
  function filled(): UsageLedger {
    const l = ledger();
    const file = (l as unknown as { file: string }).file;
    const lines = [
      // From before runs carried anything but tokens.
      { at: at(20), usage: usage(1000, 100) },
      {
        at: at(3),
        usage: usage(400, 50, 200),
        session: "s1",
        project: "C:/p/one",
        model: "fast",
        cost: 0.5,
        timing,
      },
      {
        at: at(1.5),
        usage: usage(600, 150, 300),
        session: "s1",
        project: "C:/p/one",
        model: "main",
        cost: 1.5,
        timing,
      },
      { at: at(0.1), usage: usage(200, 20), session: "s2", project: "C:/p/two", model: "main" },
    ];
    writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    return l;
  }

  it("totals the range and says how many runs carried a price and timing", () => {
    const week = filled().insights("7d", now);

    expect(week.totals).toMatchObject({
      runs: 3,
      sessions: 2,
      inputTokens: 1200,
      outputTokens: 220,
      cachedInputTokens: 500,
      cost: 2,
      pricedRuns: 2,
      timedRuns: 2,
      modelCalls: 8,
      toolCalls: 12,
    });
    expect(filled().insights("all", now).totals).toMatchObject({ runs: 4, inputTokens: 2200 });
    expect(filled().insights("today", now).totals).toMatchObject({ runs: 1, sessions: 1 });
  });

  it("says where the time of the timed runs went, the rest as other", () => {
    const week = filled().insights("7d", now);

    expect(week.time).toEqual({
      totalMs: 20_000,
      waitMs: 2000,
      thinkMs: 4000,
      outputMs: 6000,
      toolMs: 7000,
      otherMs: 1000,
    });
    // 200 output tokens over 10 seconds of reasoning and writing.
    expect(week.outputPerSecond).toBe(20);
  });

  it("gives every day of the range a point, empty ones included", () => {
    const week = filled().insights("7d", now);

    expect(week.granularity).toBe("day");
    expect(week.trend).toHaveLength(8);
    expect(week.trend.at(-1)).toMatchObject({ at: "2026-12-06", inputTokens: 200, cost: 0 });
    expect(week.trend.filter((point) => point.inputTokens > 0)).toHaveLength(3);
    expect(week.activity).toHaveLength(119);
    // The calendar reaches back past the range.
    expect(week.activity.filter((cell) => cell.runs > 0)).toHaveLength(4);
  });

  it("buckets today by clock hour, empty ones included", () => {
    const day = filled().insights("today", now);

    expect(day.granularity).toBe("hour");
    // The run at 09:36 sits in its own clock hour; the rest of today's
    // elapsed hours are empty buckets.
    expect(day.trend).toHaveLength(13);
    expect(day.trend.at(-1)?.at).toBe("2026-12-06 12");
    expect(day.trend.filter((point) => point.inputTokens > 0)).toHaveLength(1);
    expect(day.trend.find((point) => point.inputTokens > 0)?.at).toBe("2026-12-06 09");
  });

  it("breaks usage down by conversation, model and project", () => {
    const week = filled().insights("7d", now);

    expect(week.sessions.map((row) => row.id)).toEqual(["s2", "s1"]);
    expect(week.sessions[1]).toMatchObject({
      runs: 2,
      cost: 2,
      model: "main",
      project: "C:/p/one",
    });
    expect(week.models.map((row) => [row.name, row.runs])).toEqual([
      ["main", 2],
      ["fast", 1],
    ]);
    expect(week.projects.map((row) => [row.name, row.pricedRuns])).toEqual([
      ["C:/p/one", 2],
      ["C:/p/two", 0],
    ]);
  });

  it("keeps what a run was filed under, and nothing that was said", () => {
    const l = ledger();
    l.add(usage(5, 5), { session: "s", project: "C:/p", model: "m", cost: 0.1, timing });
    const file = (l as unknown as { file: string }).file;
    const line = JSON.parse(readFileSync(file, "utf8").trim());

    expect(Object.keys(line).sort()).toEqual(
      ["at", "cost", "model", "project", "session", "timing", "usage", "runId"].sort(),
    );
  });
});
