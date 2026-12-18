import { describe, expect, it } from "vitest";
import { createOpenAiResponsesClient } from "./openai-responses.js";
import type { AssistantPart, Message, ModelEvent, ModelRequest } from "./types.js";

const REQUEST: ModelRequest = {
  system: "sys",
  messages: [{ role: "user", content: "hi" }],
  tools: [],
};

const ORIGIN = "http://responses.test/v1";
const noUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
const assistant = (content: AssistantPart[]): Message => ({
  role: "assistant",
  content,
  stopReason: "end",
  usage: noUsage,
});
const toolResult = (toolCallId: string, toolName: string, content: string): Message => ({
  role: "tool",
  toolCallId,
  toolName,
  content,
  isError: false,
});

interface Captured {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

/** Fake transport that replies with the given raw chunks and records every request. */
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
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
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
  options: { status?: number; effort?: "low" | "medium" | "high"; vision?: boolean } = {},
) {
  const { fetch, captured } = transport(chunks, options.status ?? 200);
  const client = createOpenAiResponsesClient({
    baseUrl: "http://responses.test/v1/",
    model: "gpt-test",
    fetch,
    headers: { authorization: "Bearer key" },
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.vision === undefined ? {} : { vision: options.vision }),
  });
  const events: ModelEvent[] = [];
  for await (const event of client.stream(request, new AbortController().signal)) {
    events.push(event);
  }
  return { events, captured };
}

const reasoningItem = {
  id: "rs_1",
  type: "reasoning",
  summary: [{ type: "summary_text", text: "先想清楚" }],
  encrypted_content: "encrypted-reasoning",
};

const messageItem = {
  id: "msg_1",
  type: "message",
  status: "completed",
  role: "assistant",
  phase: "final_answer",
  content: [{ type: "output_text", text: "答案", annotations: [] }],
};

const functionItem = {
  id: "fc_1",
  type: "function_call",
  status: "completed",
  call_id: "call_1",
  name: "shell_run",
  arguments: '{"command":"dir"}',
};

describe("createOpenAiResponsesClient", () => {
  it("streams ordered output items and carries their exact wire state in finish", async () => {
    const { events, captured } = await collect(
      [
        sse(
          { type: "response.reasoning_summary_text.delta", delta: "先想清楚" },
          { type: "response.output_item.done", output_index: 0, item: reasoningItem },
          { type: "response.output_text.delta", delta: "答案" },
          { type: "response.output_item.done", output_index: 1, item: messageItem },
          { type: "response.output_item.done", output_index: 2, item: functionItem },
          {
            type: "response.completed",
            response: {
              output: [
                { ...reasoningItem, encrypted_content: undefined },
                messageItem,
                functionItem,
              ],
              usage: {
                input_tokens: 21,
                output_tokens: 8,
                input_tokens_details: { cached_tokens: 5 },
              },
            },
          },
        ),
      ],
      {
        ...REQUEST,
        tools: [
          {
            name: "shell_run",
            description: "run",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
      { effort: "high" },
    );

    expect(captured[0]?.url).toBe("http://responses.test/v1/responses");
    expect(captured[0]?.body).toMatchObject({
      model: "gpt-test",
      instructions: "sys",
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
      reasoning: { effort: "high" },
      tools: [
        {
          type: "function",
          name: "shell_run",
          strict: false,
        },
      ],
    });
    expect(events).toEqual([
      { type: "thinking_delta", text: "先想清楚" },
      { type: "text_delta", text: "答案" },
      {
        type: "tool_call",
        call: { id: "call_1", name: "shell_run", arguments: { command: "dir" } },
      },
      {
        type: "finish",
        stopReason: "tool_calls",
        usage: { inputTokens: 21, outputTokens: 8, cachedInputTokens: 5 },
        content: [
          {
            type: "thinking",
            text: "先想清楚",
            source: "openai-responses",
            origin: ORIGIN,
            wire: reasoningItem,
          },
          {
            type: "text",
            text: "答案",
            source: "openai-responses",
            origin: ORIGIN,
            wire: messageItem,
          },
          {
            type: "tool_call",
            id: "call_1",
            name: "shell_run",
            arguments: { command: "dir" },
            source: "openai-responses",
            origin: ORIGIN,
            wire: functionItem,
          },
        ],
      },
    ]);
  });

  it("replays exact same-protocol items with encrypted reasoning and pairs the tool result", async () => {
    const content: AssistantPart[] = [
      {
        type: "thinking",
        text: "先想清楚",
        source: "openai-responses",
        origin: ORIGIN,
        wire: reasoningItem,
      },
      { type: "text", text: "答案", source: "openai-responses", origin: ORIGIN, wire: messageItem },
      {
        type: "tool_call",
        id: "call_1",
        name: "shell_run",
        arguments: { command: "dir" },
        source: "openai-responses",
        origin: ORIGIN,
        wire: functionItem,
      },
    ];
    const messages: Message[] = [
      { role: "user", content: "hi" },
      assistant(content),
      toolResult("call_1", "shell_run", "ok"),
      { role: "user", content: "next" },
    ];
    const { captured } = await collect(
      [
        sse(
          { type: "response.output_text.delta", delta: "done" },
          {
            type: "response.completed",
            response: { output: [], usage: { input_tokens: 1, output_tokens: 1 } },
          },
        ),
      ],
      { ...REQUEST, messages },
    );

    expect(captured[0]?.body.input).toEqual([
      { role: "user", content: "hi" },
      reasoningItem,
      messageItem,
      functionItem,
      { type: "function_call_output", call_id: "call_1", output: "ok" },
      { role: "user", content: "next" },
    ]);
  });

  it("does not send another protocol's opaque reasoning, but keeps interoperable text and calls", async () => {
    const messages: Message[] = [
      { role: "user", content: "hi" },
      assistant([
        {
          type: "thinking",
          text: "foreign",
          source: "anthropic",
          wire: { type: "thinking", thinking: "foreign", signature: "sig" },
        },
        { type: "text", text: "visible" },
        {
          type: "tool_call",
          id: "old_call",
          name: "file_read",
          arguments: { path: "a.ts" },
        },
      ]),
      toolResult("old_call", "file_read", "file"),
    ];
    const { captured } = await collect(
      [
        sse({
          type: "response.completed",
          response: { output: [], usage: { input_tokens: 1, output_tokens: 1 } },
        }),
      ],
      { ...REQUEST, messages },
    );

    expect(captured[0]?.body.input).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "visible" },
      {
        type: "function_call",
        call_id: "old_call",
        name: "file_read",
        arguments: '{"path":"a.ts"}',
      },
      { type: "function_call_output", call_id: "old_call", output: "file" },
    ]);
  });

  it("does not replay exact items to another endpoint, falling back to visible interoperable state", async () => {
    const messages: Message[] = [
      { role: "user", content: "hi" },
      assistant([
        {
          type: "thinking",
          text: "hidden",
          source: "openai-responses",
          origin: "https://other.example/v1",
          wire: reasoningItem,
        },
        {
          type: "text",
          text: "visible",
          source: "openai-responses",
          origin: "https://other.example/v1",
          wire: messageItem,
        },
        {
          type: "tool_call",
          id: "call_1",
          name: "shell_run",
          arguments: { command: "dir" },
          source: "openai-responses",
          origin: "https://other.example/v1",
          wire: functionItem,
        },
      ]),
      toolResult("call_1", "shell_run", "ok"),
    ];
    const { captured } = await collect(
      [
        sse({
          type: "response.completed",
          response: { output: [], usage: { input_tokens: 1, output_tokens: 1 } },
        }),
      ],
      { ...REQUEST, messages },
    );

    expect(captured[0]?.body.input).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "visible" },
      {
        type: "function_call",
        call_id: "call_1",
        name: "shell_run",
        arguments: '{"command":"dir"}',
      },
      { type: "function_call_output", call_id: "call_1", output: "ok" },
    ]);
  });

  it("repairs interrupted tool chains and drops orphaned outputs before sending", async () => {
    const messages: Message[] = [
      { role: "user", content: "hi" },
      toolResult("orphan", "x", "drop me"),
      assistant([
        { type: "tool_call", id: "missing", name: "shell_run", arguments: { command: "dir" } },
      ]),
      { role: "user", content: "continue" },
    ];
    const { captured } = await collect(
      [
        sse({
          type: "response.completed",
          response: { output: [], usage: { input_tokens: 1, output_tokens: 1 } },
        }),
      ],
      { ...REQUEST, messages },
    );

    expect(captured[0]?.body.input).toEqual([
      { role: "user", content: "hi" },
      {
        type: "function_call",
        call_id: "missing",
        name: "shell_run",
        arguments: '{"command":"dir"}',
      },
      {
        type: "function_call_output",
        call_id: "missing",
        output: "(no result: the call was interrupted before it finished)",
      },
      { role: "user", content: "continue" },
    ]);
  });

  it("encodes user and tool images as input_image content when the model can see", async () => {
    const image = { mediaType: "image/png" as const, data: "aW1hZ2U=" };
    const messages: Message[] = [
      { role: "user", content: "look", images: [image] },
      assistant([{ type: "tool_call", id: "shot", name: "browser_screenshot", arguments: {} }]),
      {
        role: "tool",
        toolCallId: "shot",
        toolName: "browser_screenshot",
        content: "截图",
        images: [image],
        isError: false,
      },
    ];
    const { captured } = await collect(
      [
        sse({
          type: "response.completed",
          response: { output: [], usage: { input_tokens: 1, output_tokens: 1 } },
        }),
      ],
      { ...REQUEST, messages },
      { vision: true },
    );

    expect(captured[0]?.body.input).toEqual([
      {
        role: "user",
        content: [
          { type: "input_text", text: "look" },
          { type: "input_image", image_url: "data:image/png;base64,aW1hZ2U=" },
        ],
      },
      {
        type: "function_call",
        call_id: "shot",
        name: "browser_screenshot",
        arguments: "{}",
      },
      {
        type: "function_call_output",
        call_id: "shot",
        output: [
          { type: "input_text", text: "截图" },
          { type: "input_image", image_url: "data:image/png;base64,aW1hZ2U=" },
        ],
      },
    ]);
  });

  it("treats max-output incompleteness as a length finish", async () => {
    const { events } = await collect([
      sse({
        type: "response.incomplete",
        response: {
          output: [],
          incomplete_details: { reason: "max_output_tokens" },
          usage: { input_tokens: 2, output_tokens: 9 },
        },
      }),
    ]);
    expect(events.at(-1)).toMatchObject({ type: "finish", stopReason: "length" });
  });

  it("classifies context-length failures from the error body", async () => {
    const { fetch } = transport(["context_length_exceeded: prompt is too long"], 400);
    const client = createOpenAiResponsesClient({
      baseUrl: "http://responses.test/v1",
      model: "gpt-test",
      fetch,
    });
    const collectEvents = async () => {
      for await (const event of client.stream(REQUEST, new AbortController().signal)) void event;
    };
    await expect(collectEvents()).rejects.toMatchObject({
      status: 400,
      contextLength: true,
      retryable: false,
    });
  });

  it("keeps refusal text from the final message item", async () => {
    const refusal = {
      id: "msg_refusal",
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "refusal", refusal: "不能帮助这个请求" }],
    };
    const { events } = await collect([
      sse(
        { type: "response.refusal.delta", delta: "不能帮助这个请求" },
        { type: "response.output_item.done", output_index: 0, item: refusal },
        {
          type: "response.completed",
          response: { output: [], usage: { input_tokens: 1, output_tokens: 1 } },
        },
      ),
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "finish",
      content: [{ type: "text", text: "不能帮助这个请求", wire: refusal }],
    });
  });
});
