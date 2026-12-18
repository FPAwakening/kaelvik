import type { Checkpoint } from "./context.js";
import type { VerifyProgress, VerifyReport } from "./verify.js";

export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** The input tokens that read from the provider's prompt cache. */
  cachedInputTokens: number;
  /** The input tokens that wrote into the provider's prompt cache, when the provider says (Anthropic's cache_creation); absent, not zero, when it does not. */
  cachedWriteTokens?: number;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema describing the arguments object. */
  parameters: JsonObject;
  /** The tool produces pictures; hide it from a model explicitly declared unable to see them. */
  requiresVision?: boolean;
  /**
   * Present in the host's authoritative catalog but not offered to the model yet.
   * The engine uses the entry for validation and policy while keeping its schema out of the request.
   */
  deferred?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: JsonObject;
  /** Raw argument text when the model produced something that is not a JSON object. */
  invalidArguments?: string;
}

export interface ToolOutcome {
  content: string;
  isError: boolean;
  /** Pictures produced by the call, as base64. They are sent to the model; never put them in details. */
  images?: ImagePart[];
  /** Extra evidence for the host and the user. It is stored with the result but never sent to the model. */
  details?: JsonObject;
}

export type ModelProtocol = "anthropic" | "openai-compatible" | "openai-responses";

/** Protocol state carried with an assistant part; opaque outside its owning model client. */
export interface ProtocolWire {
  source?: ModelProtocol;
  wire?: JsonObject;
  /** Endpoint the opaque wire came from; it may be replayed only to the same one. */
  origin?: string;
}

export interface TextPart extends ProtocolWire {
  type: "text";
  text: string;
}

export interface ToolCallPart extends ToolCall, ProtocolWire {
  type: "tool_call";
}

/**
 * Reasoning produced as part of an assistant turn. `wire` is opaque
 * protocol state needed to echo the turn correctly; hosts may show `text`,
 * but must never interpret, edit, or send `wire` to another provider.
 */
export interface ThinkingPart extends ProtocolWire {
  type: "thinking";
  text: string;
  source: ModelProtocol;
  wire: JsonObject;
}

export type AssistantPart = TextPart | ToolCallPart | ThinkingPart;

export type StopReason = "end" | "tool_calls" | "length";

/** A picture the user attached, as base64. */
export interface ImagePart {
  /** e.g. "image/png". */
  mediaType: string;
  data: string;
}

export interface UserMessage {
  role: "user";
  content: string;
  /** Pictures sent along with the text, for models that can see. */
  images?: ImagePart[];
  /**
   * Added by the engine, not typed by the person: asks the model to carry on
   * after its reply was cut off by the output limit. Hosts do not show it.
   */
  continuation?: boolean;
  /**
   * Set on the message that hands a failed automatic verification back to the
   * model (always together with `continuation`): what the checks found.
   */
  verification?: VerifyReport;
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantPart[];
  stopReason: StopReason;
  usage: Usage;
  /** On the reply that ended a run: how the automatic verification after it came out. */
  verification?: VerifyReport;
}

export interface ToolMessage {
  role: "tool";
  toolCallId: string;
  toolName: string;
  content: string;
  /** Pictures the tool produced, sent to the model with its result. */
  images?: ImagePart[];
  isError: boolean;
  details?: JsonObject;
}

export type Message = UserMessage | AssistantMessage | ToolMessage;

export interface ModelRequest {
  system: string;
  messages: readonly Message[];
  tools: readonly ToolDefinition[];
}

export type ModelEvent =
  | { type: "text_delta"; text: string }
  /** Reasoning the model chose to stream before its reply; shown live, then kept in the assistant turn where the protocol requires it. */
  | { type: "thinking_delta"; text: string }
  | { type: "tool_call"; call: ToolCall }
  | {
      type: "finish";
      stopReason: StopReason;
      usage: Usage;
      /** The complete assistant content in the order the protocol produced it. */
      content?: readonly AssistantPart[];
    };

/**
 * The only way the engine reaches a model. Implementations must take their
 * transport from the host: the engine never opens a connection on its own.
 */
export interface ModelClient {
  /**
   * Whether the host knows this model can see images. `undefined` means the
   * host does not know (an organization gateway, for example); only `false`
   * hides tools marked as requiring vision.
   */
  vision?: boolean;
  /** What to call this model when a run reports switching to or from it. */
  name?: string;
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent>;
}

/**
 * The only way the engine causes side effects. Authorization, sandboxing and
 * auditing all live behind this boundary; a refusal comes back as an outcome
 * with `isError` set so the model can adapt.
 */
export interface ToolGateway {
  list(): Promise<readonly ToolDefinition[]>;
  invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome>;
}

export type RunEndReason =
  | "completed"
  | "length"
  | "max_turns"
  /** The same call kept giving the same result; see `RunOptions.repeats`. */
  | "stalled"
  | "aborted"
  /** The host's budget check refused to spend more; see `RunOptions.budget`. */
  | "budget"
  | "error";

export type AgentEvent =
  | { type: "turn_start"; turn: number }
  | { type: "text_delta"; text: string }
  /** Reasoning the model chose to stream; the completed turn carries the corresponding thinking part where the protocol produced one. */
  | { type: "thinking_delta"; text: string }
  /** The model request failed and is being tried again; text streamed in this turn so far is void. */
  | { type: "retry"; attempt: number; delayMs: number; reason: string }
  /** Retries on the model ran out and the run moved to a configured backup; this turn's text so far is void. */
  | { type: "model_fallback"; model: string }
  | { type: "assistant_message"; message: AssistantMessage }
  | { type: "tool_start"; call: ToolCall }
  | { type: "tool_end"; call: ToolCall; outcome: ToolOutcome }
  /** The operation in flight was cut short because the person steered a message in; it is delivered next. */
  | { type: "interrupted" }
  /** A turn's tool calls are all answered; the transcript is valid to store or send again. */
  | { type: "turn_end"; messages: readonly Message[]; checkpoint?: Checkpoint }
  /** Older messages were replaced by a summary in what the model sees; the transcript itself is intact. */
  | { type: "compaction"; summarized: number; fallback: boolean }
  /** Automatic verification after the agent's edits: progress, then one `end` with the round's report. */
  | {
      type: "verify";
      round: number;
      maxRounds: number;
      step: VerifyProgress | { phase: "end"; report: VerifyReport };
    }
  | {
      type: "run_end";
      reason: RunEndReason;
      messages: readonly Message[];
      usage: Usage;
      checkpoint?: Checkpoint;
      error?: string;
      /** The abort was the person pausing: the run can be carried on afterwards. */
      paused?: boolean;
      /** The last automatic verification of this run, when one ran. */
      verification?: VerifyReport;
    };

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  const cachedWriteTokens = (a.cachedWriteTokens ?? 0) + (b.cachedWriteTokens ?? 0);
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    ...(cachedWriteTokens > 0 ? { cachedWriteTokens } : {}),
  };
}
