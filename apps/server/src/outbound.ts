import { redactOutbound } from "@kaelvik/protocol";

/**
 * Outbound checking on the control plane (FR-SE-02): the gateway is the last
 * place a request passes on its way to a model, so every text inside it is
 * masked — credentials, personal identifiers, private addresses and the names
 * the organization's own policy lists. The shape of the request is kept; only
 * the sensitive spans change.
 */

function scrubText(value: unknown, domains: readonly string[], state: { count: number }): unknown {
  if (typeof value !== "string") return value;
  const masked = redactOutbound(value, domains);
  state.count += masked.count;
  return masked.text;
}

function scrubPart(part: unknown, domains: readonly string[], state: { count: number }): unknown {
  if (typeof part !== "object" || part === null) return part;
  const item = part as Record<string, unknown>;
  // The text half of a content part; images and other payloads cannot be scanned.
  if (typeof item.text === "string") {
    return { ...item, text: scrubText(item.text, domains, state) };
  }
  return item;
}

function scrubMessage(
  message: unknown,
  domains: readonly string[],
  state: { count: number },
): unknown {
  if (typeof message !== "object" || message === null) return message;
  const item = message as Record<string, unknown>;
  const calls = Array.isArray(item.tool_calls)
    ? item.tool_calls.map((call) => {
        if (typeof call !== "object" || call === null) return call;
        const record = call as Record<string, unknown>;
        const fn = record.function as Record<string, unknown> | undefined;
        // Arguments travel as one serialized string; masking inside it keeps it valid.
        return fn === undefined || typeof fn.arguments !== "string"
          ? call
          : {
              ...record,
              function: { ...fn, arguments: scrubText(fn.arguments, domains, state) },
            };
      })
    : item.tool_calls;
  return {
    ...item,
    content: Array.isArray(item.content)
      ? item.content.map((part) => scrubPart(part, domains, state))
      : scrubText(item.content, domains, state),
    ...(calls === undefined ? {} : { tool_calls: calls }),
  };
}

/** The body of `POST /v1/llm/chat/completions`, masked; `count` totals the masked spans. */
export function scrubChatBody(
  body: Record<string, unknown>,
  internalDomains: readonly string[],
): { body: Record<string, unknown>; count: number } {
  const state = { count: 0 };
  return {
    body: {
      ...body,
      system: scrubText(body.system, internalDomains, state),
      messages: Array.isArray(body.messages)
        ? body.messages.map((message) => scrubMessage(message, internalDomains, state))
        : body.messages,
    },
    count: state.count,
  };
}

/**
 * Deeply masks every string inside a tool input object. Anthropic tool_use
 * blocks carry their input as data, not one serialized string, so the scan
 * has to walk it; the shape is kept, only the sensitive spans change.
 */
function scrubDeep(value: unknown, domains: readonly string[], state: { count: number }): unknown {
  if (typeof value === "string") return scrubText(value, domains, state);
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, domains, state));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        scrubDeep(item, domains, state),
      ]),
    );
  }
  return value;
}

/**
 * One block of an Anthropic message. Thinking blocks are skipped on purpose:
 * the signed ones must reach the model byte for byte or it refuses them, and
 * the redacted ones are opaque.
 */
function scrubBlock(part: unknown, domains: readonly string[], state: { count: number }): unknown {
  if (typeof part !== "object" || part === null) return part;
  const item = part as Record<string, unknown>;
  if (item.type === "thinking" || item.type === "redacted_thinking") return item;
  if (typeof item.text === "string") {
    return { ...item, text: scrubText(item.text, domains, state) };
  }
  if (item.type === "tool_use" && typeof item.input === "object" && item.input !== null) {
    return { ...item, input: scrubDeep(item.input, domains, state) };
  }
  if (item.type === "tool_result") {
    return {
      ...item,
      content: Array.isArray(item.content)
        ? item.content.map((inner) => scrubBlock(inner, domains, state))
        : scrubText(item.content, domains, state),
    };
  }
  return item;
}

function scrubAnthropicMessage(
  message: unknown,
  domains: readonly string[],
  state: { count: number },
): unknown {
  if (typeof message !== "object" || message === null) return message;
  const item = message as Record<string, unknown>;
  return {
    ...item,
    content: Array.isArray(item.content)
      ? item.content.map((part) => scrubBlock(part, domains, state))
      : scrubText(item.content, domains, state),
  };
}

/**
 * The body of `POST /v1/llm/messages`, masked; `count` totals the masked
 * spans. The system prompt is a string or a list of text blocks.
 */
export function scrubMessagesBody(
  body: Record<string, unknown>,
  internalDomains: readonly string[],
): { body: Record<string, unknown>; count: number } {
  const state = { count: 0 };
  const system = Array.isArray(body.system)
    ? body.system.map((part) => scrubBlock(part, internalDomains, state))
    : scrubText(body.system, internalDomains, state);
  return {
    body: {
      ...body,
      system,
      messages: Array.isArray(body.messages)
        ? body.messages.map((message) => scrubAnthropicMessage(message, internalDomains, state))
        : body.messages,
    },
    count: state.count,
  };
}

/** Texts headed for the embedding model, masked. */
export function scrubEmbeddingInput(
  input: readonly string[],
  internalDomains: readonly string[],
): { input: string[]; count: number } {
  const state = { count: 0 };
  return {
    input: input.map((text) => scrubText(text, internalDomains, state) as string),
    count: state.count,
  };
}
