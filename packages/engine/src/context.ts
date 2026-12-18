import type { Message, ModelClient } from "./types.js";

/**
 * Marks how much of a conversation the model no longer sees verbatim. The
 * stored transcript is never shortened; only the view sent to the model is.
 */
export interface Checkpoint {
  /** Stands in for every message before `upTo`. */
  summary: string;
  upTo: number;
  /** What the user asked for in the summarized part, word for word, oldest first. */
  requests: string[];
  /** Skills whose instructions were read in the summarized part, so the summary can say they are gone. */
  skills?: string[];
  /**
   * How long the transcript was when this checkpoint was written. Usage on
   * older assistant messages measured a view that no longer exists.
   */
  at?: number;
  /**
   * Set when the summary is a fallback: the transcript index from which
   * nothing was ever summarized. The messages are all still in the
   * transcript, so the next compaction starts its input here — a later
   * success heals what an earlier failure dropped.
   */
  unsummarizedFrom?: number;
}

export interface ContextOptions {
  /** The model's input window, in tokens. */
  maxInputTokens: number;
  /**
   * Tokens kept free for the reply and the next pieces of work. Defaults to
   * 20,000, or a quarter of the window when the window is smaller than that.
   */
  reserveTokens?: number;
  /**
   * How much of the newest conversation stays verbatim when compacting, in
   * tokens. Defaults to a share of the window; a compaction the person asks
   * for keeps less so there is something to summarize.
   */
  keepTokens?: number;
}

/** A big window need not keep a quarter of it empty for every reply. */
const DEFAULT_RESERVE_TOKENS = 20_000;
/** Share of the window the summary request itself may use. */
const SUMMARY_WINDOW_SHARE = 0.75;
/** Share of the window kept verbatim after summarizing. */
const KEEP_RECENT = 0.3;
/** A single tool result larger than this is shortened in the model's view. */
const MAX_TOOL_CHARS = 40_000;
/** Share of the window the user's own earlier messages may take inside a summary. */
const KEEP_REQUESTS = 0.15;
/** Tool results are cut much harder when they are only being summarized. */
const MAX_TOOL_CHARS_IN_SUMMARY = 2_000;
const SUMMARY_HEADER = "[Summary of the earlier conversation]";
const REQUESTS_HEADER = "[What the user asked earlier, word for word]";
const FALLBACK_NOTE =
  "[The earlier conversation could not be summarized and is no longer visible. Ask the user if you need details from it.]";
const SUMMARY_SYSTEM =
  "You compress a coding agent's conversation so the work can continue in a fresh context. " +
  "Write a factual summary covering: what the user asked for, decisions made, files read or changed and how, " +
  "commands run and their outcomes, anything that failed, and what remains to be done. " +
  "Keep exact file paths, identifiers and error messages. Do not address the user and do not add advice.";

/**
 * Rough size of text in tokens. Deliberately errs high: CJK characters count
 * as one token each and other text as one token per three characters.
 */
/** What one attached picture is counted as. */
const IMAGE_TOKENS = 1200;

function textTokens(text: string): number {
  let wide = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) > 0x2e7f) wide++;
  }
  return wide + Math.ceil((text.length - wide) / 3);
}

function messageTokens(message: Message): number {
  if (message.role !== "assistant") {
    // A picture costs about the same whatever its size on disk; its base64 length says nothing.
    const pictures =
      message.role === "user" || message.role === "tool"
        ? (message.images?.length ?? 0) * IMAGE_TOKENS
        : 0;
    return 4 + textTokens(message.content) + pictures;
  }
  return message.content.reduce(
    (sum, part) =>
      sum +
      textTokens(
        part.wire !== undefined
          ? JSON.stringify(part.wire)
          : part.type === "text"
            ? part.text
            : part.type === "tool_call"
              ? part.name + JSON.stringify(part.arguments)
              : part.text,
      ),
    4,
  );
}

export function estimateTokens(messages: readonly Message[], system = ""): number {
  return messages.reduce((sum, message) => sum + messageTokens(message), textTokens(system));
}

/**
 * Best estimate of the input a request for this view will cost. The last
 * real usage is a complete measurement of the request made then, system
 * prompt and tools included; only the reply and what followed it are new.
 */
function estimateInputTokens(
  view: readonly Message[],
  system: string,
  checkpoint: Checkpoint | undefined,
): number {
  for (let index = view.length - 1; index >= 0; index--) {
    const message = view[index];
    if (message?.role !== "assistant" || message.usage.inputTokens === 0) continue;
    if (checkpoint !== undefined) {
      // The summary itself sits at view index zero; after it, view indexes are
      // checkpoint.upTo plus one less than the view index in the transcript.
      const transcriptIndex = checkpoint.upTo + index - 1;
      // Without the checkpoint's age, or before it, a measured input included
      // messages the summary has since replaced. That baseline would make one
      // compaction ask for another, so it is not a baseline at all.
      if (checkpoint.at === undefined || transcriptIndex < checkpoint.at) continue;
    }
    return message.usage.inputTokens + estimateTokens(view.slice(index));
  }
  return estimateTokens(view, system);
}

function reserveTokens(options: ContextOptions): number {
  const standard = Math.min(DEFAULT_RESERVE_TOKENS, Math.floor(options.maxInputTokens * 0.25));
  return Math.max(0, options.reserveTokens ?? standard);
}

function inputLimit(options: ContextOptions): number {
  return Math.max(1, options.maxInputTokens - reserveTokens(options));
}

/**
 * Shortens `text` to about `limit` characters by keeping its start and its
 * end, where a command's or tool's summary and errors usually are, and
 * saying how much of the middle was left out.
 */
export function elide(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.ceil(limit * 0.6);
  const tail = limit - head;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n… ${omitted} characters omitted from the middle …\n${tail === 0 ? "" : text.slice(-tail)}`;
}

function clip(message: Message, limit: number): Message {
  if (message.role !== "tool" || message.content.length <= limit) {
    return message;
  }
  return { ...message, content: elide(message.content, limit) };
}

/**
 * What the model is actually sent: the summary, if any, followed by the
 * messages after it. Tool results outside the fresh tail are clipped far
 * harder than the single-result ceiling: their detail is almost never needed
 * again, and clipping it is free compared to summarizing the exchange away.
 * The estimate of the view uses the same clipping, so a conversation whose
 * bulk is old tool output fits without compacting at all.
 */
export function buildView(
  messages: readonly Message[],
  checkpoint: Checkpoint | undefined,
  context?: ContextOptions,
): Message[] {
  const tail = messages.slice(checkpoint?.upTo ?? 0);
  let recent: Message[];
  if (context === undefined) {
    recent = tail.map((message) => clip(message, MAX_TOOL_CHARS));
  } else {
    const budget = context.keepTokens ?? context.maxInputTokens * KEEP_RECENT;
    let used = 0;
    const fresh = new Set<number>();
    // The current exchange is never hard-clipped: the model is working on it.
    let boundary = tail.length - 1;
    while (boundary > 0 && tail[boundary]?.role !== "user") boundary--;
    for (let index = tail.length - 1; index >= 0; index--) {
      if (index < boundary) {
        used += messageTokens(clip(tail[index] as Message, MAX_TOOL_CHARS));
        if (used > budget) break;
      }
      fresh.add(index);
    }
    recent = tail.map((message, index) =>
      clip(message, fresh.has(index) ? MAX_TOOL_CHARS : MAX_TOOL_CHARS_IN_SUMMARY),
    );
  }
  return checkpoint === undefined
    ? recent
    : [{ role: "user", content: checkpoint.summary }, ...recent];
}

export function needsCompaction(
  view: readonly Message[],
  system: string,
  options: ContextOptions,
  checkpoint: Checkpoint | undefined = undefined,
): boolean {
  return estimateInputTokens(view, system, checkpoint) > inputLimit(options);
}

/**
 * Picks where the verbatim tail starts. A tool result must stay with the
 * assistant message that asked for it, so the tail never starts on one.
 */
function tailStart(messages: readonly Message[], from: number, budget: number): number {
  let start = messages.length;
  let used = 0;
  while (start > from) {
    used += messageTokens(clip(messages[start - 1] as Message, MAX_TOOL_CHARS));
    if (used > budget) break;
    start--;
  }
  while (start < messages.length && messages[start]?.role === "tool") {
    start++;
  }
  return start;
}

/**
 * The conversation written out as plain text, for the model that
 * summarizes it. Sent as tool calls and results it would have to be a
 * well-formed exchange with the tools defined, which a slice of a
 * conversation often is not, and which some protocols refuse outright
 * when no tools are offered.
 */
export function transcriptText(messages: readonly Message[]): string {
  return messages
    .map((message) => {
      if (message.role === "user") {
        const pictures = message.images?.length ?? 0;
        return `## User\n${message.content}${pictures > 0 ? `\n[${pictures} image(s) attached]` : ""}`;
      }
      if (message.role === "tool") {
        return `## Result of ${message.toolName}${message.isError ? " (failed)" : ""}\n${message.content}`;
      }
      const parts = message.content.map((part) =>
        part.type === "text"
          ? part.text
          : part.type === "thinking"
            ? "[reasoning omitted from the summary]"
            : `[called ${part.name} with ${JSON.stringify(part.arguments)}]`,
      );
      return `## Assistant\n${parts.join("\n")}`;
    })
    .join("\n\n");
}

async function summarize(
  model: ModelClient,
  input: readonly Message[],
  signal: AbortSignal,
): Promise<string> {
  // A dropped connection or a rate limit here once cost the conversation its
  // memory outright: transient failures get two more goes with a short wait,
  // and only their exhaustion falls back to the mechanical digest.
  let lastError: unknown;
  for (let retry = 0; retry < 3; retry++) {
    try {
      return await summarizeOnce(model, input, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      lastError = error;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 400 * (retry + 1));
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(error);
          },
          { once: true },
        );
      });
    }
  }
  throw lastError;
}

async function summarizeOnce(
  model: ModelClient,
  input: readonly Message[],
  signal: AbortSignal,
): Promise<string> {
  // A summary cut off by the output cap ends mid-thought and missing whatever
  // came last. It is retried once, told to be shorter; a second truncation is
  // still more useful than dropping the older conversation outright.
  for (let attempt = 0; attempt < 2; attempt++) {
    const ask =
      attempt === 0
        ? "Summarize the conversation above as instructed."
        : "Summarize the conversation above as instructed, in at most half the length.";
    const request = {
      system: SUMMARY_SYSTEM,
      messages: [
        {
          role: "user" as const,
          content: `<conversation>\n${transcriptText(input)}\n</conversation>\n\n${ask}`,
        },
      ],
      tools: [],
    };
    let text = "";
    let truncated = false;
    for await (const event of model.stream(request, signal)) {
      if (event.type === "text_delta") text += event.text;
      if (event.type === "finish") truncated = event.stopReason === "length";
    }
    if (text.trim() === "") {
      throw new Error("The summary came back empty.");
    }
    if (!truncated || attempt === 1) return text.trim();
  }
  throw new Error("The summary came back empty.");
}

export interface Compaction {
  checkpoint: Checkpoint;
  /** True when no summary could be produced and older messages were simply dropped from view. */
  fallback: boolean;
}

/**
 * Moves the checkpoint forward so the view fits the window again. If the
 * summary cannot be produced the run still continues on the recent tail,
 * with a note telling the model that earlier context is gone.
 */
export async function compact(
  model: ModelClient,
  messages: readonly Message[],
  previous: Checkpoint | undefined,
  options: ContextOptions,
  signal: AbortSignal,
): Promise<Compaction> {
  const from = previous?.upTo ?? 0;
  const upTo = tailStart(
    messages,
    from,
    options.keepTokens ?? options.maxInputTokens * KEEP_RECENT,
  );
  // An earlier fallback is healed here: the input starts where nothing was
  // ever summarized, on the raw messages the transcript still holds, so a
  // summary that succeeds this time covers what the failure dropped.
  const inputFrom = previous?.unsummarizedFrom ?? from;
  // The summary request must itself fit the window: old tool output is cut hard
  // and, if that is not enough, the oldest messages are left out.
  const older = messages
    .slice(inputFrom, upTo)
    .map((message) => clip(message, MAX_TOOL_CHARS_IN_SUMMARY));
  while (
    older.length > 1 &&
    estimateTokens(older, SUMMARY_SYSTEM) > options.maxInputTokens * SUMMARY_WINDOW_SHARE
  ) {
    older.shift();
    while (older[0]?.role === "tool") older.shift();
  }
  const input: Message[] =
    previous === undefined ? older : [{ role: "user", content: previous.summary }, ...older];
  // A summary can lose the one sentence that defines the task, so the user's
  // own messages are carried over verbatim rather than trusted to it.
  const asked = messages
    .slice(from, upTo)
    .flatMap((message) => (message.role === "user" ? [message.content] : []));
  const requests = keepNewest(
    [...(previous?.requests ?? []), ...asked],
    options.maxInputTokens * KEEP_REQUESTS,
  );
  // Skill instructions are tool results, so summarizing drops their text:
  // the summary names what was read so it can be read again when it matters.
  const skills = keepNewest(
    [
      ...(previous?.skills ?? []),
      ...messages
        .slice(from, upTo)
        .flatMap((message) =>
          message.role === "assistant"
            ? message.content.flatMap((part) =>
                part.type === "tool_call" && part.name === "skill"
                  ? [String((part.arguments as { name?: unknown }).name ?? "").slice(0, 80)]
                  : [],
              )
            : [],
        )
        .filter((name) => name !== ""),
    ].filter((name, index, all) => all.indexOf(name) === index),
    options.maxInputTokens * 0.02,
  );
  const compose = (body: string) =>
    [
      REQUESTS_HEADER,
      ...requests.map((request) => `- ${request}`),
      "",
      ...(skills.length === 0
        ? []
        : [
            `[Skills read earlier, their instructions no longer visible: ${skills.join(", ")}. Read one again with the skill tool if its guidance is needed.]`,
            "",
          ]),
      SUMMARY_HEADER,
      body,
    ].join("\n");
  try {
    const summary = await summarize(model, input, signal);
    return {
      checkpoint: { summary: compose(summary), upTo, requests, at: messages.length, skills },
      fallback: false,
    };
  } catch (error) {
    if (signal.aborted) throw error;
    // The mechanical digest is lossy but model-independent: which files and
    // commands the dropped part touched, what the assistant said, what
    // failed. It covers everything never summarized, not just this round, so
    // repeated failures degrade no further than the first one.
    const unsummarizedFrom = previous?.unsummarizedFrom ?? from;
    const body = digest(messages.slice(unsummarizedFrom, upTo), options.maxInputTokens * 0.1);
    return {
      checkpoint: {
        summary: compose(body === "" ? FALLBACK_NOTE : `${FALLBACK_NOTE}\n${body}`),
        upTo,
        requests,
        at: messages.length,
        skills,
        unsummarizedFrom,
      },
      fallback: true,
    };
  }
}

/**
 * What a failed summarization still salvages, model-free: the assistant's
 * own words, the files and commands its calls touched, and the failures it
 * met, newest entries first. The person's messages are not here because the
 * checkpoint already carries them word for word.
 */
function digest(messages: readonly Message[], budget: number): string {
  const lines: string[] = [];
  const firstLine = (text: string) => text.split("\n", 1)[0]?.trim() ?? "";
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "tool_call") {
          const argument = part.arguments as { path?: unknown; command?: unknown };
          const key =
            typeof argument.path === "string"
              ? argument.path
              : typeof argument.command === "string"
                ? argument.command
                : "";
          lines.push(`- called ${part.name}${key === "" ? "" : `: ${key.slice(0, 120)}`}`);
        } else if (part.type === "text" && part.text.trim() !== "") {
          lines.push(`- assistant said: ${firstLine(part.text).slice(0, 160)}`);
        }
      }
    } else if (message.role === "tool" && message.isError) {
      lines.push(`- ${message.toolName} failed: ${firstLine(message.content).slice(0, 120)}`);
    }
  }
  const kept = keepNewest(lines, budget);
  return kept.length === 0
    ? ""
    : `[What the dropped part did, mechanically extracted]\n${kept.join("\n")}`;
}

/** Drops the oldest entries until the rest fit the budget; one entry is always kept. */
function keepNewest(entries: string[], budget: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const entry of entries.toReversed()) {
    used += textTokens(entry);
    if (kept.length > 0 && used > budget) break;
    kept.unshift(entry);
  }
  return kept;
}
