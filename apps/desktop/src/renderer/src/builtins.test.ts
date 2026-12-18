import { describe, expect, it } from "vitest";
import { BUILTIN_PROMPT_KEYS, BUILTINS, parseBuiltin, pickModelByName } from "./builtins.js";

describe("built-in commands", () => {
  it("reads a built-in and what follows it", () => {
    expect(parseBuiltin("/model  deepseek v3 ", new Set())).toEqual({
      name: "model",
      args: "deepseek v3",
    });
    expect(parseBuiltin("/CLEAR", new Set())).toEqual({ name: "clear", args: "" });
  });

  it("leaves ordinary text, unknown names and the person's own commands alone", () => {
    expect(parseBuiltin("please /clear this", new Set())).toBeUndefined();
    expect(parseBuiltin("/deploy now", new Set())).toBeUndefined();
    expect(parseBuiltin("/review", new Set(["review"]))).toBeUndefined();
  });

  it("has a prompt for every command that is a request to the agent", () => {
    for (const name of Object.keys(BUILTIN_PROMPT_KEYS)) {
      expect(BUILTINS.some((command) => command.name === name)).toBe(true);
    }
  });

  it("finds a model by exact or unambiguous partial name", () => {
    const models = [
      { id: "a", name: "DeepSeek V3" },
      { id: "b", name: "DeepSeek R1" },
      { id: "c", name: "Qwen Max" },
    ];
    expect(pickModelByName(models, "qwen")?.id).toBe("c");
    expect(pickModelByName(models, "deepseek r1")?.id).toBe("b");
    expect(pickModelByName(models, "deepseek")).toBeUndefined();
    expect(pickModelByName(models, "")).toBeUndefined();
  });
});
