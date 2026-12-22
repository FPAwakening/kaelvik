/**
 * The conversation as a list of display items: how stored messages and live
 * events become items, and how each event changes the list. Nothing here draws;
 * rows.tsx renders what this file produces.
 */
import type { Message, ToolMessage, VerifyReport } from "@kaelvik/engine";
import type { MessageKey } from "@kaelvik/i18n";
import type { ApprovalDetail, SessionEvent } from "../../shared.js";
import { tNow } from "./i18n.js";
import { CONFIRMED_KEYS, rowTitle } from "./labels.js";

/** Evidence the security core attaches to a file change. */
export interface Review {
  snapshot: string;
  path: string;
  created: boolean;
  added: number;
  removed: number;
  diff: string;
  /** Set once the user has undone the change or it could no longer be undone. */
  settled?: "rolled_back" | "conflict" | "unknown" | "denied";
}

/** One item of the agent's task list. */
export interface Todo {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

/** Who did an investigation, if the call was one. */
function subagentOf(details: unknown): { subagent?: { model: string; steps: number } } {
  const { subagent } = (details ?? {}) as { subagent?: { model: string; steps: number } };
  return subagent === undefined
    ? {}
    : { subagent: { model: subagent.model, steps: subagent.steps } };
}

/** The task list a todo_write call carried, if it carried one. */
function todosOf(details: unknown): Todo[] | undefined {
  const { todos } = (details ?? {}) as { todos?: Todo[] };
  return Array.isArray(todos) ? todos : undefined;
}

/** The attachment fields of a user item, left out when there is nothing attached. */
function attachedTo(given: { images: string[]; files: string[] }): {
  images?: string[];
  files?: string[];
} {
  return {
    ...(given.images.length === 0 ? {} : { images: given.images }),
    ...(given.files.length === 0 ? {} : { files: given.files }),
  };
}

/** What a tool call is about, for the one line that stands for it: the path, command, pattern or task. */
function targetOf(args: Record<string, unknown>): string {
  const value = [args.path, args.command, args.task, args.pattern, args.glob, args.url].find(
    (candidate) => typeof candidate === "string" && candidate !== "",
  );
  return typeof value === "string" ? value : "";
}

/** A file a command changed, as the security core observed. */
export interface CommandChange {
  path: string;
  kind: "added" | "modified" | "deleted";
}

/** What a command did to the project's files, if anything. */
function effectOf(details: unknown): { changed?: CommandChange[]; violation?: true } {
  const { changed, violation } = (details ?? {}) as {
    changed?: CommandChange[];
    violation?: boolean;
  };
  return {
    ...(Array.isArray(changed) && changed.length > 0 ? { changed } : {}),
    ...(violation === true ? { violation: true as const } : {}),
  };
}

function reviewOf(details: unknown): Review | undefined {
  const review = (details as { review?: Review } | undefined)?.review;
  return typeof review?.snapshot === "string" ? review : undefined;
}

/** Several file changes made by one call: a subagent merge writes each file through the core. */
function reviewsOf(details: unknown): { reviews?: Review[] } {
  const reviews = (details as { reviews?: unknown } | undefined)?.reviews;
  if (!Array.isArray(reviews)) return {};
  const kept = reviews.filter(
    (review): review is Review => typeof (review as Review | undefined)?.snapshot === "string",
  );
  return kept.length === 0 ? {} : { reviews: kept };
}

export type Item =
  | {
      kind: "user";
      text: string;
      startedAt?: number;
      tookMs?: number;
      /** What this turn asked of the model, once it has ended. */
      usage?: { input: number; output: number; cached?: number; cost?: number | null };
      /** Pictures sent with the message, as data URLs, and the names of attached files. */
      images?: string[];
      files?: string[];
      /** Which model was chosen for this request and why, when requests are routed. */
      routed?: { model: string; reason: string };
      /** Something about how the message was sent, e.g. a mentioned file that was left out. */
      note?: string;
      /**
       * Sent into a run in progress and not read by it yet: the queue item's id,
       * and what the run was doing when it arrived.
       */
      pending?: { id: string; behind: string; enqueuedAt?: number };
    }
  | { kind: "assistant"; text: string }
  | { kind: "thinking"; text: string }
  | {
      kind: "tool";
      id: string;
      name: string;
      target: string;
      state: "running" | "ok" | "error";
      output: string;
      source?: { sessionId: string; index: number };
      /** Pictures this tool produced, as data URLs. */
      images?: string[];
      startedAt?: number;
      tookMs?: number;
      review?: Review;
      /** More than one file change from the one call, such as a subagent merge. */
      reviews?: Review[];
      changed?: CommandChange[];
      /** For an investigation handed to a subagent: which model did it and how many steps it took. */
      subagent?: { model: string; steps: number };
      /** The task list as this call left it. */
      todos?: Todo[];
      /** The command changed files in a step that allows no edits. */
      violation?: true;
    }
  | {
      kind: "approval";
      id: number;
      tool: string;
      target: string;
      shell?: "cmd" | "pwsh" | "sh";
      reason: string;
      confined: boolean;
      network: "open" | "enforced" | "advisory";
      checks?: string[];
      preview?:
        | {
            diff: string;
            added: number;
            removed: number;
            /** A change to several files (a rename): each file's own diff. */
            files?: { path: string; diff: string; added: number; removed: number }[];
          }
        | { error: string };
      /** A configured ask rule wants this asked every time. */
      forced?: boolean;
      /** Outside content is fresh: the source that brought it in (FR-SE-03). */
      untrusted?: string;
      /** The narrow rule "always allow" would remember. */
      suggestedRule?: { effect: string; kind: string; pattern: string };
      /** A writable subagent made the call. */
      agent?: { id: string; title: string };
      state: "pending" | "approved" | "refused";
      /** What came with the answer, as the card says it: the refusal's reason, or the command as edited. */
      detail?: string;
      /** Why it was refused, kept apart so a summary can quote it in any language. */
      refuseReason?: string;
      /** One of the automatic verification's checks, not a command the model asked for. */
      verification?: boolean;
      /** Choices an ask_question offers; the person may always write their own. */
      options?: string[];
      /** Several questions asked on one card. */
      questions?: { question: string; options?: string[]; default?: string }[];
    }
  | {
      kind: "notice";
      text: string;
      quiet?: boolean;
      continueRun?: boolean;
    }
  | {
      /** What was first hidden from the model in this turn; at most one per turn. */
      kind: "masked";
      spans: { kind: string; rule: string; text: string }[];
      /** How many more were hidden than `spans` lists. */
      more: number;
    }
  | {
      kind: "verify";
      round: number;
      maxRounds: number;
      /** "retrying" means it failed and went back to the agent for another try. */
      state: "running" | "passed" | "retrying" | "failed" | "blocked";
      commands: VerifyRow[];
      note?: string;
    };

/** One check in a verification round, as the conversation shows it. */
export interface VerifyRow {
  command: string;
  status: "running" | "passed" | "failed" | "timeout" | "blocked";
  ms?: number;
  output?: string;
}

/** A verification round's report as an item of the conversation. */
function verifyItem(report: VerifyReport): Extract<Item, { kind: "verify" }> {
  return {
    kind: "verify",
    round: report.round,
    maxRounds: report.maxRounds,
    state:
      report.status === "passed"
        ? "passed"
        : report.status === "blocked"
          ? "blocked"
          : report.final
            ? "failed"
            : "retrying",
    commands: report.commands.map((item) => ({
      command: item.command,
      status: item.status,
      ms: item.ms,
      output: item.output,
    })),
    ...(report.note === undefined ? {} : { note: report.note }),
  };
}

export interface State {
  items: Item[];
  busy: boolean;
  /** Messages waiting for the current run to finish. */
  queue: { id: string; label: string }[];
  /** A message handed back after a stop that came before any reply; a new object each time. */
  restored?: { text: string };
  /** Input tokens of the most recent request: how full the context window is. */
  contextUsed: number;
  /** Why the last run ended; unset while one is at work or before any has ended. */
  ended?: string | undefined;
}

interface PageSource {
  start: number;
  sessionId: string | undefined;
}

export type Action =
  | {
      type: "answered";
      id: number;
      approved: boolean | "session" | "always";
      detail?: ApprovalDetail;
    }
  | { type: "rolled"; snapshot: string; status: string }
  /** Something the app itself says in the conversation, such as a built-in command's answer. */
  | { type: "local"; text: string }
  | ({ type: "earlier"; messages: readonly Message[] } & PageSource)
  | ({ type: "load"; messages: readonly Message[] } & PageSource)
  | { type: "event"; event: SessionEvent };

export const PAGE = 150;

const END_NOTICES: Record<string, MessageKey> = {
  aborted: "run.end.aborted",
  max_turns: "run.end.maxTurns",
  stalled: "run.end.stalled",
  length: "run.end.length",
  budget: "run.end.budget",
};

/** The note an answered card keeps: a reason, or the command it was edited into. */
function answerNote(detail: ApprovalDetail | undefined): string | undefined {
  if (detail?.reason !== undefined) return tNow("confirm.note.reason", { text: detail.reason });
  if (detail?.command !== undefined) return tNow("confirm.note.command", { text: detail.command });
  return undefined;
}

/** What a result kept of the person's answer to its confirmation, if it needed one. */
function confirmationOf(
  details: unknown,
): { approved: boolean; detail?: string; refuseReason?: string } | undefined {
  const given = (details as { confirmation?: Record<string, unknown> } | undefined)?.confirmation;
  if (given === undefined || typeof given.decision !== "string") return undefined;
  const confirmedKey = CONFIRMED_KEYS[given.decision];
  const reason = typeof given.reason === "string" ? given.reason : undefined;
  const command = typeof given.command === "string" ? given.command : undefined;
  const note = [
    confirmedKey === undefined ? "" : tNow(confirmedKey),
    reason === undefined ? "" : tNow("confirm.note.reason", { text: reason }),
    command === undefined ? "" : tNow("confirm.note.command", { text: command }),
  ]
    .filter((part) => part !== "")
    .join(" ");
  return {
    approved: given.decision !== "refused",
    ...(note === "" ? {} : { detail: note }),
    ...(given.decision === "refused" && reason !== undefined ? { refuseReason: reason } : {}),
  };
}

/** Tool pictures as the transcript shows them. */
function toolImages(images: readonly { mediaType: string; data: string }[] | undefined): {
  images?: string[];
} {
  return images === undefined || images.length === 0
    ? {}
    : { images: images.map((image) => `data:${image.mediaType};base64,${image.data}`) };
}

/** Rebuilds the transcript of a saved conversation, with how each confirmation was answered. */
export function itemsFrom(messages: readonly Message[], page?: PageSource): Item[] {
  const items: Item[] = [];
  for (const [index, message] of messages.entries()) {
    // Added by the engine to ask a cut-off reply to carry on, or to hand back a failed check; the person did not say it.
    if (message.role === "user" && message.continuation === true) {
      if (message.verification !== undefined) items.push(verifyItem(message.verification));
      continue;
    }
    if (message.role === "user") {
      // Attached files travel inside the text; they are shown as names, not poured into the bubble.
      const files: string[] = [];
      const text = message.content
        .replace(
          /\n*<attached-file name="([^"]*)">[\s\S]*?<\/attached-file>/g,
          (_block, name: string) => {
            files.push(name);
            return "";
          },
        )
        // Hook output joins the message for the model, not for the person:
        // they never typed it, so it never shows in their bubble.
        .replace(/\n*<hook-context>[\s\S]*?<\/hook-context>/g, "")
        .replace(/\n*<session-context>[\s\S]*?<\/session-context>/g, "");
      items.push({
        kind: "user",
        text,
        ...attachedTo({
          images: (message.images ?? []).map(
            (image) => `data:${image.mediaType};base64,${image.data}`,
          ),
          files,
        }),
      });
    } else if (message.role === "assistant") {
      // Providers may restart call IDs on every reply. Only the following batch belongs to it.
      const results = new Map<string, { message: ToolMessage; index: number }>();
      for (let at = index + 1; at < messages.length; at++) {
        const result = messages[at];
        if (result?.role !== "tool") break;
        results.set(result.toolCallId, { message: result, index: at });
      }
      for (const part of message.content) {
        if (part.type === "text") {
          items.push({ kind: "assistant", text: part.text });
          continue;
        }
        if (part.type === "thinking") {
          if (part.text !== "") items.push({ kind: "thinking", text: part.text });
          continue;
        }
        const match = results.get(part.id);
        const result = match?.message;
        const target = targetOf(part.arguments);
        items.push({
          kind: "tool",
          id: part.id,
          name: part.name,
          target,
          state: result?.isError === false ? "ok" : "error",
          output: result?.content ?? "",
          ...(match !== undefined && page?.sessionId !== undefined
            ? { source: { sessionId: page.sessionId, index: page.start + match.index } }
            : {}),
          ...toolImages(result?.images),
          ...effectOf(result?.details),
          ...subagentOf(result?.details),
          ...(todosOf(result?.details) === undefined
            ? {}
            : { todos: todosOf(result?.details) as Todo[] }),
          ...(reviewOf(result?.details) === undefined
            ? {}
            : { review: reviewOf(result?.details) as Review }),
          ...reviewsOf(result?.details),
        });
        const confirmed = confirmationOf(result?.details);
        if (confirmed !== undefined) {
          items.push({
            kind: "approval",
            id: -items.length - 1,
            tool: part.name,
            target,
            reason: "",
            confined: false,
            network: "open",
            state: confirmed.approved ? "approved" : "refused",
            ...(confirmed.detail === undefined ? {} : { detail: confirmed.detail }),
            ...(confirmed.refuseReason === undefined
              ? {}
              : { refuseReason: confirmed.refuseReason }),
          });
        }
      }
      if (message.verification !== undefined) items.push(verifyItem(message.verification));
    }
  }
  return items;
}

const isPending = (item: Item): boolean => item.kind === "user" && item.pending !== undefined;

/**
 * A message waiting to be read by the run stays below everything the run is
 * still producing: the reply being written and the command under way belong
 * above it, because the model reads it after them. So the run's events are
 * applied to the thread without the waiting messages, which then go back on
 * the end — and where they finally settle is where the model read them.
 */
export function reduce(state: State, action: Action): State {
  if (
    action.type === "event" &&
    action.event.type !== "steer_pending" &&
    action.event.type !== "steer_delivered" &&
    action.event.type !== "run_end" &&
    state.items.some(isPending)
  ) {
    const next = reduceAction(
      { ...state, items: state.items.filter((item) => !isPending(item)) },
      action,
    );
    return { ...next, items: [...next.items, ...state.items.filter(isPending)] };
  }
  return reduceAction(state, action);
}

function reduceAction(state: State, action: Action): State {
  const items = [...state.items];
  if (action.type === "local") {
    return { ...state, items: [...items, { kind: "notice", text: action.text, quiet: true }] };
  }
  if (action.type === "earlier") {
    return { ...state, items: [...itemsFrom(action.messages, action), ...items] };
  }
  if (action.type === "load") {
    const last = action.messages.findLast((message) => message.role === "assistant");
    return {
      items: itemsFrom(action.messages, action),
      busy: false,
      queue: [],
      contextUsed: last?.role === "assistant" ? last.usage.inputTokens : 0,
    };
  }
  if (action.type === "rolled") {
    return {
      ...state,
      items: items.map((item) => {
        if (item.kind !== "tool") return item;
        const settled = action.status as NonNullable<Review["settled"]>;
        if (item.review?.snapshot === action.snapshot) {
          return { ...item, review: { ...item.review, settled } };
        }
        if (item.reviews?.some((review) => review.snapshot === action.snapshot) === true) {
          return {
            ...item,
            reviews: item.reviews.map((review) =>
              review.snapshot === action.snapshot ? { ...review, settled } : review,
            ),
          };
        }
        return item;
      }),
    };
  }
  if (action.type === "answered") {
    const detail = answerNote(action.detail);
    return {
      ...state,
      items: items.map((item) =>
        item.kind === "approval" && item.id === action.id
          ? {
              ...item,
              state: action.approved ? "approved" : "refused",
              ...(detail === undefined ? {} : { detail }),
              ...(action.approved === false && action.detail?.reason !== undefined
                ? { refuseReason: action.detail.reason }
                : {}),
            }
          : item,
      ),
    };
  }

  const { event } = action;
  switch (event.type) {
    case "text_delta": {
      const last = items.at(-1);
      if (last?.kind === "assistant") {
        items[items.length - 1] = { ...last, text: last.text + event.text };
      } else {
        items.push({ kind: "assistant", text: event.text });
      }
      return { ...state, items };
    }
    case "thinking_delta": {
      const last = items.at(-1);
      if (last?.kind === "thinking") {
        items[items.length - 1] = { ...last, text: last.text + event.text };
      } else {
        items.push({ kind: "thinking", text: event.text });
      }
      return { ...state, items };
    }
    case "compaction":
      items.push({
        kind: "notice",
        quiet: true,
        text: event.fallback ? tNow("run.notice.compactFailed") : tNow("run.notice.compacted"),
      });
      return { ...state, items };
    case "interrupted":
      items.push({ kind: "notice", quiet: true, text: tNow("run.notice.interrupted") });
      return { ...state, items };
    case "retry": {
      // Whatever streamed in the failed attempt is void; the reply starts over.
      if (items.at(-1)?.kind === "assistant") items.pop();
      const seconds = Math.max(1, Math.round(event.delayMs / 1000));
      items.push({
        kind: "notice",
        quiet: true,
        text: tNow("run.notice.retry", { seconds, attempt: event.attempt }),
      });
      return { ...state, items };
    }
    case "model_fallback": {
      if (items.at(-1)?.kind === "assistant") items.pop();
      items.push({
        kind: "notice",
        quiet: true,
        text: tNow("run.notice.modelFallback", { model: event.model }),
      });
      return { ...state, items };
    }
    case "tool_start": {
      const target = targetOf(event.call.arguments);
      items.push({
        kind: "tool",
        id: event.call.id,
        name: event.call.name,
        target,
        state: "running",
        output: "",
        startedAt: Date.now(),
      });
      return { ...state, items };
    }
    case "tool_end":
      return {
        ...state,
        items: items.map((item) =>
          item.kind === "tool" && item.id === event.call.id && item.state === "running"
            ? {
                ...item,
                state: event.outcome.isError ? "error" : "ok",
                output: event.outcome.content,
                ...toolImages(event.outcome.images),
                ...(item.startedAt === undefined ? {} : { tookMs: Date.now() - item.startedAt }),
                ...effectOf(event.outcome.details),
                ...subagentOf(event.outcome.details),
                ...(todosOf(event.outcome.details) === undefined
                  ? {}
                  : { todos: todosOf(event.outcome.details) as Todo[] }),
                ...(reviewOf(event.outcome.details) === undefined
                  ? {}
                  : { review: reviewOf(event.outcome.details) as Review }),
                ...reviewsOf(event.outcome.details),
              }
            : item,
        ),
      };
    case "rolled":
      return reduce(state, event);
    case "queue":
      // One on its way into the run is shown in the thread, not in the waiting strip.
      return { ...state, queue: event.items.filter((item) => item.steer !== true) };
    case "steer_pending": {
      // Says what the message is waiting behind, so a long command does not look like silence.
      const working = items.findLast((item) => item.kind === "tool" && item.state === "running");
      const behind =
        working?.kind === "tool"
          ? tNow("steer.behind.tool", {
              what: `${rowTitle(tNow, working.name)} ${working.target}`.trim().slice(0, 120),
            })
          : tNow("steer.behind.reply");
      return {
        ...state,
        items: [
          ...items,
          {
            kind: "user",
            text: event.text,
            pending: { id: event.id, behind, enqueuedAt: Date.now() },
            ...attachedTo({ images: event.images ?? [], files: event.files ?? [] }),
          },
        ],
      };
    }
    case "steer_delivered":
      return {
        ...state,
        items: items.map((item) => {
          if (item.kind !== "user" || item.pending?.id !== event.id) return item;
          const { pending: _, ...taken } = item;
          return { ...taken, startedAt: Date.now() };
        }),
      };
    case "policy":
    case "auth":
    case "sessions":
      return state;
    case "routed": {
      // Kept with the request it was decided for, so it stays visible once the work is folded away.
      const asked = items.findLastIndex((item) => item.kind === "user");
      const question = items[asked];
      if (question?.kind === "user") {
        items[asked] = { ...question, routed: { model: event.model, reason: event.reason } };
      }
      return { ...state, items };
    }
    case "subagent_progress":
      return {
        ...state,
        items: items.map((item) =>
          item.kind === "tool" && item.id === event.id && item.state === "running"
            ? { ...item, output: event.text }
            : item,
        ),
      };
    case "dequeued":
      return {
        ...state,
        items: [
          ...items,
          {
            kind: "user",
            text: event.text,
            startedAt: Date.now(),
            ...attachedTo({ images: event.images ?? [], files: event.files ?? [] }),
          },
        ],
        busy: true,
        ended: undefined,
      };
    case "notice": {
      // A note about the message just sent is kept with it, so it stays in
      // view once the work is folded.
      const asked = items.findLastIndex((item) => item.kind === "user");
      const question = items[asked];
      if (question?.kind === "user" && asked === items.length - 1) {
        items[asked] = {
          ...question,
          note: question.note === undefined ? event.text : `${question.note}\n${event.text}`,
        };
        return { ...state, items };
      }
      return { ...state, items: [...items, { kind: "notice", text: event.text }] };
    }
    case "masked": {
      // Every request carries the whole conversation, so what was hidden once is
      // hidden again at each step: only what the thread has not said yet counts.
      const told = new Set<string>();
      let more = event.more;
      for (const item of items) {
        if (item.kind !== "masked") continue;
        for (const span of item.spans) told.add(`${span.rule}\n${span.text}`);
        more -= item.more;
      }
      const spans = event.spans.filter((span) => !told.has(`${span.rule}\n${span.text}`));
      more = Math.max(0, more);
      if (spans.length === 0 && more === 0) return state;
      const at = items.findLastIndex((item) => item.kind === "masked" || item.kind === "user");
      const current = items[at];
      if (current?.kind === "masked") {
        items[at] = {
          ...current,
          spans: [...current.spans, ...spans],
          more: current.more + more,
        };
      } else {
        items.push({ kind: "masked", spans, more });
      }
      return { ...state, items };
    }
    case "assistant_message":
      // The latest request's input size is how full the window is right now.
      return {
        ...state,
        contextUsed: event.message.usage?.inputTokens ?? state.contextUsed,
      };
    case "verify": {
      const { step } = event;
      const asked = items.findLastIndex((item) => item.kind === "user");
      const at = items.findLastIndex(
        (item, index) => index > asked && item.kind === "verify" && item.round === event.round,
      );
      const current = items[at];
      if (step.phase === "end") {
        if (current?.kind === "verify") items[at] = verifyItem(step.report);
        else items.push(verifyItem(step.report));
        return { ...state, items };
      }
      if (current?.kind !== "verify") {
        items.push({
          kind: "verify",
          round: event.round,
          maxRounds: event.maxRounds,
          state: "running",
          commands:
            step.phase === "start"
              ? step.commands.map((command) => ({ command, status: "running" }))
              : [],
        });
        return { ...state, items };
      }
      if (step.phase === "command_end" && current.state === "running") {
        const commands = [...current.commands];
        const row: VerifyRow = {
          command: step.result.command,
          status: step.result.status,
          ms: step.result.ms,
          output: step.result.output,
        };
        commands[step.index] = row;
        items[at] = { ...current, commands };
      }
      return { ...state, items };
    }
    case "approval":
      items.push({ kind: "approval", id: event.id, ...event.request, state: "pending" });
      return { ...state, items };
    case "run_end": {
      // What the run never took in goes back to the waiting strip; the host says so next.
      for (let at = items.length - 1; at >= 0; at--) {
        const item = items[at];
        if (item?.kind === "user" && item.pending !== undefined) items.splice(at, 1);
      }
      // How long the answer took is kept with the message that asked for it.
      const asked = items.findLastIndex((item) => item.kind === "user");
      const question = items[asked];
      if (question?.kind === "user" && question.startedAt !== undefined) {
        items[asked] = {
          ...question,
          tookMs: Date.now() - question.startedAt,
          usage: {
            input: event.usage.inputTokens,
            output: event.usage.outputTokens,
            cached: event.usage.cachedInputTokens,
            ...(event.cost === undefined ? {} : { cost: event.cost }),
          },
        };
      }
      const notice =
        event.paused === true
          ? tNow("run.end.paused")
          : event.reason === "error"
            ? (event.error ?? tNow("run.end.error"))
            : END_NOTICES[event.reason] === undefined
              ? undefined
              : tNow(END_NOTICES[event.reason] as MessageKey);
      const last = items.at(-1);
      if (event.reason === "aborted" && last?.kind === "user" && event.paused !== true) {
        // Nothing had come back yet, so the message returns to the composer instead of staying as a dead end.
        items.pop();
        return {
          ...state,
          items,
          busy: false,
          ended: event.reason,
          restored: { text: last.text },
        };
      }
      if (notice !== undefined) {
        items.push({
          kind: "notice",
          text: notice,
          ...(event.reason === "max_turns" ||
          event.reason === "length" ||
          event.reason === "stalled" ||
          event.paused === true
            ? { continueRun: true }
            : {}),
        });
      }
      return { ...state, items, busy: false, ended: event.reason };
    }
    default:
      return state;
  }
}

/** One exchange: what the user asked and everything that followed until they spoke again. */
export interface Turn {
  /** Position of the turn's first item in the whole transcript, for stable keys. */
  at: number;
  user?: Extract<Item, { kind: "user" }>;
  rest: Item[];
}

export function turnsOf(items: readonly Item[], offset: number): Turn[] {
  const turns: Turn[] = [];
  items.forEach((item, index) => {
    if (item.kind === "user") turns.push({ at: offset + index, user: item, rest: [] });
    else if (turns.length === 0) turns.push({ at: offset + index, rest: [item] });
    else turns.at(-1)?.rest.push(item);
  });
  return turns;
}
