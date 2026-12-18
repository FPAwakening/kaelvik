import { ModelError, mentionsContextLength } from "./errors.js";
import { messagesForVision } from "./images.js";
import {
  emptyUsage,
  type ImagePart,
  type JsonObject,
  type Message,
  type ModelClient,
  type ModelEvent,
  type ModelRequest,
  type ThinkingPart,
  type ToolCall,
  type Usage,
} from "./types.js";

export interface OpenAiCompatibleOptions {
  /** Base URL up to and including the version segment, e.g. `http://127.0.0.1:9000/v1`. */
  baseUrl: string;
  model: string;
  /**
   * Transport supplied by the host. Required on purpose: the engine must not
   * decide for itself how to reach the network.
   */
  fetch: typeof fetch;
  headers?: Readonly<Record<string, string>>;
  /** How hard the model should think, for endpoints that take `reasoning_effort`. Left out when absent. */
  effort?: "low" | "medium" | "high";
  /** Longest silence tolerated before the request is given up as stalled. Defaults to two minutes. */
  idleTimeoutMs?: number;
  /** The most the model may write in one reply, sent as `max_tokens`. Left to the server when absent. */
  maxOutputTokens?: number;
  /** Whether the host knows the model can see images. Undefined means unknown, not refusal. */
  vision?: boolean;
}

interface PendingCall {
  id: string;
  name: string;
  arguments: string;
}

/** Client for servers that speak the OpenAI chat completions streaming protocol. */
export function createOpenAiCompatibleClient(options: OpenAiCompatibleOptions): ModelClient {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  return {
    ...(options.vision === undefined ? {} : { vision: options.vision }),
    stream: (request: ModelRequest, signal: AbortSignal) =>
      watched(options.idleTimeoutMs ?? 120_000, signal, (inner, alive) =>
        exchange(url, options, request, inner, alive),
      ),
  };
}

/**
 * Runs one exchange with a model under a watchdog. A request that goes quiet
 * is cancelled rather than left hanging: the timer restarts whenever `alive`
 * is called. Failures come out as `ModelError`s that say whether to retry.
 */
export async function* watched(
  idleMs: number,
  signal: AbortSignal,
  run: (signal: AbortSignal, alive: () => void) => AsyncGenerator<ModelEvent>,
): AsyncGenerator<ModelEvent> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener("abort", cancel, { once: true });
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      controller.abort();
    }, idleMs);
  };
  try {
    alive();
    yield* run(controller.signal, alive);
  } catch (error) {
    if (stalled) {
      const seconds = Math.round(idleMs / 1000);
      throw new ModelError(`Model sent nothing for ${seconds} seconds.`, { retryable: true });
    }
    if (signal.aborted || error instanceof ModelError) {
      throw error;
    }
    // Anything else at this point is the connection failing underneath us.
    const reason = error instanceof Error ? error.message : String(error);
    throw new ModelError(`Model connection failed: ${reason}`, { retryable: true });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

async function* exchange(
  url: string,
  options: OpenAiCompatibleOptions,
  request: ModelRequest,
  signal: AbortSignal,
  alive: () => void,
): AsyncGenerator<ModelEvent> {
  const response = await options.fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "text/event-stream",
      ...options.headers,
    },
    body: JSON.stringify(
      buildBody(options.model, request, options.effort, options.maxOutputTokens, options.vision),
    ),
    signal,
  });
  alive();
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    const { status } = response;
    const retryAfterMs = retryAfter(response.headers);
    throw new ModelError(`Model request failed with status ${status}: ${detail}`, {
      status,
      retryable: status === 408 || status === 425 || status === 429 || status >= 500,
      contextLength: mentionsContextLength(detail),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  }
  if (response.body === null) {
    throw new ModelError("Model response had no body.", { retryable: true });
  }

  const pending = new Map<number, PendingCall>();
  const output: (
    | { kind: "thinking"; field: "reasoning_content" | "reasoning"; text: string }
    | { kind: "text"; text: string }
  )[] = [];
  const addOutput = (piece: (typeof output)[number]) => {
    const last = output.at(-1);
    if (piece.kind === "thinking" && last?.kind === "thinking" && last.field === piece.field) {
      last.text += piece.text;
    } else if (piece.kind === "text" && last?.kind === "text") {
      last.text += piece.text;
    } else {
      output.push({ ...piece });
    }
  };
  let finishReason: string | undefined;
  let usage = emptyUsage();

  for await (const data of sseData(response.body)) {
    alive();
    if (data === "[DONE]") {
      break;
    }
    const chunk = parseChunk(data);
    if (isRecord(chunk.usage)) {
      usage = readUsage(chunk.usage);
    }
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
    if (!isRecord(choice)) {
      continue;
    }
    if (isRecord(choice.delta)) {
      const { content, tool_calls: toolCalls } = choice.delta;
      // Reasoning models stream their chain of thought as reasoning_content
      // (DeepSeek, GLM) or reasoning (some OpenAI-compatible gateways).
      const thinking =
        typeof choice.delta.reasoning_content === "string"
          ? choice.delta.reasoning_content
          : choice.delta.reasoning;
      if (typeof thinking === "string" && thinking !== "") {
        const field =
          typeof choice.delta.reasoning_content === "string" ? "reasoning_content" : "reasoning";
        addOutput({ kind: "thinking", field, text: thinking });
        yield { type: "thinking_delta", text: thinking };
      }
      if (typeof content === "string" && content !== "") {
        addOutput({ kind: "text", text: content });
        yield { type: "text_delta", text: content };
      }
      if (Array.isArray(toolCalls)) {
        for (const fragment of toolCalls) {
          mergeToolCall(pending, fragment);
        }
      }
    }
    if (typeof choice.finish_reason === "string") {
      finishReason = choice.finish_reason;
    }
  }

  if (finishReason === undefined) {
    throw new ModelError("Model stream ended before the reply was complete.", { retryable: true });
  }
  const calls = [...pending.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, call]) => toToolCall(index, call));
  for (const call of calls) {
    yield { type: "tool_call", call };
  }
  const content = [
    ...output.map((piece) =>
      piece.kind === "thinking"
        ? {
            type: "thinking" as const,
            text: piece.text,
            source: "openai-compatible" as const,
            wire: { [piece.field]: piece.text },
          }
        : { type: "text" as const, text: piece.text },
    ),
    ...calls.map((call) => ({ type: "tool_call" as const, ...call })),
  ];
  yield {
    type: "finish",
    stopReason: finishReason === "length" ? "length" : calls.length > 0 ? "tool_calls" : "end",
    usage,
    content,
  };
}

/** Reads how long the server asked us to wait: milliseconds, seconds, or a date. */
export function retryAfter(headers: Headers): number | undefined {
  const millis = Number(headers.get("retry-after-ms"));
  if (headers.has("retry-after-ms") && Number.isFinite(millis)) {
    return Math.max(0, millis);
  }
  const value = headers.get("retry-after");
  if (value === null) {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function buildBody(
  model: string,
  request: ModelRequest,
  effort?: OpenAiCompatibleOptions["effort"],
  maxOutputTokens?: number,
  vision?: boolean,
): Record<string, unknown> {
  return {
    model,
    ...(effort === undefined ? {} : { reasoning_effort: effort }),
    ...(maxOutputTokens === undefined ? {} : { max_tokens: maxOutputTokens }),
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: "system", content: request.system },
      ...joined(withToolImages(messagesForVision(request.messages, vision))).map((message) =>
        toWire(message, request.tools.length > 0),
      ),
    ],
    ...(request.tools.length === 0
      ? {}
      : {
          tools: request.tools.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          })),
        }),
  };
}

/**
 * OpenAI-compatible tool results are text in the interoperable protocol. Put
 * pictures a tool produced into a user message after the contiguous block of
 * results instead; `joined` then merges it with what the person said next on
 * strict gateways that refuse consecutive user messages.
 */
function withToolImages(messages: readonly Message[]): Message[] {
  const out: Message[] = [];
  let images: ImagePart[] = [];
  const flush = () => {
    if (images.length === 0) return;
    out.push({
      role: "user",
      content: "[Images produced by the tool results above.]",
      images,
    });
    images = [];
  };
  for (const message of messages) {
    if (message.role !== "tool") {
      flush();
      out.push(message);
      continue;
    }
    out.push(message);
    images = [...images, ...(message.images ?? [])];
  }
  flush();
  return out;
}

/** Strict gateways answer 400 to two user messages in a row, which context compression can leave behind; join them. */
function joined(messages: readonly Message[]): Message[] {
  const merged: Message[] = [];
  for (const message of messages) {
    const previous = merged.at(-1);
    if (message.role === "user" && previous?.role === "user") {
      merged[merged.length - 1] = {
        role: "user",
        content: `${previous.content}

${message.content}`,
        images: [...(previous.images ?? []), ...(message.images ?? [])],
      };
    } else {
      merged.push(message);
    }
  }
  return merged;
}

function toWire(message: Message, includeReasoning = false): Record<string, unknown> {
  if (message.role === "user") {
    if (message.images === undefined || message.images.length === 0) {
      return { role: "user", content: message.content };
    }
    return {
      role: "user",
      content: [
        { type: "text", text: message.content },
        ...message.images.map((image) => ({
          type: "image_url",
          image_url: { url: `data:${image.mediaType};base64,${image.data}` },
        })),
      ],
    };
  }
  if (message.role === "tool") {
    return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
  const text = message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
  const calls = message.content.filter((part) => part.type === "tool_call");
  const reasoning = reasoningForWire(message.content);
  return {
    role: "assistant",
    content: text === "" ? null : text,
    ...(includeReasoning && reasoning !== undefined ? reasoning : {}),
    ...(calls.length === 0
      ? {}
      : {
          tool_calls: calls.map((call) => ({
            id: call.id,
            type: "function",
            function: {
              name: call.name,
              arguments: call.invalidArguments ?? JSON.stringify(call.arguments),
            },
          })),
        }),
  };
}

/** Joins this turn's OpenAI-compatible reasoning fields for the same protocol family. */
function reasoningForWire(
  parts: readonly { type: string; source?: string; wire?: JsonObject }[],
): Record<string, string> | undefined {
  const pieces = parts.filter(
    (part): part is ThinkingPart => part.type === "thinking" && part.source === "openai-compatible",
  );
  const collect = (field: "reasoning_content" | "reasoning") =>
    pieces
      .map((part) => part.wire[field])
      .filter((text): text is string => typeof text === "string")
      .join("");
  const content = collect("reasoning_content");
  const fallback = collect("reasoning");
  const wire: Record<string, string> = {};
  if (content !== "") wire.reasoning_content = content;
  if (fallback !== "") wire.reasoning = fallback;
  return Object.keys(wire).length === 0 ? undefined : wire;
}

/** One SSE event larger than this is not a model answer, only a way to grow the host's memory. */
const SSE_LINE_CAP = 4 * 1024 * 1024;

export async function* sseData(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    if (buffer.length > SSE_LINE_CAP) {
      throw new ModelError("the model stream held a line over 4 MB without a break", {
        retryable: false,
      });
    }
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const data = dataOf(line);
      if (data !== undefined) {
        yield data;
      }
    }
  }
  const data = dataOf(buffer + decoder.decode());
  if (data !== undefined) {
    yield data;
  }
}

function dataOf(line: string): string | undefined {
  const trimmed = line.trim();
  return trimmed.startsWith("data:") ? trimmed.slice("data:".length).trim() : undefined;
}

export function parseChunk(data: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new ModelError("Model stream contained a chunk that is not valid JSON.", {
      retryable: true,
    });
  }
  if (!isRecord(parsed)) {
    throw new ModelError("Model stream contained a chunk that is not an object.", {
      retryable: true,
    });
  }
  return parsed;
}

function mergeToolCall(pending: Map<number, PendingCall>, fragment: unknown): void {
  if (!isRecord(fragment)) {
    return;
  }
  const index = typeof fragment.index === "number" ? fragment.index : pending.size;
  const call = pending.get(index) ?? { id: "", name: "", arguments: "" };
  if (typeof fragment.id === "string" && fragment.id !== "") {
    call.id = fragment.id;
  }
  if (isRecord(fragment.function)) {
    if (typeof fragment.function.name === "string") {
      call.name += fragment.function.name;
    }
    if (typeof fragment.function.arguments === "string") {
      call.arguments += fragment.function.arguments;
    }
  }
  pending.set(index, call);
}

function toToolCall(index: number, call: PendingCall): ToolCall {
  const id = call.id === "" ? `call_${index}` : call.id;
  const parsed = parseArguments(call.arguments);
  return parsed === undefined
    ? { id, name: call.name, arguments: {}, invalidArguments: call.arguments }
    : { id, name: call.name, arguments: parsed };
}

function parseArguments(raw: string): JsonObject | undefined {
  if (raw.trim() === "") {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? (parsed as JsonObject) : undefined;
  } catch {
    return undefined;
  }
}

function readUsage(raw: Record<string, unknown>): Usage {
  const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {};
  return {
    inputTokens: count(raw.prompt_tokens),
    outputTokens: count(raw.completion_tokens),
    cachedInputTokens: count(details.cached_tokens),
  };
}

export function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
