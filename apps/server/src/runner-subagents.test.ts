import { describe, expect, it } from "vitest";
import { runnerSubagents } from "./config.js";

describe("writable subagents per unattended task", () => {
  it("default to 3, allow 0 to switch them off, and stop at 8", () => {
    expect(runnerSubagents(undefined)).toBe(3);
    expect(runnerSubagents("")).toBe(3);
    expect(runnerSubagents("0")).toBe(0);
    expect(runnerSubagents("6")).toBe(6);
    expect(runnerSubagents("20")).toBe(8);
    expect(runnerSubagents("-1")).toBe(3);
    expect(runnerSubagents("many")).toBe(3);
  });
});
