import { describe, expect, it } from "vitest";
import { ModelError } from "./errors.js";
import { createOpenAiCompatibleClient } from "./openai-compatible.js";
import type { ModelEvent, ModelRequest } from "./types.js";

const REQUEST: ModelRequest = {
  system: "sys",
  messages: [{ role: "user", content: "hi" }],
  tools: [],
};

interface Captured {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

/** Fake transport that replies with the given raw chunks and records the request. */
function transport(chunks: readonly string[], status = 200) {
  const captured: Captured[] = [];
  const fake: typeof fetch = async (input, init) => {
    captured.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      headers: init?.headers as Record<string, string>,
    });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    return new Response(stream, { status });
  };
  return { fetch: fake, captured };
}

function sse(...payloads: unknown[]): string {
  return payloads
    .map(
      (payload) => `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`,
    )
    .join("");
}

async function collect(
  chunks: readonly string[],
  request = REQUEST,
  status = 200,
  vision?: boolean,
) {
  const { fetch, captured } = transport(chunks, status);
  const client = createOpenAiCompatibleClient({
    baseUrl: "http://gateway.test/v1/",
    model: "m1",
    fetch,
    headers: { "x-session": "s1" },
    ...(vision === undefined ? {} : { vision }),
  });
  const events: ModelEvent[] = [];
  for await (const event of client.stream(request, new AbortController().signal)) {
    events.push(event);
  }
  return { events, captured };
}

describe("createOpenAiCompatibleClient", () => {
  it("streams text and reads usage, even when lines are split across chunks", async () => {
    const whole = sse(
      { choices: [{ delta: { content: "Hel" } }] },
      { choices: [{ delta: { content: "lo" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 3,
          prompt_tokens_details: { cached_tokens: 8 },
        },
      },
      "[DONE]",
    );
    const { events } = await collect([whole.slice(0, 25), whole.slice(25, 90), whole.slice(90)]);

    expect(events).toEqual([
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      {
        type: "finish",
        stopReason: "end",
        usage: { inputTokens: 12, outputTokens: 3, cachedInputTokens: 8 },
        content: [{ type: "text", text: "Hello" }],
      },
    ]);
  });

  it("streams a reasoning model's chain of thought as thinking, not reply text", async () => {
    const { events } = await collect([
      sse(
        { choices: [{ delta: { reasoning_content: "let me think" } }] },
        { choices: [{ delta: { reasoning: " twice" } }] },
        { choices: [{ delta: { content: "answer" } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ),
    ]);
    expect(events).toEqual([
      { type: "thinking_delta", text: "let me think" },
      { type: "thinking_delta", text: " twice" },
      { type: "text_delta", text: "answer" },
      {
        type: "finish",
        stopReason: "end",
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
        content: [
          {
            type: "thinking",
            text: "let me think",
            source: "openai-compatible",
            wire: { reasoning_content: "let me think" },
          },
          {
            type: "thinking",
            text: " twice",
            source: "openai-compatible",
            wire: { reasoning: " twice" },
          },
          { type: "text", text: "answer" },
        ],
      },
    ]);
  });

  it("assembles tool calls from fragments in index order", async () => {
    const { events } = await collect([
      sse(
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 1, id: "b", function: { name: "file.write", arguments: "" } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "a", function: { name: "file.read", arguments: '{"pa' } },
                ],
              },
            },
          ],
        },
        {
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"x"}' } }] } }],
        },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        "[DONE]",
      ),
    ]);

    expect(events).toEqual([
      { type: "tool_call", call: { id: "a", name: "file.read", arguments: { path: "x" } } },
      { type: "tool_call", call: { id: "b", name: "file.write", arguments: {} } },
      {
        type: "finish",
        stopReason: "tool_calls",
        usage: expect.any(Object),
        content: [
          { type: "tool_call", id: "a", name: "file.read", arguments: { path: "x" } },
          { type: "tool_call", id: "b", name: "file.write", arguments: {} },
        ],
      },
    ]);
  });

  it("flags arguments that are not a JSON object instead of guessing", async () => {
    const { events } = await collect([
      sse(
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, id: "a", function: { name: "t", arguments: "{oops" } }],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ),
    ]);

    expect(events[0]).toEqual({
      type: "tool_call",
      call: { id: "a", name: "t", arguments: {}, invalidArguments: "{oops" },
    });
  });

  it("maps a length finish reason", async () => {
    const { events } = await collect([sse({ choices: [{ delta: {}, finish_reason: "length" }] })]);

    expect(events.at(-1)).toMatchObject({ type: "finish", stopReason: "length" });
  });

  it("returns reasoning to the same chat-completions protocol only while tools are offered", async () => {
    const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    const messages: ModelRequest["messages"] = [
      { role: "user", content: "check it" },
      {
        role: "assistant",
        content: [
          {
            type: "thinking",
            text: "need the file",
            source: "openai-compatible",
            wire: { reasoning_content: "need the file" },
          },
          {
            type: "thinking",
            text: "anthropic state must not cross protocols",
            source: "anthropic",
            wire: { type: "thinking", thinking: "secret", signature: "sig" },
          },
          { type: "tool_call", id: "r", name: "file.read", arguments: { path: "x" } },
        ],
        stopReason: "tool_calls",
        usage,
      },
      { role: "tool", toolCallId: "r", toolName: "file.read", content: "data", isError: false },
    ];
    const tool = { name: "file.read", description: "Read", parameters: { type: "object" } };
    const withTools = await collect([sse({ choices: [{ delta: {}, finish_reason: "stop" }] })], {
      system: "sys",
      messages,
      tools: [tool],
    });
    const assistant = (withTools.captured[0]?.body.messages as Record<string, unknown>[])?.find(
      (message) => message.role === "assistant",
    );
    expect(assistant).toMatchObject({ reasoning_content: "need the file" });
    expect(JSON.stringify(assistant)).not.toContain("sig");
    expect(JSON.stringify(assistant)).not.toContain("secret");

    const withoutTools = await collect([sse({ choices: [{ delta: {}, finish_reason: "stop" }] })], {
      system: "sys",
      messages,
      tools: [],
    });
    const plain = (withoutTools.captured[0]?.body.messages as Record<string, unknown>[])?.find(
      (message) => message.role === "assistant",
    );
    expect(plain).not.toHaveProperty("reasoning_content");
    expect(plain).not.toHaveProperty("reasoning");
  });

  it("sends attached pictures beside the text, and plain text when there are none", async () => {
    const request: ModelRequest = {
      system: "sys",
      messages: [
        {
          role: "user",
          content: "what is this?",
          images: [{ mediaType: "image/png", data: "QUJD" }],
        },
        { role: "user", content: "and this?", images: [] },
      ],
      tools: [],
    };
    const { captured } = await collect(
      [sse({ choices: [{ delta: {}, finish_reason: "stop" }] })],
      request,
    );
    expect((captured[0]?.body.messages as unknown[] | undefined)?.slice(1)).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "what is this?\n\nand this?" },
          { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
        ],
      },
    ]);
  });

  it("moves pictures produced by tools into a following user message", async () => {
    const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    const request: ModelRequest = {
      system: "sys",
      messages: [
        { role: "user", content: "check it" },
        {
          role: "assistant",
          content: [{ type: "tool_call", id: "s", name: "browser_screenshot", arguments: {} }],
          stopReason: "tool_calls",
          usage,
        },
        {
          role: "tool",
          toolCallId: "s",
          toolName: "browser_screenshot",
          content: "captured",
          images: [{ mediaType: "image/jpeg", data: "QUJD" }],
          isError: false,
        },
        { role: "user", content: "what do you see?" },
      ],
      tools: [],
    };
    const { captured } = await collect(
      [sse({ choices: [{ delta: {}, finish_reason: "stop" }] })],
      request,
    );
    expect(captured[0]?.body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "check it" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "s",
            type: "function",
            function: { name: "browser_screenshot", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "s", content: "captured" },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "[Images produced by the tool results above.]\n\nwhat do you see?",
          },
          { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } },
        ],
      },
    ]);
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
    const { captured } = await collect(
      [sse({ choices: [{ delta: {}, finish_reason: "stop" }] })],
      request,
      200,
      false,
    );
    const body = JSON.stringify(captured[0]?.body);
    expect(body).not.toContain("image_url");
    expect(body).not.toContain("QUJD");
    expect(body).not.toContain("R0VD");
    expect(body).toContain("1 image omitted: this model cannot see images.");
  });

  it("sends the system prompt, history, tools and host headers", async () => {
    const request: ModelRequest = {
      system: "sys",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [{ type: "tool_call", id: "a", name: "file.read", arguments: { path: "x" } }],
          stopReason: "tool_calls",
          usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
        },
        { role: "tool", toolCallId: "a", toolName: "file.read", content: "data", isError: false },
      ],
      tools: [{ name: "file.read", description: "Read a file", parameters: { type: "object" } }],
    };
    const { captured } = await collect(
      [sse({ choices: [{ delta: {}, finish_reason: "stop" }] })],
      request,
    );

    expect(captured[0]?.url).toBe("http://gateway.test/v1/chat/completions");
    expect(captured[0]?.headers).toMatchObject({ "x-session": "s1" });
    expect(captured[0]?.body).toEqual({
      model: "m1",
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "a",
              type: "function",
              function: { name: "file.read", arguments: '{"path":"x"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "a", content: "data" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "file.read",
            description: "Read a file",
            parameters: { type: "object" },
          },
        },
      ],
    });
  });

  it("sends max_tokens only when a reply limit is set", async () => {
    const done = sse({ choices: [{ delta: {}, finish_reason: "stop" }] }, "[DONE]");
    for (const limit of [undefined, 32_000]) {
      const { fetch, captured } = transport([done]);
      const client = createOpenAiCompatibleClient({
        baseUrl: "http://gateway.test/v1",
        model: "m1",
        fetch,
        ...(limit === undefined ? {} : { maxOutputTokens: limit }),
      });
      for await (const _ of client.stream(REQUEST, new AbortController().signal)) {
        // drained
      }
      expect(captured[0]?.body.max_tokens).toBe(limit);
    }
  });

  it("fails with the status when the server rejects the request", async () => {
    await expect(collect(["quota exceeded"], REQUEST, 429)).rejects.toMatchObject({
      name: "ModelError",
      status: 429,
    });
  });

  it("classifies only explicit context-length rejections as context errors", async () => {
    await expect(collect(["maximum context length exceeded"], REQUEST, 400)).rejects.toMatchObject({
      status: 400,
      contextLength: true,
      retryable: false,
    });
    await expect(collect(["bad api key"], REQUEST, 400)).rejects.toMatchObject({
      status: 400,
      contextLength: false,
    });
  });

  it("fails when the stream ends without a finish reason", async () => {
    await expect(collect([sse({ choices: [{ delta: { content: "x" } }] })])).rejects.toBeInstanceOf(
      ModelError,
    );
  });

  it("fails on a chunk that is not valid JSON", async () => {
    await expect(collect(["data: {not json\n\n"])).rejects.toBeInstanceOf(ModelError);
  });

  const first = (
    fake: typeof fetch,
    signal = new AbortController().signal,
    idleTimeoutMs?: number,
  ) => {
    const client = createOpenAiCompatibleClient({
      baseUrl: "http://gateway.test/v1",
      model: "m1",
      fetch: fake,
      ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
    });
    return client.stream(REQUEST, signal)[Symbol.asyncIterator]().next();
  };
  const hangs: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")));
    });

  it("marks rate limits and server faults as retryable and reads the advised wait", async () => {
    const reply = (status: number, headers: Record<string, string> = {}) =>
      first(async () => new Response("no", { status, headers }));

    await expect(reply(429, { "retry-after": "3" })).rejects.toMatchObject({
      retryable: true,
      retryAfterMs: 3000,
    });
    await expect(reply(503, { "retry-after-ms": "250" })).rejects.toMatchObject({
      retryable: true,
      retryAfterMs: 250,
    });
    await expect(reply(401)).rejects.toMatchObject({ retryable: false, status: 401 });
  });

  it("treats a failed connection as retryable", async () => {
    const failing: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };

    await expect(first(failing)).rejects.toMatchObject({ name: "ModelError", retryable: true });
  });

  it("gives up on a server that goes silent", async () => {
    await expect(first(hangs, undefined, 20)).rejects.toMatchObject({
      retryable: true,
      message: expect.stringContaining("sent nothing"),
    });
  });

  it("passes a caller's abort through unchanged", async () => {
    const controller = new AbortController();
    const pending = first(hangs, controller.signal);
    controller.abort();

    await expect(pending).rejects.toThrow("cancelled");
  });
});
