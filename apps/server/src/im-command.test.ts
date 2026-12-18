import { describe, expect, it } from "vitest";
import { parseRunCommand } from "./im-command.js";

describe("the chat run command", () => {
  it("parses the plain form", () => {
    expect(parseRunCommand("run owner/repo fix the flaky test")).toEqual({
      repo: "owner/repo",
      prompt: "fix the flaky test",
    });
  });

  it("is not a command when run does not lead", () => {
    expect(parseRunCommand("please run owner/repo fix")).toBeUndefined();
    expect(parseRunCommand("run owner/repo")).toBeUndefined();
  });

  it("carries the review intent with a default base", () => {
    expect(parseRunCommand("run --submit owner/repo add caching")).toEqual({
      repo: "owner/repo",
      prompt: "add caching",
      submit: { base: "main", title: "add caching" },
    });
  });

  it("takes the base branch when given, in either order", () => {
    expect(parseRunCommand("run --submit --base develop owner/repo add caching")).toEqual({
      repo: "owner/repo",
      prompt: "add caching",
      submit: { base: "develop", title: "add caching" },
    });
    expect(parseRunCommand("run --base release --submit owner/repo add caching")?.submit).toEqual({
      base: "release",
      title: "add caching",
    });
  });

  it("titles the review with the task's first line only", () => {
    const command = parseRunCommand("run --submit owner/repo add caching\n\nbecause it is slow");
    expect(command?.submit?.title).toBe("add caching");
    expect(command?.prompt).toBe("add caching\n\nbecause it is slow");
  });

  it("bounds the review title", () => {
    const command = parseRunCommand(`run --submit owner/repo ${"x".repeat(400)}`);
    expect(command?.submit?.title.length).toBe(200);
  });
});
