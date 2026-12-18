import { describe, expect, it } from "vitest";
import { type ActivityItem, activityOf } from "./activity.js";

const tool = (name: string, state: string, target = "a.txt"): ActivityItem => ({
  kind: "tool",
  name,
  target,
  state,
});

describe("activityOf", () => {
  it("is waiting for the model before anything has come back", () => {
    expect(activityOf([])).toEqual({ key: "run.activity.waiting" });
    expect(activityOf([{ kind: "user" }])).toEqual({ key: "run.activity.waiting" });
  });

  it("follows the model from reasoning to writing", () => {
    expect(activityOf([{ kind: "thinking" }]).key).toBe("run.activity.thinking");
    expect(activityOf([{ kind: "thinking" }, { kind: "assistant" }]).key).toBe(
      "run.activity.writing",
    );
  });

  it("names what a running tool is doing, and to what", () => {
    expect(activityOf([tool("file_read", "running")])).toEqual({
      key: "run.activity.reading",
      target: "a.txt",
    });
    expect(activityOf([tool("shell_run", "running", "npm test")])).toEqual({
      key: "run.activity.running",
      target: "npm test",
    });
    expect(activityOf([tool("codebase_search", "running")]).key).toBe("run.activity.searching");
    expect(activityOf([tool("file_edit", "running")]).key).toBe("run.activity.editing");
    expect(activityOf([tool("browser_open", "running")]).key).toBe("run.activity.browsing");
    expect(activityOf([tool("delegate", "running")]).key).toBe("run.activity.delegating");
    expect(activityOf([tool("mcp__jira__search", "running", "")])).toEqual({
      key: "run.activity.tool",
    });
  });

  it("counts tools running at once instead of naming one", () => {
    const items = [
      tool("file_read", "running"),
      tool("file_search", "running"),
      tool("hover", "ok"),
    ];
    expect(activityOf(items)).toEqual({ key: "run.activity.parallel", count: 2 });
  });

  it("goes back to waiting for the model once every tool has answered", () => {
    expect(activityOf([{ kind: "thinking" }, tool("file_read", "ok")]).key).toBe(
      "run.activity.waiting",
    );
  });

  it("puts a question waiting for the person before everything else", () => {
    const items: ActivityItem[] = [
      tool("file_read", "running"),
      { kind: "approval", target: "npm install", state: "pending" },
    ];
    expect(activityOf(items)).toEqual({ key: "run.activity.approval", target: "npm install" });
    expect(activityOf([{ kind: "approval", target: "npm install", state: "approved" }]).key).toBe(
      "run.activity.waiting",
    );
  });
});
