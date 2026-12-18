/**
 * Line comments on the agent's changes (ADR 0062): the person marks lines in
 * the review, writes what should change, and the comments go back to the
 * agent as one message it can work through.
 */

import { tNow } from "./i18n.js";

/** A comment on one line of one file's change. */
export interface LineComment {
  snapshot: string;
  path: string;
  /** Which side's numbering `line` uses: the file after the change, or before it for a removed line. */
  side: "new" | "old";
  line: number;
  /** The line's text as the diff shows it. */
  code: string;
  text: string;
}

/** The key a line is remembered by, so a second comment on it replaces the first. */
export function commentKey(
  comment: Pick<LineComment, "snapshot" | "path" | "side" | "line">,
): string {
  return `${comment.snapshot}\u0000${comment.path}\u0000${comment.side}\u0000${comment.line}`;
}

/** One comment added or replaced, in file and line order. */
export function withComment(list: readonly LineComment[], comment: LineComment): LineComment[] {
  const key = commentKey(comment);
  const rest = list.filter((item) => commentKey(item) !== key);
  if (comment.text.trim() === "") return rest;
  return [...rest, { ...comment, text: comment.text.trim() }].sort((a, b) =>
    a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1,
  );
}

const MAX_CODE = 200;

/** The message that hands the comments to the agent. */
export function commentsMessage(comments: readonly LineComment[]): string {
  const lines = comments.map((comment, index) => {
    const code =
      comment.code.length > MAX_CODE ? `${comment.code.slice(0, MAX_CODE)}…` : comment.code;
    const where = tNow("review.msg.where", {
      path: comment.path,
      line: comment.line,
      side: comment.side === "old" ? tNow("review.msg.oldSide") : "",
    });
    return [
      `${index + 1}. \`${where}\` · \`#${comment.snapshot}\``,
      `   > ${code.trim() === "" ? tNow("review.msg.emptyLine") : code}`,
      `   ${comment.text.replace(/\n/g, "\n   ")}`,
    ].join("\n");
  });
  return [tNow("review.msg.intro", { n: comments.length }), "", ...lines].join("\n");
}

interface ReviewState {
  comments: readonly LineComment[];
  drafts: ReadonlyMap<string, LineComment>;
  status: "idle" | "sending" | "failed";
}

// Drafts contain source text. Keep them in this window only, across dialog and session remounts.
const reviews = new Map<string, ReviewState>();
const empty: ReviewState = { comments: [], drafts: new Map(), status: "idle" };
const listeners = new Set<() => void>();

export function subscribeReview(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function reviewFor(session: string): ReviewState {
  return reviews.get(session) ?? empty;
}

function updateReview(session: string, next: ReviewState) {
  if (next.comments.length === 0 && next.drafts.size === 0) reviews.delete(session);
  else reviews.set(session, next);
  for (const listener of listeners) listener();
}

export function discardReview(session: string) {
  updateReview(session, empty);
}

export function editComment(
  session: string,
  comment: LineComment,
  action: "edit" | "save" | "cancel",
) {
  const current = reviewFor(session);
  const drafts = new Map(current.drafts);
  const key = commentKey(comment);
  drafts.delete(key);
  if (action === "edit") drafts.set(key, comment);
  const comments = action === "save" ? withComment(current.comments, comment) : current.comments;
  updateReview(session, { ...current, comments, drafts });
}

export async function sendReview(
  session: string,
  comments: readonly LineComment[],
  send: (text: string) => Promise<boolean>,
): Promise<boolean> {
  const current = reviewFor(session);
  if (current.status === "sending" || comments.length === 0) return false;
  updateReview(session, { ...current, status: "sending" });
  const accepted = await send(commentsMessage(comments)).catch(() => false);
  const latest = reviewFor(session);
  if (latest.status !== "sending") return false;
  // An edit made while the send was pending must survive even when it has the same line key.
  const remaining = accepted
    ? latest.comments.filter((item) => !comments.includes(item))
    : latest.comments;
  updateReview(session, { ...latest, comments: remaining, status: accepted ? "idle" : "failed" });
  return accepted && remaining.length === 0 && latest.drafts.size === 0;
}
