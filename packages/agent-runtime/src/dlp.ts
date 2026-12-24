import type {
  JsonObject,
  JsonValue,
  Message,
  ModelClient,
  ModelRequest,
  ToolGateway,
} from "@kaelvik/engine";
import { type MaskedSpan, type Redactor, redactOutbound } from "@kaelvik/protocol";
import type { Embedder } from "./embedding.js";

/**
 * Outbound content checking (FR-SE-02): everything a request carries to the
 * model passes `redactOutbound` — credential shapes, personal identifiers,
 * private addresses and the organization's own network names are masked before
 * anything leaves the machine. Masking, not blocking: the request stays
 * answerable while the sensitive span never leaves. Pictures cannot be
 * scanned and go through untouched.
 */
export interface OutboundGuard {
  /**
   * The internal hostnames that must not reach the model — the command
   * allowlist's destinations, plus whatever else the host knows is inside.
   * Read once per request so a policy change applies at once.
   */
  internalDomains?: () => readonly string[];
  /** Called once per request that hid anything, with the spans that were masked. */
  onRedaction?: (count: number, spans: MaskedSpan[]) => void;
  /**
   * The conversation's masking state: its scope sets which patterns apply, and
   * in restore mode the placeholders it mints are stable across the run so
   * file-tool arguments quoting them can be put back (see `withDemask`).
   * Absent means the fixed, irreversible labels.
   */
  redactor?: Redactor;
}

/** The request with every text the model would see masked; `count` totals the masked spans. */
export function scrubRequest(
  request: ModelRequest,
  internalDomains: readonly string[] = [],
  redactor?: Redactor,
): { request: ModelRequest; count: number; spans: MaskedSpan[] } {
  let count = 0;
  const spans: MaskedSpan[] = [];
  const scrub = (text: string): string => {
    const masked =
      redactor === undefined
        ? redactOutbound(text, internalDomains)
        : redactor.mask(text, internalDomains);
    count += masked.count;
    spans.push(...masked.spans);
    return masked.text;
  };
  const scrubValue = (value: JsonValue): JsonValue => {
    if (typeof value === "string") return scrub(value);
    if (Array.isArray(value)) return value.map(scrubValue);
    if (typeof value === "object" && value !== null) {
      const out: JsonObject = {};
      for (const [key, item] of Object.entries(value)) out[key] = scrubValue(item);
      return out;
    }
    return value;
  };
  const messages = request.messages.map((message): Message => {
    // The verification a message carries holds command output; scrub it even
    // where the wire happens to drop it.
    const verification =
      "verification" in message && message.verification !== undefined
        ? {
            verification: scrubValue(
              message.verification as unknown as JsonValue,
            ) as unknown as typeof message.verification,
          }
        : {};
    if (message.role === "user") {
      return { ...message, content: scrub(message.content), ...verification };
    }
    if (message.role === "tool") {
      return { ...message, content: scrub(message.content), ...verification };
    }
    // An assistant message is the model's own words echoed back — and the
    // tool results it answered were already scrubbed, so nothing real can
    // appear here. Rewriting it only corrupts the anchors it plans to reuse.
    return { ...message, ...verification };
  });
  return { request: { ...request, system: scrub(request.system), messages }, count, spans };
}

/** Wraps a model client so every request is scrubbed before it leaves. */
export function guardModel(inner: ModelClient, guard: OutboundGuard = {}): ModelClient {
  return {
    ...(inner.vision === undefined ? {} : { vision: inner.vision }),
    ...(inner.name === undefined ? {} : { name: inner.name }),
    stream(request, signal) {
      const {
        request: scrubbed,
        count,
        spans,
      } = scrubRequest(request, guard.internalDomains?.() ?? [], guard.redactor);
      if (count > 0) guard.onRedaction?.(count, spans);
      return inner.stream(scrubbed, signal);
    },
  };
}

/**
 * The same check for the embedding model: a code search sends the project's
 * text there too, so each chunk is scrubbed before it is vectorized.
 */
export function guardEmbedder(inner: Embedder, guard: OutboundGuard = {}): Embedder {
  return {
    id: inner.id,
    destination: inner.destination,
    async embed(texts, signal) {
      let count = 0;
      const spans: MaskedSpan[] = [];
      const scrubbed = texts.map((text) => {
        const masked =
          guard.redactor === undefined
            ? redactOutbound(text, guard.internalDomains?.() ?? [])
            : guard.redactor.mask(text, guard.internalDomains?.() ?? []);
        count += masked.count;
        spans.push(...masked.spans);
        return masked.text;
      });
      if (count > 0) guard.onRedaction?.(count, spans);
      return inner.embed(scrubbed, signal);
    },
  };
}

/**
 * The tools whose arguments stay inside the workspace — restoring a masked
 * span there only ever puts back what the file already held. Anything else
 * (commands, the network, external tools) could carry the real value out, so
 * its arguments are never restored.
 */
const RESTORABLE = new Set([
  "file_read",
  "file_write",
  "file_edit",
  "file_delete",
  "file_list",
  "file_search",
  "file_find",
  "remember",
]);

export function restoresToolText(name: string, redactor?: Redactor): redactor is Redactor {
  return redactor?.mode.restore === true && RESTORABLE.has(name);
}

/**
 * Puts the conversation's masked spans back where the model must quote the
 * real text: the file tools' arguments. A `file_edit` whose `search` anchors
 * on a masked span would never match the real file — the model only ever saw
 * the placeholder — so the placeholder is swapped for the original before the
 * security core sees the call. Arguments of tools that can carry a value out
 * of the workspace keep their placeholders literally; a masked span in a
 * command line just fails to match anything.
 */
export function withDemask(inner: ToolGateway, redactor: Redactor | undefined): ToolGateway {
  if (redactor === undefined || redactor.mode.restore !== true) return inner;
  const demask = (value: JsonValue): JsonValue => {
    if (typeof value === "string") return redactor.restore(value);
    if (Array.isArray(value)) return value.map(demask);
    if (value !== null && typeof value === "object") {
      const out: JsonObject = {};
      for (const [key, item] of Object.entries(value)) out[key] = demask(item);
      return out;
    }
    return value;
  };
  return {
    list: () => inner.list(),
    invoke(call, signal) {
      if (!restoresToolText(call.name, redactor)) return inner.invoke(call, signal);
      return inner.invoke({ ...call, arguments: demask(call.arguments) as JsonObject }, signal);
    },
  };
}

/**
 * The notice payload for one redaction: the masked spans the person may expand
 * to see exactly what was withheld, each distinct value once (a request carries
 * the whole conversation, so one value is often masked many times), capped so a
 * burst never floods the frame and each original trimmed to a reasonable
 * length. `more` counts the distinct values the cap left out.
 */
export function spansForNotice(
  spans: readonly MaskedSpan[],
  limit = 64,
  textAt = 200,
): { spans: { kind: MaskedSpan["kind"]; rule: string; text: string }[]; more: number } {
  const distinct = [
    ...new Map(spans.map((span) => [`${span.rule}\n${span.original}`, span])).values(),
  ];
  return {
    spans: distinct.slice(0, limit).map((span) => ({
      kind: span.kind,
      rule: span.rule,
      text: span.original.length > textAt ? `${span.original.slice(0, textAt)}…` : span.original,
    })),
    more: Math.max(0, distinct.length - limit),
  };
}
