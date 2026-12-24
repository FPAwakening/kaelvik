import { type Checkpoint, exceedsResultCeiling, type Message } from "@kaelvik/engine";
import { rt } from "./text.js";

const PAGE = 2000;
const ITEMS = 8;

/** Inspect the active conversation's model-view reductions locally, never as a model tool. */
export function inspectContext(
  messages: readonly Message[],
  checkpoint: Checkpoint | undefined,
  query: string,
): string {
  if (query.length > 48) return rt("ctxArchive.usage");
  const words = query.trim().split(/\s+/);
  const ordinal = (word: string | undefined) =>
    word !== undefined && /^(0|[1-9]\d{0,14})$/.test(word) ? Number(word) : -1;
  const reduced = new Set(checkpoint?.reduced);
  const archived = (index: number) => {
    const message = messages[index];
    return (
      message &&
      !(message.role === "user" && message.continuation) &&
      (typeof message.content === "string"
        ? message.content.length > 0
        : message.content.some((part) => part.type === "text" && part.text.length > 0)) &&
      (index < (checkpoint?.upTo ?? 0) || reduced.has(index) || exceedsResultCeiling(message))
    );
  };
  if (words[0] === "" || words[0] === "list") {
    const before = words[1] === undefined ? messages.length : ordinal(words[1]);
    if (words.length > 2 || before < 0 || before > messages.length) return rt("ctxArchive.usage");
    const ids: number[] = [];
    let more = false;
    for (let index = before - 1; index >= 0; index--) {
      if (!archived(index)) continue;
      if (ids.length === ITEMS) {
        more = true;
        break;
      }
      ids.push(index);
    }
    const r = checkpoint?.receipt;
    const omittedRequests = checkpoint?.omittedRequests ?? r?.omittedRequests ?? 0;
    return [
      r &&
        rt(r.kind === "summary" ? "ctxArchive.summary" : "ctxArchive.clip", {
          start: r.from,
          end: r.upTo,
          before: r.beforeTokens,
          after: r.afterTokens,
        }),
      r?.fallback && rt("ctxArchive.fallback"),
      (r?.partial || checkpoint?.unsummarizedFrom !== undefined) && rt("ctxArchive.partial"),
      omittedRequests > 0 && rt("ctxArchive.requestsOmitted", { n: omittedRequests }),
      ids.length ? rt("ctxArchive.ids", { ids: ids.join(", ") }) : rt("ctxArchive.none"),
      more && `/context list ${ids.at(-1)}`,
      ids.length > 0 && rt("ctxArchive.usage"),
    ]
      .filter(Boolean)
      .join("\n");
  }
  const i = ordinal(words[0]);
  const offset = words[1] === undefined ? 0 : ordinal(words[1]);
  if (words.length > 2 || i < 0 || offset < 0) return rt("ctxArchive.usage");
  const message = messages[i];
  if (!message || !archived(i)) return rt("ctxArchive.missing");
  // No wire, reasoning, image bytes, call arguments or host-only details are exposed.
  const parts =
    typeof message.content === "string"
      ? [message.content]
      : message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  if (!length || offset >= length) return rt("ctxArchive.missing");
  const codeAt = (at: number) => {
    for (const part of parts) {
      if (at < part.length) return part.charCodeAt(at);
      at -= part.length;
    }
    return Number.NaN;
  };
  const splitPair = (at: number) =>
    at > 0 &&
    at < length &&
    codeAt(at - 1) >= 0xd800 &&
    codeAt(at - 1) <= 0xdbff &&
    codeAt(at) >= 0xdc00 &&
    codeAt(at) <= 0xdfff;
  if (splitPair(offset)) return rt("ctxArchive.usage");
  let start = 0;
  let page = "";
  for (const part of parts) {
    const left = Math.max(0, offset - start);
    if (left < part.length) page += part.slice(left, left + PAGE - page.length);
    start += part.length;
    if (page.length === PAGE) break;
  }
  if (splitPair(offset + page.length)) page = page.slice(0, -1);
  const end = offset + page.length;
  // Escape invisible controls in untrusted result text, including terminal escape sequences.
  const visible = [...page]
    .map((char) => {
      const c = char.charCodeAt(0);
      return (c < 32 && c !== 10 && c !== 9) ||
        (c >= 127 && c <= 159) ||
        (c >= 0x202a && c <= 0x202e) ||
        (c >= 0x2066 && c <= 0x2069) ||
        (char.length === 1 && c >= 0xd800 && c <= 0xdfff)
        ? `\\u${c.toString(16).padStart(4, "0")}`
        : char;
    })
    .join("");
  return [
    rt("ctxArchive.page", { i, offset, end, length }),
    visible,
    ...(end < length ? [`/context ${i} ${end}`] : []),
  ].join("\n");
}
