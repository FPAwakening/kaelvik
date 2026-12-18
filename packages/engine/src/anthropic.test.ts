import { describe, expect, it } from "vitest";
import { createAnthropicClient, defaultMaxOutputTokens, toWire } from "./anthropic.js";
import { ModelError } from "./errors.js";
import type { ModelEvent, ModelRequest } from "./types.js";

const event = (data: object) => `event: x\ndata: ${JSON.stringify(data)}\n\n`;
const REQUEST: ModelRequest = {
  system: "sys",
  messages: [{ role: "user", content: "hi" }],
  tools: [],
};

async function collect(chunks: string[], request = REQUEST, status = 200, vision?: boolean) {
  const captured: {
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }[] = [];
  const client = createAnthropicClient({
    baseUrl: "https://api.test/v1/",
    model: "claude-test",
    headers: { "x-api-key": "k", "anthropic-version": "2023-06-01" },
    ...(vision === undefined ? {} : { vision }),
    fetch: (async (url: string, init?: RequestInit) => {
      captured.push({
        url,
        headers: init?.headers as Record<string, string>,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(chunks.join(""), { status });
    }) as typeof fetch,
  });
  const events: ModelEvent[] = [];
  for await (const item of client.stream(request, new AbortController().signal)) events.push(item);
  return { events, captured };
}

const START = event({
  type: "message_start",
  message: {
    usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 5 },
  },
});
const END = (stop: string) => [
  event({ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 7 } }),
  event({ type: "message_stop" }),
];

describe("createAnthropicClient", () => {
  it("streams text and counts cached input as part of the input", async () => {
    const { events } = await collect([
      START,
      event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      event({ type: "ping" }),
      event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }),
      event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }),
      ...END("end_turn"),
    ]);
    expect(events).toEqual([
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      {
        type: "finish",
        stopReason: "end",
        usage: {
          inputTokens: 105,
          outputTokens: 7,
          cachedInputTokens: 90,
          cachedWriteTokens: 5,
        },
        content: [{ type: "text", text: "Hello" }],
      },
    ]);
  });

  it("assembles tool calls from their fragments, and flags arguments that are not an object", async () => {
    const { events } = await collect([
      START,
      event({
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "t1", name: "file_read" },
      }),
      event({
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"pa' },
      }),
      event({
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: 'th":"a"}' },
      }),
      event({
        type: "content_block_start",
        index: 2,
        content_block: { type: "tool_use", id: "t2", name: "file_list" },
      }),
      event({
        type: "content_block_start",
        index: 3,
        content_block: { type: "tool_use", id: "t3", name: "bad" },
      }),
      event({
        type: "content_block_delta",
        index: 3,
        delta: { type: "input_json_delta", partial_json: "[1" },
      }),
      ...END("tool_use"),
    ]);
    expect(events.slice(0, 3)).toEqual([
      { type: "tool_call", call: { id: "t1", name: "file_read", arguments: { path: "a" } } },
      { type: "tool_call", call: { id: "t2", name: "file_list", arguments: {} } },
      { type: "tool_call", call: { id: "t3", name: "bad", arguments: {}, invalidArguments: "[1" } },
    ]);
    expect(events.at(-1)).toMatchObject({ type: "finish", stopReason: "tool_calls" });
  });

  it("keeps signed and redacted thinking blocks in order for the next request", async () => {
    const { events } = await collect([
      START,
      event({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      }),
      event({
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "read it" },
      }),
      event({
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "signed" },
      }),
      event({
        type: "content_block_start",
        index: 1,
        content_block: { type: "redacted_thinking", data: "opaque" },
      }),
      event({
        type: "content_block_start",
        index: 2,
        content_block: { type: "tool_use", id: "t1", name: "file_read" },
      }),
      ...END("tool_use"),
    ]);
    const finish = events.at(-1);
    if (finish?.type !== "finish") throw new Error("missing finish");
    expect(finish.content).toEqual([
      {
        type: "thinking",
        text: "read it",
        source: "anthropic",
        wire: { type: "thinking", thinking: "read it", signature: "signed" },
      },
      {
        type: "thinking",
        text: "",
        source: "anthropic",
        wire: { type: "redacted_thinking", data: "opaque" },
      },
      { type: "tool_call", id: "t1", name: "file_read", arguments: {} },
    ]);

    const wire = toWire([
      { role: "user", content: "look" },
      {
        role: "assistant",
        stopReason: "tool_calls",
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
        content: [
          ...(finish.content ?? []),
          {
            type: "thinking",
            text: "other protocol",
            source: "openai-compatible",
            wire: { reasoning_content: "must not cross" },
          },
        ],
      },
      { role: "tool", toolCallId: "t1", toolName: "file_read", content: "data", isError: false },
    ]);
    expect(wire[1]).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "read it", signature: "signed" },
        { type: "redacted_thinking", data: "opaque" },
        { type: "tool_use", id: "t1", name: "file_read", input: {} },
      ],
    });
    expect(JSON.stringify(wire)).not.toContain("must not cross");
  });

  it("sends the instructions marked for caching, the tools, pictures, and tool results as the user's turn", async () => {
    const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    const { captured } = await collect([START, ...END("end_turn")], {
      system: "sys",
      tools: [{ name: "file_read", description: "Read", parameters: { type: "object" } }],
      messages: [
        { role: "user", content: "look", images: [{ mediaType: "image/png", data: "QUJD" }] },
        {
          role: "assistant",
          stopReason: "tool_calls",
          usage,
          content: [
            { type: "text", text: "Reading." },
            { type: "tool_call", id: "a", name: "file_read", arguments: { path: "x" } },
            { type: "tool_call", id: "b", name: "file_read", arguments: { path: "y" } },
          ],
        },
        { role: "tool", toolCallId: "a", toolName: "file_read", content: "data", isError: false },
        { role: "tool", toolCallId: "b", toolName: "file_read", content: "", isError: true },
        { role: "user", content: "thanks" },
      ],
    });
    expect(captured[0]?.url).toBe("https://api.test/v1/messages");
    expect(captured[0]?.headers).toMatchObject({
      "x-api-key": "k",
      "anthropic-version": "2023-06-01",
    });
    expect(captured[0]?.body).toEqual({
      model: "claude-test",
      max_tokens: 8192,
      stream: true,
      system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
      tools: [
        {
          name: "file_read",
          description: "Read",
          input_schema: { type: "object" },
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
            // The end of the previous user turn: what the last request wrote to cache.
            { type: "text", text: "look", cache_control: { type: "ephemeral" } },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Reading." },
            { type: "tool_use", id: "a", name: "file_read", input: { path: "x" } },
            { type: "tool_use", id: "b", name: "file_read", input: { path: "y" } },
          ],
        },
        {
          // Both results and the next thing the user said: one turn, since turns must alternate.
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "a", content: "data" },
            { type: "tool_result", tool_use_id: "b", content: "(no output)", is_error: true },
            { type: "text", text: "thanks", cache_control: { type: "ephemeral" } },
          ],
        },
      ],
    });
  });

  it("puts pictures produced by a tool inside that tool result", () => {
    const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    const wire = toWire([
      { role: "user", content: "check it" },
      {
        role: "assistant",
        stopReason: "tool_calls",
        usage,
        content: [{ type: "tool_call", id: "s", name: "browser_screenshot", arguments: {} }],
      },
      {
        role: "tool",
        toolCallId: "s",
        toolName: "browser_screenshot",
        content: "captured",
        images: [{ mediaType: "image/jpeg", data: "QUJD" }],
        isError: false,
      },
    ]);
    expect(wire.at(-1)?.content[0]).toEqual({
      type: "tool_result",
      tool_use_id: "s",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } },
        { type: "text", text: "captured" },
      ],
    });
  });

  it("leaves pictures out of requests to a model declared unable to see", async () => {
    const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    const request: ModelRequest = {
      system: "sys",
      messages: [
        { role: "user", content: "look", images: [{ mediaType: "image/png", data: "QUJD" }] },
        {
          role: "assistant",
          content: [{ type: "tool_call", id: "r", name: "file_read", arguments: {} }],
          stopReason: "tool_calls",
          usage,
        },
        {
          role: "tool",
          toolCallId: "r",
          toolName: "file_read",
          content: "picture.png — image/png",
          images: [{ mediaType: "image/png", data: "R0VD" }],
          isError: false,
        },
      ],
      tools: [],
    };
    const { captured } = await collect([START, ...END("end_turn")], request, 200, false);
    const body = JSON.stringify(captured[0]?.body);
    expect(body).not.toContain('"type":"image"');
    expect(body).not.toContain("QUJD");
    expect(body).not.toContain("R0VD");
    expect(body).toContain("1 image omitted: this model cannot see images.");
  });

  it("repairs a transcript the protocol would refuse: user first, every call answered, no stray results", () => {
    const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    const wire = toWire([
      // What a summary can leave: the view starts on the model's own turn.
      {
        role: "assistant",
        stopReason: "tool_calls",
        usage,
        content: [{ type: "tool_call", id: "a", name: "file_read", arguments: {} }],
      },
      // Its result is missing (the run was stopped), and a result for a call cut away is left over.
      { role: "tool", toolCallId: "gone", toolName: "file_read", content: "x", isError: false },
      { role: "user", content: "", images: [{ mediaType: "image/png", data: "QUJD" }] },
      { role: "user", content: "" },
    ]);
    expect(wire.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(wire[2]?.content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "a",
      is_error: true,
    });
    expect(JSON.stringify(wire)).not.toContain('"gone"');
    // No empty text block, which the API refuses.
    expect(JSON.stringify(wire)).not.toContain('"text":""');
  });

  it("uses at most four cache breakpoints and a larger reply limit for newer models", async () => {
    const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    const long: ModelRequest = {
      system: "sys",
      tools: [{ name: "t", description: "", parameters: { type: "object" } }],
      messages: [
        { role: "user", content: "1" },
        { role: "assistant", stopReason: "end", usage, content: [{ type: "text", text: "2" }] },
        { role: "user", content: "3" },
        { role: "assistant", stopReason: "end", usage, content: [{ type: "text", text: "4" }] },
        { role: "user", content: "5" },
      ],
    };
    const { captured } = await collect([START, ...END("end_turn")], long);
    expect(JSON.stringify(captured[0]?.body).match(/cache_control/g)).toHaveLength(4);
    expect(defaultMaxOutputTokens("claude-sonnet-4-5-20250929")).toBe(64_000);
    expect(defaultMaxOutputTokens("claude-opus-4-1")).toBe(32_000);
    expect(defaultMaxOutputTokens("claude-3-5-haiku")).toBe(8192);
    expect(defaultMaxOutputTokens("claude-sonnet-5")).toBe(64_000);
  });

  it("maps effort onto an extended-thinking budget that leaves the reply room", async () => {
    const ask = async (effort: "low" | "medium" | "high" | undefined, maxOutputTokens?: number) => {
      const captured: Record<string, unknown>[] = [];
      const client = createAnthropicClient({
        baseUrl: "https://api.test/v1",
        model: "claude-test",
        headers: {},
        ...(effort === undefined ? {} : { effort }),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
        fetch: (async (_url: string, init?: RequestInit) => {
          captured.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response([START, ...END("end_turn")].join(""), { status: 200 });
        }) as typeof fetch,
      });
      for await (const _ of client.stream(REQUEST, new AbortController().signal)) void _;
      return captured[0];
    };
    expect((await ask(undefined))?.thinking).toBeUndefined();
    expect((await ask("low", 64_000))?.thinking).toEqual({
      type: "enabled",
      budget_tokens: 1024,
    });
    expect((await ask("medium", 64_000))?.thinking).toEqual({
      type: "enabled",
      budget_tokens: 8192,
    });
    expect((await ask("high", 64_000))?.thinking).toEqual({
      type: "enabled",
      budget_tokens: 32768,
    });
    // The budget never eats the whole reply allowance: high effort on a small
    // cap is cut back, and a cap too small for both means no thinking at all.
    expect((await ask("high", 16_000))?.thinking).toEqual({
      type: "enabled",
      budget_tokens: 16_000 - 1024,
    });
    expect((await ask("low", 2048))?.thinking).toEqual({ type: "enabled", budget_tokens: 1024 });
    expect((await ask("low", 1500))?.thinking).toBeUndefined();
  });

  it("maps a reply cut off by the output limit, and treats a stream that just stops as retryable", async () => {
    const cut = await collect([START, ...END("max_tokens")]);
    expect(cut.events.at(-1)).toMatchObject({ stopReason: "length" });
    await expect(collect([START])).rejects.toMatchObject({ retryable: true });
    await expect(
      collect([
        START,
        event({ type: "error", error: { type: "overloaded_error", message: "busy" } }),
      ]),
    ).rejects.toThrow(/busy/);
  });

  it("classifies a prompt-length refusal without treating every refusal that way", async () => {
    await expect(collect(["prompt is too long"], REQUEST, 400)).rejects.toMatchObject({
      status: 400,
      contextLength: true,
      retryable: false,
    });
    await expect(collect(["bad api key"], REQUEST, 400)).rejects.toMatchObject({
      status: 400,
      contextLength: false,
    });
  });

  it("says whether a refused request is worth trying again", async () => {
    const refused = (status: number) =>
      collect(["nope"], REQUEST, status).catch((error: unknown) => error);
    expect(await refused(401)).toMatchObject({ status: 401, retryable: false });
    expect(await refused(529)).toMatchObject({ status: 529, retryable: true });
    expect(await refused(429)).toBeInstanceOf(ModelError);
  });
});
