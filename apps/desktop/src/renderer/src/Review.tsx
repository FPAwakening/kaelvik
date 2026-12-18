import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Icon } from "./Icon.js";
import { useT } from "./i18n.js";
import {
  commentKey,
  editComment,
  type LineComment,
  reviewFor,
  sendReview,
  subscribeReview,
} from "./reviewComments.js";

/** A line of a change the person picked to comment on. */
export interface PickedLine {
  side: "new" | "old";
  line: number;
  code: string;
}

/** One file change as the review page shows it. */
export interface ReviewChange {
  snapshot: string;
  path: string;
  created: boolean;
  added: number;
  removed: number;
  diff: string;
  settled?: string;
}

/**
 * The whole conversation's changes on one screen: the files on the left,
 * every change to the chosen one on the right, each undoable, plus undoing
 * everything at once. Esc closes it.
 */
export function ReviewView({
  session,
  changes,
  busy,
  settledLabel,
  renderDiff,
  onRollback,
  onClose,
  onSendComments,
  extra,
}: {
  session: string;
  /** Newest changes first, so each rollback restores the input to the next. */
  changes: readonly ReviewChange[];
  busy: boolean;
  settledLabel: (settled: string) => string;
  /** `onLine`, when given, makes each line pickable for a comment; `marked` are the keys already commented. */
  renderDiff: (
    diff: string,
    onLine?: (line: PickedLine) => void,
    marked?: ReadonlySet<string>,
  ) => ReactNode;
  onRollback: (snapshot: string) => Promise<void>;
  onClose: () => void;
  /** Hands the line comments to the agent as one message (ADR 0062); without it lines are not commentable. */
  onSendComments?: (text: string) => Promise<boolean>;
  /** Shown in the header, such as applying a worktree's changes. */
  extra?: ReactNode;
}) {
  const t = useT();
  const review = useSyncExternalStore(subscribeReview, () => reviewFor(session));
  const files = [...new Set(changes.map((change) => change.path))];
  const [editing, setEditing] = useState<LineComment | undefined>(() =>
    [...review.drafts.values()].at(-1),
  );
  const [picked, setPicked] = useState(editing?.path ?? files[0]);
  const shown = picked !== undefined && files.includes(picked) ? picked : files[0];
  const draft = editing && (review.drafts.get(commentKey(editing)) ?? editing);
  const editor = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (editing?.path === shown) editor.current?.focus();
  }, [editing, shown]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);
  const open = changes.filter((change) => change.settled === undefined);
  const snapshots = new Set(changes.map((change) => change.snapshot));
  const comments = review.comments.filter(
    (comment) => snapshots.has(comment.snapshot) && !review.drafts.has(commentKey(comment)),
  );
  const marked = new Map<string, Set<string>>();
  for (const comment of [...comments, ...review.drafts.values()]) {
    if (comment.path !== shown) continue;
    const lines = marked.get(comment.snapshot) ?? new Set<string>();
    lines.add(`${comment.side}:${comment.line}`);
    marked.set(comment.snapshot, lines);
  }
  const pick = (snapshot: string, path: string) => (line: PickedLine) => {
    const key = commentKey({ snapshot, path, ...line });
    const existing = review.comments.find((comment) => commentKey(comment) === key);
    setEditing(existing ?? { snapshot, path, ...line, text: "" });
  };
  const finishDraft = (action: "save" | "cancel") => {
    if (draft === undefined) return;
    editComment(session, draft, action);
    setEditing(undefined);
  };
  const sendComments = async () => {
    if (onSendComments !== undefined && (await sendReview(session, comments, onSendComments)))
      onClose();
  };
  const undoAll = async () => {
    if (!window.confirm(t("review.undoAll.ask", { n: open.length }))) return;
    for (const change of open) await onRollback(change.snapshot);
  };
  const totals = (path: string) =>
    changes
      .filter((change) => change.path === path)
      .reduce(
        (sum, change) => ({
          added: sum.added + change.added,
          removed: sum.removed + change.removed,
        }),
        { added: 0, removed: 0 },
      );
  return (
    <div className="review-page" role="dialog" aria-label={t("review.h")}>
      <div className="review-head">
        <b>{t("review.h")}</b>
        <span className="sub">
          {t("review.counts", { files: files.length, open: open.length })}
        </span>
        <span className="grow" />
        {onSendComments !== undefined && comments.length > 0 && (
          <button
            type="button"
            className="btn primary"
            disabled={review.status === "sending"}
            onClick={sendComments}
          >
            {t("review.send", { n: comments.length })}
          </button>
        )}
        {extra}
        <button
          type="button"
          className="btn"
          disabled={busy || open.length === 0}
          onClick={() => void undoAll()}
        >
          {t("review.undoAll")}
        </button>
        <button type="button" className="icon-btn" aria-label={t("review.close")} onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      {review.status === "failed" && (
        <p role="alert" className="sub warn">
          {t("review.sendFailed")}
        </p>
      )}
      {files.length === 0 ? (
        <p className="sub" style={{ padding: 20 }}>
          {t("review.empty")}
        </p>
      ) : (
        <div className="review-body">
          <div className="review-files" role="listbox" aria-label={t("review.files")}>
            {files.map((path) => {
              const sum = totals(path);
              const allUndone = changes.every(
                (change) => change.path !== path || change.settled !== undefined,
              );
              return (
                <button
                  type="button"
                  role="option"
                  aria-selected={path === shown}
                  key={path}
                  className={path === shown ? "on" : undefined}
                  onClick={() => setPicked(path)}
                >
                  <span className={`clip${allUndone ? " reverted" : ""}`} title={path}>
                    {path}
                  </span>
                  <span className={`tag ok${sum.added === 0 ? " zero" : ""}`}>+{sum.added}</span>
                  <span className={`tag deny${sum.removed === 0 ? " zero" : ""}`}>
                    -{sum.removed}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="review-diff">
            {onSendComments !== undefined && (
              <p className="sub review-comment-hint">{t("review.hint")}</p>
            )}
            {comments.length > 0 && (
              <ol className="review-comments" aria-label={t("review.comments")}>
                {comments.map((comment) => (
                  <li key={commentKey(comment)}>
                    <code>
                      {comment.path}:{comment.line}
                    </code>{" "}
                    {comment.text}{" "}
                    <code title={comment.snapshot}>#{comment.snapshot.slice(0, 8)}</code>
                  </li>
                ))}
              </ol>
            )}
            {changes
              .filter((change) => change.path === shown)
              .map((change, index) => (
                <div className="review-change" key={change.snapshot}>
                  <div className="review-change-head">
                    <span className="sub">
                      {change.created
                        ? t("review.change.new", { n: index + 1 })
                        : t("review.change", { n: index + 1 })}{" "}
                      · +{change.added} -{change.removed} ·{" "}
                      <code title={change.snapshot}>#{change.snapshot.slice(0, 8)}</code>
                    </span>
                    {change.settled === undefined ? (
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() => void onRollback(change.snapshot)}
                      >
                        {t("app.undo")}
                      </button>
                    ) : (
                      <span className="tag ask">{settledLabel(change.settled)}</span>
                    )}
                  </div>
                  {draft?.snapshot === change.snapshot && draft.path === change.path && (
                    <div className="review-comment-edit">
                      <span className="sub">
                        {draft.side === "old"
                          ? t("review.comment.old", { line: draft.line })
                          : t("review.comment.line", { line: draft.line })}
                        <code>{draft.code.slice(0, 80)}</code>
                      </span>
                      <textarea
                        ref={editor}
                        aria-label={t("review.comments")}
                        value={draft.text}
                        placeholder={t("review.comment.ph")}
                        onChange={(event) =>
                          editComment(session, { ...draft, text: event.target.value }, "edit")
                        }
                      />
                      <span className="row">
                        <button
                          type="button"
                          className="btn primary"
                          onClick={() => finishDraft("save")}
                        >
                          {t("review.comment.save")}
                        </button>
                        <button type="button" className="btn" onClick={() => finishDraft("cancel")}>
                          {t("common.cancel")}
                        </button>
                      </span>
                    </div>
                  )}
                  {onSendComments === undefined
                    ? renderDiff(change.diff)
                    : renderDiff(
                        change.diff,
                        pick(change.snapshot, change.path),
                        marked.get(change.snapshot),
                      )}
                </div>
              ))}
          </div>
        </div>
      )}
    </div>
  );
}
