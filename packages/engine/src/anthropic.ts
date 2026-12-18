import { ModelError, mentionsContextLength } from "./errors.js";
import { messagesForVision } from "./images.js";
import { count, isRecord, parseChunk, retryAfter, sseData, watched } from "./openai-compatible.js";
import type {
  JsonObject,
  Message,
  ModelClient,
  ModelEvent,
  ModelRequest,
  StopReason,
  ToolCall,
} from "./types.js";

export interface AnthropicOptions {
  /** Base URL up to and including the version segment, e.g. `https://api.anthropic.com/v1`. */
  baseUrl: string;
  model: string;
  /** Transport supplied by the host; the engine never opens a connection on its own. */
  fetch: typeof fetch;
  /** Must carry the credential (`x-api-key`) and `anthropic-version`. */
  headers?: Readonly<Record<string, string>>;
  /** The most the model may write in one reply. */
  maxOutputTokens?: number;
  idleTimeoutMs?: number;
  /** Whether the host knows the model can see images. Undefined means unknown, not refusal. */
  vision?: boolean;
  /** How hard the model should think, mapped onto an extended-thinking budget. Left out when absent. */
  effort?: "low" | "medium" | "high";
}

/** Client for servers that speak the Anthropic Messages streaming protocol. */
export function createAnthropicClient(options: AnthropicOptions): ModelClient {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/messages`;
  return {
    ...(options.vision === undefined ? {} : { vision: options.vision }),
    stream: (request: ModelRequest, signal: AbortSignal) =>
      watched(options.idleTimeoutMs ?? 120_000, signal, (inner, alive) =>
        exchange(url, options, request, inner, alive),
      ),
  };
}

async function* exchange(
  url: string,
  options: AnthropicOptions,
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
      // 529 is this API's "overloaded".
      retryable: status === 408 || status === 429 || status >= 500,
      contextLength: mentionsContextLength(detail),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  }
  if (response.body === null) {
    throw new ModelError("Model response had no body.", { retryable: true });
  }

  /** Content blocks being assembled, by their position in the reply. */
  const blocks = new Map<number, StreamBlock>();
  let stop: string | undefined;
  let input = 0;
  let cached = 0;
  let created = 0;
  let output = 0;
  let finished = false;

  for await (const data of sseData(response.body)) {
    alive();
    const event = parseChunk(data);
    switch (event.type) {
      case "message_start": {
        const usage =
          isRecord(event.message) && isRecord(event.message.usage) ? event.message.usage : {};
        cached = count(usage.cache_read_input_tokens);
        created = count(usage.cache_creation_input_tokens);
        // Counted the way the rest of the engine counts: everything that was read, cached or not.
        input = count(usage.input_tokens) + cached + created;
        break;
      }
      case "content_block_start": {
        const block = isRecord(event.content_block) ? event.content_block : {};
        if (typeof event.index !== "number") break;
        const wire = { ...block } as JsonObject;
        if (block.type === "tool_use") {
          blocks.set(event.index, {
            kind: "tool",
            wire,
            id: typeof block.id === "string" ? block.id : `call_${event.index}`,
            name: typeof block.name === "string" ? block.name : "",
            json: "",
          });
        } else if (block.type === "thinking") {
          blocks.set(event.index, { kind: "thinking", wire });
        } else if (block.type === "redacted_thinking") {
          blocks.set(event.index, { kind: "redacted", wire });
        } else if (block.type === "text") {
          blocks.set(event.index, { kind: "text", wire });
        }
        break;
      }
      case "content_block_delta": {
        const delta = isRecord(event.delta) ? event.delta : {};
        const block = typeof event.index === "number" ? blocks.get(event.index) : undefined;
        if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text !== "") {
          if (block?.kind === "text") {
            block.wire.text = `${typeof block.wire.text === "string" ? block.wire.text : ""}${delta.text}`;
          }
          yield { type: "text_delta", text: delta.text };
        }
        if (
          delta.type === "thinking_delta" &&
          typeof delta.thinking === "string" &&
          delta.thinking !== ""
        ) {
          if (block?.kind === "thinking") {
            block.wire.thinking = `${typeof block.wire.thinking === "string" ? block.wire.thinking : ""}${delta.thinking}`;
          }
          yield { type: "thinking_delta", text: delta.thinking };
        }
        if (
          delta.type === "signature_delta" &&
          typeof delta.signature === "string" &&
          block?.kind === "thinking"
        ) {
          block.wire.signature = `${typeof block.wire.signature === "string" ? block.wire.signature : ""}${delta.signature}`;
        }
        if (
          delta.type === "input_json_delta" &&
          block?.kind === "tool" &&
          typeof delta.partial_json === "string"
        ) {
          block.json += delta.partial_json;
        }
        break;
      }
      case "message_delta": {
        if (isRecord(event.delta) && typeof event.delta.stop_reason === "string") {
          stop = event.delta.stop_reason;
        }
        if (isRecord(event.usage)) output = count(event.usage.output_tokens);
        break;
      }
      case "message_stop":
        finished = true;
        break;
      case "error": {
        const detail = isRecord(event.error)
          ? String(event.error.message ?? event.error.type)
          : "unknown";
        throw new ModelError(`Model stream reported an error: ${detail}`, { retryable: true });
      }
      default:
        // Pings and block ends carry nothing we need.
        break;
    }
    if (finished) break;
  }
  if (!finished || stop === undefined) {
    throw new ModelError("Model stream ended before the reply was complete.", { retryable: true });
  }
  const ordered = [...blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block);
  const parts = ordered.map((block) => {
    if (block.kind === "tool") {
      const call = toToolCall(block);
      block.wire.input = call.arguments;
      return { part: { type: "tool_call" as const, ...call }, call };
    }
    if (block.kind === "thinking") {
      return {
        part: {
          type: "thinking" as const,
          text: typeof block.wire.thinking === "string" ? block.wire.thinking : "",
          source: "anthropic" as const,
          wire: { ...block.wire },
        },
      };
    }
    if (block.kind === "redacted") {
      return {
        part: {
          type: "thinking" as const,
          text: "",
          source: "anthropic" as const,
          wire: { ...block.wire },
        },
      };
    }
    return {
      part: {
        type: "text" as const,
        text: typeof block.wire.text === "string" ? block.wire.text : "",
      },
    };
  });
  const calls: ToolCall[] = [];
  for (const item of parts) {
    if (item.call !== undefined) {
      calls.push(item.call);
      yield { type: "tool_call", call: item.call };
    }
  }
  const stopReason: StopReason =
    stop === "max_tokens" ? "length" : calls.length > 0 ? "tool_calls" : "end";
  yield {
    type: "finish",
    stopReason,
    usage: {
      inputTokens: input,
      outputTokens: output,
      cachedInputTokens: cached,
      ...(created > 0 ? { cachedWriteTokens: created } : {}),
    },
    content: parts
      .map(({ part }) => part)
      .filter((part) => part.type !== "text" || part.text !== ""),
  };
}

type StreamBlock =
  | { kind: "text" | "thinking" | "redacted"; wire: JsonObject }
  | { kind: "tool"; wire: JsonObject; id: string; name: string; json: string };

function toToolCall(call: { id: string; name: string; json: string }): ToolCall {
  if (call.json.trim() === "") return { id: call.id, name: call.name, arguments: {} };
  try {
    const parsed: unknown = JSON.parse(call.json);
    if (isRecord(parsed)) return { id: call.id, name: call.name, arguments: parsed as JsonObject };
  } catch {
    // Reported below as arguments that could not be read.
  }
  return { id: call.id, name: call.name, arguments: {}, invalidArguments: call.json };
}

/** At most this many cache breakpoints are honoured per request. */
const MAX_CACHE_BREAKPOINTS = 4;

function buildBody(options: AnthropicOptions, request: ModelRequest): Record<string, unknown> {
  const tools: Block[] = request.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
  const messages = toWire(messagesForVision(request.messages, options.vision));
  // The server caches the prefix up to each marked block: tools, then the
  // instructions, then the conversation. Marking the end of each lets a long
  // conversation be reread from cache every turn instead of paid in full.
  const ephemeral = { type: "ephemeral" };
  let budget = MAX_CACHE_BREAKPOINTS;
  const last = tools.at(-1);
  if (last !== undefined) {
    last.cache_control = ephemeral;
    budget--;
  }
  budget--; // the system prompt
  // The newest message, and the end of the previous user turn so the part
  // the last request already wrote to cache is read back from it.
  for (const index of cachePoints(messages).slice(0, Math.max(0, budget))) {
    const block = messages[index]?.content.at(-1);
    if (block !== undefined) block.cache_control = ephemeral;
  }
  const maxTokens = options.maxOutputTokens ?? defaultMaxOutputTokens(options.model);
  const thinking = thinkingBudget(options.effort, maxTokens);
  return {
    model: options.model,
    max_tokens: maxTokens,
    stream: true,
    system: [{ type: "text", text: request.system, cache_control: ephemeral }],
    messages,
    ...(tools.length === 0 ? {} : { tools }),
    ...(thinking === undefined ? {} : { thinking }),
  };
}

/**
 * The extended-thinking budget for an effort level, bounded so the reply
 * itself still has room: the API wants the budget below `max_tokens` and at
 * least 1024, so a small output cap means no thinking rather than a rejected
 * request.
 */
function thinkingBudget(
  effort: AnthropicOptions["effort"],
  maxTokens: number,
): { type: "enabled"; budget_tokens: number } | undefined {
  if (effort === undefined) return undefined;
  const target = { low: 1024, medium: 8192, high: 32768 }[effort];
  const budget = Math.min(target, maxTokens - 1024);
  return budget >= 1024 ? { type: "enabled", budget_tokens: budget } : undefined;
}

/** Indexes of the messages to mark for caching: the last one, then the user turn before it. */
function cachePoints(messages: readonly WireMessage[]): number[] {
  const points: number[] = [];
  for (let index = messages.length - 1; index >= 0 && points.length < 2; index--) {
    if (points.length === 0 || messages[index]?.role === "user") points.push(index);
  }
  return points;
}

/**
 * How much a reply may be when the profile does not say. Models of the
 * Claude 4 and 3.7 generation write far more than older ones; anything
 * unrecognized keeps the long-standing safe value.
 */
export function defaultMaxOutputTokens(model: string): number {
  const name = model.toLowerCase();
  if (/opus-4(?![.-]?[5-9])/.test(name)) return 32_000;
  // Generation 4 and later (`sonnet-4`, `sonnet-4-5`, `opus-4-1`, `sonnet-5`),
  // plus the first extended-thinking generation. The family name always comes first.
  if (/(sonnet|haiku|opus)-[4-9]|3[.-]7-sonnet/.test(name)) {
    return 64_000;
  }
  return 8192;
}

type Block = Record<string, unknown>;
type WireMessage = { role: "user" | "assistant"; content: Block[] };

/** Says that a call has no result, for a call whose result is missing from the transcript. */
const MISSING_RESULT = "(no result: the call was interrupted before it finished)";

/**
 * This protocol has only two speakers that must alternate, the first must
 * be the user, and tool results are spoken by the user. Results of calls
 * made in one reply are gathered into one user message, directly after it.
 * A transcript that does not quite fit, as one cut by a summary or an
 * interrupted run can be, is repaired rather than sent to be refused: a
 * result with no call is dropped, a call with no result gets one saying so.
 */
export function toWire(messages: readonly Message[]): WireMessage[] {
  const wire: WireMessage[] = [];
  const say = (role: "user" | "assistant", blocks: Block[]) => {
    if (blocks.length === 0) return;
    const last = wire.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else wire.push({ role, content: blocks });
  };
  /** Calls of the latest reply still waiting for their results. */
  let open: string[] = [];
  const close = () => {
    say(
      "user",
      open.map((id) => ({
        type: "tool_result",
        tool_use_id: id,
        content: MISSING_RESULT,
        is_error: true,
      })),
    );
    open = [];
  };
  for (const message of messages) {
    if (message.role === "tool") {
      if (!open.includes(message.toolCallId)) continue;
      open = open.filter((id) => id !== message.toolCallId);
      say("user", [
        {
          type: "tool_result",
          tool_use_id: message.toolCallId,
          // An empty result is not accepted; say that there was nothing.
          content:
            (message.images?.length ?? 0) === 0
              ? message.content === ""
                ? "(no output)"
                : message.content
              : [
                  ...(message.images ?? []).map((image) => ({
                    type: "image",
                    source: { type: "base64", media_type: image.mediaType, data: image.data },
                  })),
                  {
                    type: "text",
                    text: message.content === "" ? "(no output)" : message.content,
                  },
                ],
          ...(message.isError ? { is_error: true } : {}),
        },
      ]);
      continue;
    }
    // Results must follow their calls before anything else is said.
    close();
    if (message.role === "user") {
      say("user", [
        ...(message.images ?? []).map((image) => ({
          type: "image",
          source: { type: "base64", media_type: image.mediaType, data: image.data },
        })),
        // An empty text block is refused; a picture alone needs none.
        ...(message.content === "" && (message.images?.length ?? 0) > 0
          ? []
          : [{ type: "text", text: message.content === "" ? "(empty)" : message.content }]),
      ]);
    } else {
      const blocks = message.content.flatMap((part): Block[] => {
        if (part.type === "text") {
          return part.text === "" ? [] : [{ type: "text", text: part.text }];
        }
        if (part.type === "thinking") {
          return part.source === "anthropic" ? [{ ...part.wire }] : [];
        }
        return [{ type: "tool_use", id: part.id, name: part.name, input: part.arguments }];
      });
      if (wire.length === 0 && blocks.length > 0) {
        // The first speaker must be the user.
        say("user", [{ type: "text", text: "(continuing the conversation)" }]);
      }
      say("assistant", blocks);
      open = message.content.flatMap((part) => (part.type === "tool_call" ? [part.id] : []));
    }
  }
  close();
  return wire;
}
