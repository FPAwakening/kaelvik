import { describe, expect, it } from "vitest";
import { nextAfter, parse } from "./cron.js";

const at = (text: string) => new Date(text);
const iso = (date: Date | undefined) => date?.toISOString();
const must = (schedule: ReturnType<typeof parse>) => {
  if (schedule === undefined) throw new Error("expected a parseable cron expression");
  return schedule;
};

describe("cron parsing", () => {
  it("accepts the standard forms", () => {
    expect(parse("* * * * *")).toBeDefined();
    expect(parse("*/15 9-17 1,15 * 1-5")).toBeDefined();
    expect(parse("0 0 * * 0,7")).toBeDefined();
    expect(parse("30 4 1 1 *")).toBeDefined();
  });

  it("rejects nonsense", () => {
    expect(parse("")).toBeUndefined();
    expect(parse("* * * *")).toBeUndefined();
    expect(parse("60 * * * *")).toBeUndefined();
    expect(parse("* 24 * * *")).toBeUndefined();
    expect(parse("0 0 32 * *")).toBeUndefined();
    expect(parse("0 0 * 13 *")).toBeUndefined();
    expect(parse("0 0 * * 8")).toBeUndefined();
    expect(parse("a b c d e")).toBeUndefined();
    expect(parse("*/0 * * * *")).toBeUndefined();
    expect(parse("5-1 * * * *")).toBeUndefined();
  });

  it("treats 0 and 7 as the same Sunday", () => {
    const first = must(parse("0 0 * * 0"));
    const second = must(parse("0 0 * * 7"));
    const sunday = at("2026-01-04T00:00:00"); // a Sunday
    expect(iso(nextAfter(first, at("2026-01-01T12:00:00")))).toBe(
      iso(nextAfter(second, at("2026-01-01T12:00:00"))),
    );
    expect(nextAfter(first, at("2026-01-03T12:00:00"))?.getDay()).toBe(0);
    void sunday;
  });
});

describe("next fire time", () => {
  it("every minute fires the next minute", () => {
    const next = nextAfter(must(parse("* * * * *")), at("2026-01-15T10:30:25"));
    expect(iso(next)).toBe(iso(at("2026-01-15T10:31:00")));
  });

  it("fires at a fixed time of day", () => {
    const next = nextAfter(must(parse("30 3 * * *")), at("2026-01-15T10:30:00"));
    expect(next?.getHours()).toBe(3);
    expect(next?.getMinutes()).toBe(30);
    expect(next?.getDate()).toBe(16);
  });

  it("the same minute already started does not count", () => {
    const next = nextAfter(must(parse("30 3 * * *")), at("2026-01-15T03:30:00"));
    expect(next?.getDate()).toBe(16);
  });

  it("honours steps within ranges", () => {
    const schedule = must(parse("*/20 9-10 * * *"));
    expect(nextAfter(schedule, at("2026-01-15T09:10:00"))?.getMinutes()).toBe(20);
    expect(nextAfter(schedule, at("2026-01-15T09:45:00"))?.getHours()).toBe(10);
    expect(nextAfter(schedule, at("2026-01-15T10:41:00"))?.getDate()).toBe(16);
  });

  it("lists pick the nearest member", () => {
    const next = nextAfter(must(parse("0 8,12,18 * * *")), at("2026-01-15T13:00:00"));
    expect(next?.getHours()).toBe(18);
  });

  it("weekday-only schedules skip the weekend", () => {
    // 2026-01-16 is a Friday.
    const next = nextAfter(must(parse("0 9 * * 1-5")), at("2026-01-16T10:00:00"));
    expect(next?.getDate()).toBe(19); // Monday 19th
    expect(next?.getDay()).toBe(1);
  });

  it("month and day-of-month restrict together", () => {
    const next = nextAfter(must(parse("0 0 29 2 *")), at("2026-01-01T00:00:00"));
    // 2028 is the next leap year.
    expect(next?.getFullYear()).toBe(2028);
    expect(next?.getMonth()).toBe(1);
    expect(next?.getDate()).toBe(29);
  });

  it("a restricted day-of-week ORs with a restricted day-of-month", () => {
    // Fires on the 1st AND every Monday, not only Mondays that are the 1st.
    const schedule = must(parse("0 12 1 * 1"));
    const next = nextAfter(schedule, at("2026-01-02T00:00:00"));
    // 2026-01-05 is a Monday, before the next 1st of a month.
    expect(next?.getDate()).toBe(5);
    expect(next?.getDay()).toBe(1);
  });

  it("an impossible date has no fire time", () => {
    expect(nextAfter(must(parse("0 0 30 2 *")), at("2026-01-01T00:00:00"))).toBeUndefined();
    expect(nextAfter(must(parse("0 0 31 2 *")), at("2026-01-01T00:00:00"))).toBeUndefined();
  });

  it("converges fast even for sparse schedules", () => {
    const started = Date.now();
    nextAfter(must(parse("0 0 29 2 *")), at("2026-01-01T00:00:00"));
    expect(Date.now() - started).toBeLessThan(500);
  });
});
