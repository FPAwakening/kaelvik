import { ModelError, mentionsContextLength } from "./errors.js";
import { messagesForVision } from "./images.js";
import { count, isRecord, parseChunk, retryAfter, sseData, watched } from "./openai-compatible.js";
import type {
  AssistantPart,
  JsonObject,
  Message,
  ModelClient,
  ModelEvent,
  ModelRequest,
  ToolCall,
  Usage,
} from "./types.js";

export interface OpenAiResponsesOptions {
  /** Base URL up to and including the version segment, e.g. `https://api.openai.com/v1`. */
  baseUrl: string;
  model: string;
  /** Transport supplied by the host; the engine never opens a connection on its own. */
  fetch: typeof fetch;
  headers?: Readonly<Record<string, string>>;
  /** How hard the model should think, for reasoning models. Left out when absent. */
  effort?: "low" | "medium" | "high";
  idleTimeoutMs?: number;
  /** The most the model may write in one reply, sent as `max_output_tokens`. */
  maxOutputTokens?: number;
  /** Whether the host knows the model can see images. Undefined means unknown, not refusal. */
  vision?: boolean;
}

/** Client for the OpenAI Responses streaming protocol. */
export function createOpenAiResponsesClient(options: OpenAiResponsesOptions): ModelClient {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/responses`;
  return {
    ...(options.vision === undefined ? {} : { vision: options.vision }),
    stream: (request: ModelRequest, signal: AbortSignal) =>
      watched(options.idleTimeoutMs ?? 120_000, signal, (inner, alive) =>
        exchange(url, options, request, inner, alive),
      ),
  };
}

/** Endpoint identity allowed to receive opaque items again. Credentials, query and trailing slashes are not part of it. */
function endpointKey(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return baseUrl.replace(/\/+$/, "");
  }
}

async function* exchange(
  url: string,
  options: OpenAiResponsesOptions,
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
    body: JSON.stringify(buildBody(options, request)),
    signal,
  });
  alive();
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    const { status } = response;
    const retryAfterMs = retryAfter(response.headers);
    throw new ModelError(`Model request failed with status ${status}: ${detail}`, {
      status,
      retryable: status === 408 || status === 429 || status >= 500,
      contextLength: mentionsContextLength(detail),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  }
  if (response.body === null) {
    throw new ModelError("Model response had no body.", { retryable: true });
  }

  /** Final output items by output_index; item.done carries the completed encrypted reasoning. */
  const doneItems = new Map<number, JsonObject>();
  let final: Record<string, unknown> | undefined;
  let finalEvent: "completed" | "incomplete" | undefined;

  for await (const data of sseData(response.body)) {
    alive();
    if (data === "[DONE]") break;
    const event = parseChunk(data);
    switch (event.type) {
      case "response.output_text.delta":
      case "response.refusal.delta": {
        if (typeof event.delta === "string" && event.delta !== "") {
          yield { type: "text_delta", text: event.delta };
        }
        break;
      }
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta": {
        if (typeof event.delta === "string" && event.delta !== "") {
          yield { type: "thinking_delta", text: event.delta };
        }
        break;
      }
      case "response.output_item.done": {
        if (isRecord(event.item) && typeof event.output_index === "number") {
          doneItems.set(event.output_index, event.item as JsonObject);
        }
        break;
      }
      case "response.completed":
      case "response.incomplete": {
        if (isRecord(event.response)) {
          final = event.response;
          finalEvent = event.type === "response.completed" ? "completed" : "incomplete";
        }
        break;
      }
      case "response.failed": {
        const detail =
          isRecord(event.response) && isRecord(event.response.error)
            ? String(event.response.error.message ?? event.response.error.code ?? "unknown")
            : "unknown";
        throw new ModelError(`Model response failed: ${detail}`, { retryable: true });
      }
      case "error": {
        throw new ModelError(
          `Model stream reported an error: ${String(event.message ?? "unknown")}`,
          {
            retryable: true,
          },
        );
      }
      default:
        break;
    }
    if (final !== undefined) break;
  }

  if (final === undefined || finalEvent === undefined) {
    throw new ModelError("Model stream ended before the response was complete.", {
      retryable: true,
    });
  }
  const incomplete = isRecord(final.incomplete_details) ? final.incomplete_details : {};
  const incompleteReason = typeof incomplete.reason === "string" ? incomplete.reason : "";
  if (finalEvent === "incomplete" && incompleteReason !== "max_output_tokens") {
    throw new ModelError(`Model response ended incomplete: ${incompleteReason || "unknown"}.`);
  }

  const usage = readUsage(isRecord(final.usage) ? final.usage : {});
  const output = outputItems(final, doneItems);
  const { parts, calls } = partsOf(output, endpointKey(options.baseUrl));
  for (const call of calls) {
    yield { type: "tool_call", call };
  }
  yield {
    type: "finish",
    stopReason: finalEvent === "incomplete" ? "length" : calls.length > 0 ? "tool_calls" : "end",
    usage,
    content: parts,
  };
}

function readUsage(raw: Record<string, unknown>): Usage {
  const input = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : {};
  return {
    inputTokens: count(raw.input_tokens),
    outputTokens: count(raw.output_tokens),
    cachedInputTokens: count(input.cached_tokens),
  };
}

/** Prefer item.done over the completed response's summary of the same output item. */
function outputItems(
  response: Record<string, unknown>,
  done: ReadonlyMap<number, JsonObject>,
): JsonObject[] {
  const output = Array.isArray(response.output)
    ? response.output.filter(isRecord).map((item) => item as JsonObject)
    : [];
  if (output.length > 0) {
    return output.map((item, index) => clone(done.get(index) ?? item));
  }
  return [...done.entries()].sort(([a], [b]) => a - b).map(([, item]) => clone(item));
}

function partsOf(
  items: readonly JsonObject[],
  origin: string,
): { parts: AssistantPart[]; calls: ToolCall[] } {
  const parts: AssistantPart[] = [];
  const calls: ToolCall[] = [];
  for (const [index, item] of items.entries()) {
    if (item.type === "reasoning") {
      parts.push({
        type: "thinking",
        text: reasoningText(item),
        source: "openai-responses",
        origin,
        wire: clone(item),
      });
      continue;
    }
    if (item.type === "message") {
      const text = messageText(item);
      if (text !== "") {
        parts.push({ type: "text", text, source: "openai-responses", origin, wire: clone(item) });
      }
      continue;
    }
    if (item.type === "function_call") {
      const raw = typeof item.arguments === "string" ? item.arguments : "";
      const id =
        typeof item.call_id === "string" && item.call_id !== ""
          ? item.call_id
          : typeof item.id === "string" && item.id !== ""
            ? item.id
            : `call_${index}`;
      const name = typeof item.name === "string" ? item.name : "";
      const parsed = parseArguments(raw);
      const call: ToolCall =
        parsed === undefined
          ? { id, name, arguments: {}, invalidArguments: raw }
          : { id, name, arguments: parsed };
      calls.push(call);
      parts.push({
        type: "tool_call",
        ...call,
        source: "openai-responses",
        origin,
        wire: clone(item),
      });
    }
  }
  return { parts, calls };
}

function messageText(item: JsonObject): string {
  if (!Array.isArray(item.content)) return "";
  let text = "";
  for (const value of item.content) {
    if (!isRecord(value)) continue;
    if (value.type === "output_text" && typeof value.text === "string") {
      text += value.text;
    }
    if (value.type === "refusal" && typeof value.refusal === "string") {
      text += value.refusal;
    }
  }
  return text;
}

function reasoningText(item: JsonObject): string {
  const sections: string[] = [];
  for (const group of [item.summary, item.content]) {
    if (!Array.isArray(group)) continue;
    for (const value of group) {
      if (isRecord(value) && typeof value.text === "string") sections.push(value.text);
    }
    if (sections.length > 0) break;
  }
  return sections.join(String.fromCharCode(10));
}

function parseArguments(raw: string): JsonObject | undefined {
  if (raw.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? (parsed as JsonObject) : undefined;
  } catch {
    return undefined;
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function buildBody(
  options: OpenAiResponsesOptions,
  request: ModelRequest,
): Record<string, unknown> {
  return {
    model: options.model,
    instructions: request.system,
    input: toWire(
      messagesForVision(request.messages, options.vision),
      endpointKey(options.baseUrl),
    ),
    stream: true,
    // Kaelvik keeps and replays conversation state itself; there is no server-side copy to keep.
    store: false,
    include: ["reasoning.encrypted_content"],
    ...(options.effort === undefined ? {} : { reasoning: { effort: options.effort } }),
    ...(options.maxOutputTokens === undefined
      ? {}
      : { max_output_tokens: options.maxOutputTokens }),
    ...(request.tools.length === 0
      ? {}
      : {
          tools: request.tools.map((tool) => ({
            type: "function",
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            strict: false,
          })),
        }),
  };
}

/** Says that a call has no result, for a call whose result is missing from the transcript. */
const MISSING_RESULT = "(no result: the call was interrupted before it finished)";

/**
 * Converts the transcript to Responses input items. Exact output items produced
 * by this protocol are replayed intact; older or foreign turns are rebuilt in
 * the interoperable shape. Broken tool chains are repaired because the API
 * expects every function_call to have its function_call_output.
 */
export function toWire(messages: readonly Message[], origin: string): JsonObject[] {
  const items: JsonObject[] = [];
  const open: string[] = [];
  const close = () => {
    for (const id of open) {
      items.push({ type: "function_call_output", call_id: id, output: MISSING_RESULT });
    }
    open.length = 0;
  };
  for (const message of messages) {
    if (message.role === "user") {
      close();
      items.push(userInput(message));
      continue;
    }
    if (message.role === "assistant") {
      close();
      const produced = assistantItems(message, origin);
      items.push(...produced);
      for (const item of produced) {
        if (item.type !== "function_call") continue;
        const id =
          typeof item.call_id === "string" && item.call_id !== ""
            ? item.call_id
            : typeof item.id === "string" && item.id !== ""
              ? item.id
              : undefined;
        if (id !== undefined) open.push(id);
      }
      continue;
    }
    const index = open.indexOf(message.toolCallId);
    if (index === -1) continue;
    open.splice(index, 1);
    items.push({
      type: "function_call_output",
      call_id: message.toolCallId,
      output: toolOutput(message),
    });
  }
  close();
  return items;
}

function userInput(message: Extract<Message, { role: "user" }>): JsonObject {
  const images = message.images ?? [];
  if (images.length === 0) return { role: "user", content: message.content };
  return {
    role: "user",
    content: [
      ...(message.content === "" ? [] : [{ type: "input_text", text: message.content }]),
      ...images.map((image) => ({
        type: "input_image",
        image_url: `data:${image.mediaType};base64,${image.data}`,
      })),
    ],
  };
}

function toolOutput(message: Extract<Message, { role: "tool" }>): string | JsonObject[] {
  const images = message.images ?? [];
  if (images.length === 0) return message.content;
  return [
    { type: "input_text", text: message.content === "" ? "(no output)" : message.content },
    ...images.map((image) => ({
      type: "input_image",
      image_url: `data:${image.mediaType};base64,${image.data}`,
    })),
  ];
}

function assistantItems(
  message: Extract<Message, { role: "assistant" }>,
  origin: string,
): JsonObject[] {
  const items: JsonObject[] = [];
  let text = "";
  const flush = () => {
    if (text === "") return;
    items.push({ role: "assistant", content: text });
    text = "";
  };
  for (const part of message.content) {
    if (part.source === "openai-responses" && part.origin === origin && part.wire !== undefined) {
      flush();
      items.push(clone(part.wire));
      continue;
    }
    if (part.type === "text") {
      text += part.text;
      continue;
    }
    if (part.type === "thinking") {
      // Another protocol's opaque reasoning never crosses into this one.
      flush();
      continue;
    }
    flush();
    items.push({
      type: "function_call",
      call_id: part.id,
      name: part.name,
      arguments: part.invalidArguments ?? JSON.stringify(part.arguments),
    });
  }
  flush();
  return items;
}
