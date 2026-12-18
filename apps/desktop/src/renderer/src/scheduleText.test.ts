import { describe, expect, it } from "vitest";
import { cadenceOf, clock } from "./scheduleText.js";

describe("reading a cron back as a cadence", () => {
  it("names the simple shapes", () => {
    expect(cadenceOf("15 * * * *")).toEqual({ kind: "hourly", minute: 15 });
    expect(cadenceOf("0 9 * * *")).toEqual({ kind: "daily", hour: 9, minute: 0 });
    expect(cadenceOf("30 18 * * 1-5")).toEqual({ kind: "weekdays", hour: 18, minute: 30 });
    expect(cadenceOf("52 14 * * 3")).toEqual({ kind: "weekly", weekday: 3, hour: 14, minute: 52 });
    // Sunday is written either way.
    expect(cadenceOf("0 8 * * 7")).toEqual({ kind: "weekly", weekday: 0, hour: 8, minute: 0 });
  });

  it("leaves anything else as written", () => {
    for (const cron of [
      "*/5 * * * *",
      "0 9 1 * *",
      "0 9 * 6 *",
      "0 9,18 * * *",
      "5 * * * 1",
      "x",
    ]) {
      expect(cadenceOf(cron)).toEqual({ kind: "custom" });
    }
    expect(cadenceOf("0 25 * * *")).toEqual({ kind: "custom" });
  });

  it("pads the clock", () => {
    expect(clock(9, 5)).toBe("09:05");
  });
});
