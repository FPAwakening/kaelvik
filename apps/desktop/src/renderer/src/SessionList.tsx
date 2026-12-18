import { useRef, useState } from "react";
import type { SessionSummary } from "../../shared.js";
import { Icon } from "./Icon.js";
import { useLocale, useT } from "./i18n.js";
import { groupSessions } from "./sessionGroups.js";
import { sessionTree } from "./sessionTree.js";
import { menuSpot, RowMenu, type Spot } from "./ui.js";

type Row = SessionSummary & { snippet?: string };

function shortWhen(ts: number, locale: string): string {
  const now = new Date();
  const date = new Date(ts);
  const sameDay =
    now.getFullYear() === date.getFullYear() &&
    now.getMonth() === date.getMonth() &&
    now.getDate() === date.getDate();
  return sameDay
    ? new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hour12: false }).format(
        date,
      )
    : new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric" }).format(date);
}

/**
 * The conversations of the open project, pinned first and then by date, each
 * with a menu to rename, pin, archive or export it. Search results are listed
 * as they come, without groups.
 */
export function SessionList({
  sessions,
  activeId,
  searching,
  onOpen,
  onDelete,
}: {
  sessions: readonly Row[];
  activeId?: string | undefined;
  /** True while the list shows search hits rather than every conversation. */
  searching: boolean;
  onOpen: (id: string) => void;
  onDelete: (id: string, title: string) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [menu, setMenu] = useState<{ id: string; at?: Spot | undefined }>();
  const [renaming, setRenaming] = useState<{ id: string; title: string }>();
  const [showArchived, setShowArchived] = useState(false);
  const [tree, setTree] = useState(false);
  const [note, setNote] = useState<string>();
  const grouped = searching
    ? { groups: [{ key: "hits", sessions: [...sessions] }], archived: 0 }
    : groupSessions(sessions, Date.now(), showArchived);
  const treeRows = searching || !tree ? undefined : sessionTree(sessions, showArchived);
  const groups = grouped.groups;
  const archived = treeRows?.archived ?? grouped.archived;
  const titles = new Map(sessions.map((session) => [session.id, session.title]));
  const branched = sessions.some((session) => session.parent !== undefined);

  const ahead = useRef<ReturnType<typeof setTimeout>>(undefined);
  const mark = (id: string, change: { title?: string; pinned?: boolean; archived?: boolean }) => {
    setMenu(undefined);
    void window.kaelvik.markSession(id, change);
  };
  const row = (session: Row, depth = 0) =>
    renaming?.id === session.id ? (
      <div className="item session" key={session.id}>
        <input
          className="rename"
          aria-label={t("sl.name")}
          // biome-ignore lint/a11y/noAutofocus: the person just chose to rename it
          autoFocus
          value={renaming.title}
          onChange={(event) => setRenaming({ id: session.id, title: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              mark(session.id, { title: renaming.title });
              setRenaming(undefined);
            } else if (event.key === "Escape") setRenaming(undefined);
          }}
          onBlur={() => {
            mark(session.id, { title: renaming.title });
            setRenaming(undefined);
          }}
        />
      </div>
    ) : (
      <div
        className={`item session${session.id === activeId ? " active" : ""}`}
        data-menu-open={menu?.id === session.id ? "true" : undefined}
        key={session.id}
        style={depth > 0 ? { paddingInlineStart: 8 + Math.min(depth, 8) * 16 } : undefined}
      >
        <button
          type="button"
          className="clip"
          aria-current={session.id === activeId ? "true" : undefined}
          title={session.snippet ?? session.title}
          onClick={() => onOpen(session.id)}
          // Resting on a row reads its end ahead, so the click shows it at once.
          onMouseEnter={() => {
            clearTimeout(ahead.current);
            ahead.current = setTimeout(() => void window.kaelvik.prefetchSession(session.id), 120);
          }}
          onMouseLeave={() => clearTimeout(ahead.current)}
          onContextMenu={(event) => {
            event.preventDefault();
            setMenu({ id: session.id, at: menuSpot(event) });
          }}
        >
          {session.pinned === true && <Icon name="pin" size={11} />}
          {session.title || t("app.pal.session.untitled")}
        </button>
        {session.branch !== undefined && (
          <span className="tag" title={t("sl.branch", { branch: session.branch })}>
            <Icon name="branch" size={10} />
          </span>
        )}
        {tree && session.archived === true && <span className="tag">{t("sl.archived")}</span>}
        {tree && session.parent !== undefined && (
          <span
            className="tag fork"
            title={
              titles.get(session.parent) === undefined
                ? t("sl.fork.gone", { n: session.fork ?? 0 })
                : t("sl.fork.from", {
                    title: titles.get(session.parent) ?? "",
                    n: session.fork ?? 0,
                  })
            }
          >
            {t("sl.fork")}
          </span>
        )}
        {session.state !== undefined && (
          <span className={`tag ${session.state === "waiting" ? "ask" : "ok"}`}>
            {session.state === "waiting"
              ? t("app.state.waiting")
              : session.state === "jobs"
                ? t("sl.bgjob")
                : t("app.state.running")}
          </span>
        )}
        <span className="session-tail">
          {session.state === undefined && (
            <span className="session-when" aria-hidden="true">
              {shortWhen(session.updatedAt, locale)}
            </span>
          )}
          <span className="session-acts">
            <button
              type="button"
              className="icon-btn more"
              aria-label={t("sl.more", { title: session.title })}
              aria-expanded={menu?.id === session.id}
              onClick={(event) =>
                setMenu(
                  menu?.id === session.id ? undefined : { id: session.id, at: menuSpot(event) },
                )
              }
            >
              ⋯
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={t("sl.delete", { title: session.title })}
              title={t("sl.delete.title")}
              onClick={() => onDelete(session.id, session.title)}
            >
              <Icon name="x" size={12} />
            </button>
          </span>
        </span>
        {menu?.id === session.id && (
          <RowMenu
            at={menu.at}
            onClose={() => setMenu(undefined)}
            items={[
              {
                label: t("app.menu.rename"),
                run: () => setRenaming({ id: session.id, title: session.title }),
              },
              {
                label: session.pinned === true ? t("sl.unpin") : t("sl.pin"),
                stay: true,
                run: () => mark(session.id, { pinned: session.pinned !== true }),
              },
              {
                label: session.archived === true ? t("sl.unarchive") : t("sl.archive"),
                stay: true,
                run: () => mark(session.id, { archived: session.archived !== true }),
              },
              {
                label: t("sl.clone"),
                run: () =>
                  void window.kaelvik.cloneSession(session.id).then((copy) => {
                    if (copy === null) setNote(t("sl.cloneFailed"));
                    else onOpen(copy);
                  }),
              },
              {
                label: t("sl.export"),
                run: () =>
                  void window.kaelvik.exportSession(session.id).then((path) => {
                    if (path !== null) setNote(t("sl.exported", { path }));
                  }),
              },
              {
                label: t("sl.handoff"),
                title: t("sl.handoff.title"),
                run: () =>
                  void window.kaelvik.exportHandoff(session.id).then((done) => {
                    if (done !== null) setNote(done.message);
                  }),
              },
            ]}
          />
        )}
      </div>
    );

  return (
    <>
      {!searching && (tree || branched) && (
        <button
          type="button"
          className="link-btn tree-toggle"
          aria-pressed={tree}
          onClick={() => setTree(!tree)}
        >
          {tree ? t("sl.view.time") : t("sl.view.tree")}
        </button>
      )}
      {treeRows !== undefined
        ? treeRows.rows.map(({ session, depth }) => row(session, depth))
        : groups.map((group) => (
            <div className="session-group" key={group.key}>
              {group.label !== undefined && <span className="group-label">{t(group.label)}</span>}
              {group.sessions.map((session) => row(session))}
            </div>
          ))}
      {!searching && archived > 0 && (
        <button
          type="button"
          className="link-btn archived-toggle"
          onClick={() => setShowArchived(!showArchived)}
        >
          {showArchived ? t("sl.archived.hide") : t("sl.archived.show", { n: archived })}
        </button>
      )}
      {note !== undefined && (
        <span className="sub" style={{ padding: "4px 12px" }} title={note}>
          {note}
        </span>
      )}
    </>
  );
}
