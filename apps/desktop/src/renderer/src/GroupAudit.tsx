import type { MessageKey } from "@kaelvik/i18n";
import { useEffect, useState } from "react";
import type { GroupAuditPage } from "../../group-audit-types.js";
import { useLocale, useT } from "./i18n.js";
import "./styles/group-audit.css";

export function GroupAudit({ project, group }: { project: string; group: string }) {
  const t = useT();
  const tr = (key: string) => t(`group.ui.${key}` as MessageKey);
  const locale = useLocale();
  const [cursors, setCursors] = useState<number[]>([]);
  const [version, setVersion] = useState(0);
  const before = cursors.at(-1);
  const [page, setPage] = useState<GroupAuditPage>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    void version;
    setPage(undefined);
    setFailed(false);
    void window.kaelvik.groupAudit(project, group, before, 20).then(
      (data) => {
        if (current) setPage(data);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [project, group, before, version]);

  return (
    <section className="gc-audit" data-group="audit" aria-busy={!page && !failed}>
      <p className="gc-muted">{tr("auditHint")}</p>
      <div className="gc-actions gc-audit-controls">
        <button
          type="button"
          onClick={() => {
            setCursors([]);
            setVersion((n) => n + 1);
          }}
        >
          {tr("auditRefresh")}
        </button>
        <button
          type="button"
          data-group="audit-newer"
          disabled={!before}
          onClick={() => setCursors((prev) => prev.slice(0, -1))}
        >
          {tr("auditNewer")}
        </button>
        <button
          type="button"
          data-group="audit-older"
          disabled={!page?.nextBefore}
          onClick={() => {
            const cursor = page?.nextBefore;
            if (cursor) setCursors((prev) => [...prev, cursor]);
          }}
        >
          {tr("auditOlder")}
        </button>
      </div>
      {failed ? (
        <p role="alert">{t("meeting.storage")}</p>
      ) : !page ? (
        <p role="status">{t("common.loading")}</p>
      ) : !page.events.length ? (
        <p>{tr("auditEmpty")}</p>
      ) : (
        <ol className="gc-audit-list">
          {page.events.map((event) => (
            <li
              key={event.sequence}
              data-group="audit-event"
              data-kind={event.kind}
              data-sequence={event.sequence}
            >
              <header>
                <strong>{tr(`auditKind.${event.kind}`)}</strong>
                <small>
                  #{event.sequence} · {tr("auditRevision")} {event.revision}
                </small>
              </header>
              <time dateTime={new Date(event.at).toISOString()}>
                {new Date(event.at).toLocaleString(locale)}
              </time>
              {(event.messages.length > 0 || event.tasks.length > 0 || event.subject) && (
                <details>
                  <summary>{tr("auditChanges")}</summary>
                  {event.subject && (
                    <small>
                      {tr("auditSubject")}: <code>{event.subject}</code>
                    </small>
                  )}
                  {event.messages.map((m) => (
                    <div key={m.id}>
                      {tr("auditMessage")} <code>{m.id.slice(0, 8)}</code> ·{" "}
                      {m.from && <>{tr(m.from)} → </>}
                      {tr(m.to)}
                    </div>
                  ))}
                  {event.tasks.map((a) => (
                    <div key={a.id}>
                      {tr("auditTask")} <code>{a.id.slice(0, 8)}</code> ·{" "}
                      {a.from && <>{tr(a.from)} → </>}
                      {tr(a.to)} {a.accepted && tr("accepted")}
                    </div>
                  ))}
                </details>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
