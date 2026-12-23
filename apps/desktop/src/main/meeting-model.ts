import { guardModel } from "@kaelvik/agent-runtime";
import { estimateTokens, type ModelClient, ModelError } from "@kaelvik/engine";
import { Redactor } from "@kaelvik/protocol";
import type { MeetingStream } from "../meetings.js";
import type { Host } from "./host.js";
import { t } from "./i18n.js";
import {
  type Catalog,
  ensure,
  escapeLineBreaks,
  minutesBody,
  type RecordState,
  requestFor,
  splitStance,
} from "./meeting-domain.js";
import { RunSpend } from "./run-spend.js";
import { DEFAULT_DLP, resolveDlp } from "./settings.js";

// The clients already give up after 120 seconds without a byte; this only bounds a reply that
// keeps streaming, so a model that thinks for minutes is not cut off.
const LONGEST_REPLY_MS = 600_000;
const RETRY_DELAY_MS = 2000;
const LONGEST_RETRY_DELAY_MS = 30_000;
/** What a discussion leaves untouched for the minutes, and the most the minutes may write. */
const MINUTES_RESERVE = 6000;
const MINUTES_OUTPUT = 16384;

/** A failure that asking once more may well get past. */
export class MeetingRetry extends Error {
  constructor(
    message: string,
    readonly delayMs = RETRY_DELAY_MS,
  ) {
    super(message);
  }
}

export type ResolveModel = (
  effort: undefined,
  modelId: string,
  limit: number,
) => ModelClient | undefined;
export function meetingCatalog(host: Host): Catalog {
  const info = host.info();
  const denied = (info.restricted && !info.viaGateway) || host.policy().project?.role === "none";
  const embedding = host.settings.assigned("embedding")?.id;
  const main = info.viaGateway ? info.modelId : (host.settings.profile("main")?.id ?? "");
  const options =
    info.viaGateway && !info.models.length && main
      ? [{ id: main, name: info.model ?? main }]
      : info.models;
  const models = denied
    ? []
    : options
        .filter((v) => info.viaGateway || v.id !== embedding || v.id === main)
        .map(({ id, name }) => ({ id, name }));
  return {
    models,
    main: denied ? "" : main,
    childModel: info.viaGateway
      ? (info.model ?? "")
      : (host.settings.profile("explore")?.name ?? ""),
    writable:
      host.subagentPrefs.value.writable && !denied && host.policy().project?.role !== "reader",
  };
}
export function meetingGuard(host: Host) {
  const mode = resolveDlp(host.policy().dlp, host.settings.dlp ?? DEFAULT_DLP);
  const redactor = new Redactor(mode);
  const internalDomains = () => mode.domains ?? [];
  return {
    redactor,
    internalDomains,
    mask: (value: string) => redactor.mask(value, internalDomains()).text,
  };
}
function withoutThinking(raw: string) {
  const value = raw.trimStart();
  if (!value.startsWith("<think>")) return value;
  const end = value.indexOf("</think>");
  return end === -1 ? "" : value.slice(end + 8).trimStart();
}
export function publicDraft(raw: string, summary = false): string {
  const value = withoutThinking(raw);
  const data = (summary ? minutesBody(value) : value).replace(/^\x60{3}(?:json)?\s*/i, "");
  if (!data.startsWith("{")) {
    if (data.startsWith("\x60") || data.startsWith("<think")) return "";
    return summary ? data : splitStance(data).text;
  }
  const match = (
    summary
      ? /"summary"\s*:\s*"((?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-f]{4}))*)/i
      : /"text"\s*:\s*"((?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-f]{4}))*)/i
  ).exec(data);
  if (!match?.[1]) return "";
  try {
    return JSON.parse(`"${escapeLineBreaks(match[1])}"`);
  } catch {
    return "";
  }
}
export async function discuss(
  host: Host,
  resolve: ResolveModel,
  project: string,
  m: RecordState,
  seat: string,
  catalog: Catalog,
  signal: AbortSignal,
  stream?: MeetingStream,
  batch?: { reserved: number },
  rejected = false,
) {
  const id =
    m.phase === "recommend"
      ? catalog.main
      : seat === "host"
        ? m.host
        : m.seats.find((row) => row.id === seat)?.model;
  ensure(id && catalog.models.some((option) => option.id === id), "denied");
  const info = host.info();
  const profile = info.viaGateway ? undefined : host.settings.byId(id);
  const guard = meetingGuard(host);
  const req = requestFor(m, seat, catalog, guard.mask, rejected);
  const estimate = estimateTokens(req.messages, req.system);
  const cap = host.settings.budgets;
  const { daily, conversation } = host.usageLedger.budget(project, m.id);
  if (cap && host.usageLedger.incomplete) throw new Error(t("main.budget.incomplete"));
  if (
    (cap?.dailyCost && daily.cost >= cap.dailyCost) ||
    (cap?.sessionCost && conversation.cost >= cap.sessionCost)
  )
    throw new Error(t("main.budget.over"));
  const remaining = Math.min(
    m.budget - Math.max(conversation.tokens, m.tokens),
    (cap?.dailyTokens ?? Infinity) - daily.tokens,
    (cap?.sessionTokens ?? Infinity) - conversation.tokens,
  );
  const rates = profile ?? host.orgModel()?.models.find((v) => v.id === id);
  const context = rates?.contextTokens ?? info.contextTokens;
  // The minutes also carry the findings block, so a discussion leaves them more
  // than a short reply's worth of room.
  const reserve =
    m.phase === "summary" || m.phase === "recommend"
      ? 0
      : Math.min(MINUTES_RESERVE, Math.floor(m.budget / 10));
  const ceiling = m.phase === "summary" ? MINUTES_OUTPUT : 8192;
  const room = remaining - reserve - estimate;
  const limit = Math.floor(Math.min(ceiling, room, context - estimate));
  if (limit < 64 && remaining < estimate + reserve + 64) {
    const gap = t("meeting.shortfall", { count: Math.ceil(estimate + reserve + 64 - remaining) });
    if (!m.speeches.length || m.closing) throw new Error(gap);
    const minutes = requestFor({ ...m, phase: "summary" }, "host", catalog, guard.mask);
    const enough = estimateTokens(minutes.messages, minutes.system) + 64 <= remaining;
    throw new Error(`${gap} ${t(enough ? "meeting.canConclude" : "meeting.noConclusion")}`);
  }
  ensure(limit >= 64, "limit");
  if (
    batch &&
    batch.reserved > 0 &&
    (cap?.dailyCost || cap?.sessionCost || batch.reserved + estimate + limit + reserve > remaining)
  )
    return;
  const client = resolve(undefined, id, limit);
  ensure(client, "denied");
  if (batch) batch.reserved += estimate + limit;
  const spend = new RunSpend();
  const guarded = spend.track(guardModel(client, guard), rates);
  const finish = host.usageLedger.track(spend, project, m.id);
  let answer = "";
  let stop = "";
  let thinking = false;
  let updated = 0;
  const timed = AbortSignal.any([signal, AbortSignal.timeout(LONGEST_REPLY_MS)]);
  try {
    for await (const part of guarded.stream(req, timed)) {
      timed.throwIfAborted();
      if (part.type === "tool_call") throw new Error();
      if (part.type === "thinking_delta") {
        thinking = true;
        if (stream) stream.thinking = true;
      }
      if (part.type === "text_delta") {
        answer += part.text;
        if (stream && m.phase === "recommend") stream.writing = true;
        else if (stream && Date.now() - updated >= 60) {
          stream.text = publicDraft(answer, m.phase === "summary");
          updated = Date.now();
        }
      }
      if (answer.length > 64000) throw new Error();
      if (part.type === "finish") stop = part.stopReason;
    }
  } catch (error) {
    if (timed.aborted) throw new Error(t("meeting.timeout"));
    if (error instanceof ModelError) {
      if (error.contextLength) throw new Error(t("meeting.limit"));
      const reason = error.status
        ? t("meeting.http", { code: error.status })
        : t("meeting.connection");
      if (error.retryable)
        throw new MeetingRetry(
          reason,
          Math.min(error.retryAfterMs ?? RETRY_DELAY_MS, LONGEST_RETRY_DELAY_MS),
        );
      if (error.status) throw new Error(reason);
    }
    throw new Error(t("meeting.failed"));
  } finally {
    finish();
    m.tokens +=
      spend.usage.inputTokens + spend.usage.outputTokens || estimate + Math.ceil(answer.length / 2);
    m.calls++;
    if (stream && m.phase !== "recommend")
      stream.text = publicDraft(answer, m.phase === "summary").slice(0, 16000);
  }
  if (stop === "length")
    throw new Error(
      t(
        limit >= Math.floor(room) && limit < ceiling
          ? "meeting.truncatedBudget"
          : "meeting.truncated",
      ),
    );
  if (answer.trimStart().startsWith("<think>")) {
    thinking = true;
    answer = withoutThinking(answer);
  }
  if (!answer.trim() && thinking) throw new Error(t("meeting.noAnswer"));
  if (stop !== "end" || !answer.trim()) throw new MeetingRetry(t("meeting.failed"));
  return { answer, model: id };
}
