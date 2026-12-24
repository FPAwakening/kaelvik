import { useCallback, useEffect, useRef, useState } from "react";
import type {
  GroupHistoryContext,
  GroupHistoryHit,
  GroupHistoryLocation,
  GroupHistoryPage,
} from "../../group-history.js";
import { useLocale, useT } from "./i18n.js";
import "./styles/group-history.css";

export function GroupHistory({
  project,
  group,
  initial,
  close,
}: {
  project: string;
  group?: string | undefined;
  initial?: GroupHistoryLocation | undefined;
  close: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  const target = useRef<HTMLElement>(null);
  const generation = useRef(0);
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [page, setPage] = useState<GroupHistoryPage>();
  const [context, setContext] = useState<GroupHistoryContext>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const date = (value: number) => new Date(value).toLocaleString(locale);
  const requestPage = async (term: string, next?: NonNullable<GroupHistoryPage["next"]>) => {
    if (!term.trim()) return;
    const token = ++generation.current;
    setBusy(true);
    setError(false);
    setSubmitted(term);
    if (!next) setPage(undefined);
    try {
      const result = await window.kaelvik.groupHistory(project, {
        query: term,
        ...(group ? { group } : {}),
        ...(next ? { cursor: next } : {}),
      });
      if (generation.current === token) setPage(result);
    } catch {
      if (generation.current === token) setError(true);
    } finally {
      if (generation.current === token) setBusy(false);
    }
  };
  const locate = useCallback(
    async (hit: GroupHistoryLocation) => {
      const token = ++generation.current;
      setError(false);
      setBusy(true);
      try {
        const result = await window.kaelvik.groupHistoryContext(project, {
          group: hit.group,
          topic: hit.topic,
          message: hit.message,
        });
        if (generation.current === token) setContext(result);
      } catch {
        if (generation.current === token) setError(true);
      } finally {
        if (generation.current === token) setBusy(false);
      }
    },
    [project],
  );
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    if (initial) void locate(initial);
    return () => {
      generation.current++;
      node?.close();
    };
  }, [initial, locate]);
  useEffect(() => {
    if (context) target.current?.scrollIntoView({ block: "center" });
  }, [context]);
  return (
    <dialog
      className="gc-modal gc-history-modal"
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      data-group-history="dialog"
    >
      <div className="gc-modal-inner">
        <header className="gc-modal-head">
          <h2>{t("group.history.title")}</h2>
          <button type="button" onClick={close} aria-label={t("group.ui.close")}>
            ×
          </button>
        </header>
        <div className="gc-modal-body gc-history-body">
          {context ? (
            <>
              <header className="gc-history-location">
                <strong>
                  {context.groupTitle} · {context.topicTitle}
                </strong>
                <small>{t("group.history.readonly")}</small>
              </header>
              {context.messages.map((message) => (
                <article
                  key={message.id}
                  ref={message.id === context.location.message ? target : undefined}
                  data-group-history={
                    message.id === context.location.message ? "located" : "context"
                  }
                  data-message={message.id}
                  className={
                    message.id === context.location.message
                      ? "gc-card gc-history-target"
                      : "gc-card"
                  }
                >
                  <header className="gc-message-head">
                    <strong>{message.sender || t("group.ui.user")}</strong>
                    {message.id === context.location.message && (
                      <small className="gc-lead">{t("group.history.located")}</small>
                    )}
                    <time className="gc-muted">{date(message.at)}</time>
                  </header>
                  <div className="gc-message-text">{message.text}</div>
                  {message.truncated && (
                    <small className="gc-muted">{t("group.history.truncated")}</small>
                  )}
                </article>
              ))}
            </>
          ) : (
            <>
              <p className="gc-muted">
                {t(group ? "group.history.groupScope" : "group.history.projectScope")}
              </p>
              <form
                className="gc-history-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!busy) void requestPage(query);
                }}
              >
                <input
                  aria-label={t("group.history.keyword")}
                  placeholder={t("group.history.keyword")}
                  value={query}
                  maxLength={200}
                  data-group-history="query"
                  onChange={(e) => setQuery(e.target.value)}
                />
                <button
                  type="submit"
                  className="gc-primary"
                  data-group-history="submit"
                  disabled={!query.trim() || busy}
                >
                  {t("group.history.search")}
                </button>
              </form>
              {page && (
                <div className="gc-history-results" data-group-history="results">
                  {!page.hits.length && (
                    <p className="gc-muted">
                      {t(page.next ? "group.history.emptyPage" : "group.history.empty")}
                    </p>
                  )}
                  {page.hits.map((hit: GroupHistoryHit) => (
                    <button
                      key={`${hit.group}:${hit.message}`}
                      type="button"
                      data-group-history="hit"
                      data-message={hit.message}
                      className="gc-card gc-history-hit"
                      disabled={busy}
                      onClick={() => void locate(hit)}
                    >
                      <strong>
                        {hit.groupTitle} · {hit.topicTitle}
                      </strong>
                      <small className="gc-muted">
                        {hit.sender || t("group.ui.user")} · {date(hit.at)}
                      </small>
                      <span>{hit.snippet}</span>
                    </button>
                  ))}
                  {page.next && (
                    <button
                      type="button"
                      data-group-history="next"
                      disabled={busy}
                      onClick={() => void requestPage(submitted, page.next)}
                    >
                      {t("group.history.next")}
                    </button>
                  )}
                </div>
              )}
            </>
          )}
          {busy && <p role="status">{t("common.loading")}</p>}
          {error && <p role="alert">{t("group.history.error")}</p>}
        </div>
        <footer className="gc-modal-footer">
          {context && !initial && (
            <button type="button" onClick={() => setContext(undefined)}>
              {t("group.history.results")}
            </button>
          )}
          <button type="button" data-group-history="close" onClick={close}>
            {t("group.ui.close")}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
