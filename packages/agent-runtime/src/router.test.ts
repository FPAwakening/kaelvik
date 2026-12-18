import type { ModelClient, ModelRequest } from "@kaelvik/engine";
import { describe, expect, it } from "vitest";
import { classify } from "./router.js";

const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 };
const saying = (text: string, seen: ModelRequest[] = []): ModelClient => ({
  async *stream(request) {
    seen.push(request);
    yield { type: "text_delta", text };
    yield { type: "finish", stopReason: "end", usage };
  },
});
const signal = new AbortController().signal;

describe("classify", () => {
  it("reads the level and the reason, even with chatter around the JSON", async () => {
    const seen: ModelRequest[] = [];
    const route = await classify(
      saying('Sure.\n{"level":"simple","reason":"只是改一个名字"}\n', seen),
      "把变量 a 改名为 b",
      signal,
    );
    expect(route).toEqual({ level: "simple", reason: "只是改一个名字" });
    // The quick model is given the request and no tools: it judges, it does not act.
    expect(seen[0]?.tools).toEqual([]);
    expect(seen[0]?.messages).toEqual([{ role: "user", content: "把变量 a 改名为 b" }]);
    expect(await classify(saying('{"level":"complex","reason":""}'), "x", signal)).toEqual({
      level: "complex",
      reason: "复杂任务",
    });
  });

  it("treats anything it cannot read, and any failure, as complex", async () => {
    for (const text of ["", "simple", '{"level":"easy"}', "{not json}"]) {
      expect((await classify(saying(text), "x", signal)).level).toBe("complex");
    }
    const failing: ModelClient = {
      // biome-ignore lint/correctness/useYield: fails before producing anything
      async *stream() {
        throw new Error("network down");
      },
    };
    expect((await classify(failing, "x", signal)).level).toBe("complex");
  });
});
