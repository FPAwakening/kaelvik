/**
 * The strip above the transcript: title (double-click to rename), the
 * workspace path, the context ring with its usage popover, the session's
 * spend, the worktree pill and the work-panel toggle.
 */
import { useState } from "react";
import { type AppInfo, projectName } from "../../shared.js";
import { costOf, formatTokens, money } from "./format.js";
import { Icon } from "./Icon.js";
import { useT } from "./i18n.js";
import type { WorktreeInfo } from "./SessionWorktree.js";
import type { State } from "./transcript.js";

export function SessionHead({
  info,
  workspace,
  project,
  items,
  contextUsed,
  sessionId,
  onMeeting,
  onDiscuss,
  onGroupExcerpt,
  sessionTitle,
  onRenamed,
  worktree,
  changesCount,
  onBrowser,
  onPanelToggle,
}: {
  info: AppInfo;
  workspace: string;
  /** The workspace's display name — the renamed project when there is one. */
  project?: string | undefined;
  items: State["items"];
  contextUsed: number;
  sessionId: string | undefined;
  onMeeting?: (() => void) | undefined;
  onDiscuss?: (() => void) | undefined;
  onGroupExcerpt?: (() => void) | undefined;
  sessionTitle: string | undefined;
  onRenamed: (() => void) | undefined;
  worktree: WorktreeInfo | null;
  changesCount: number;
  onBrowser: () => void;
  onPanelToggle: () => void;
}) {
  const t = useT();
  const [ctxOpen, setCtxOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState<string>();

  const usages = items.flatMap((item) =>
    item.kind === "user" && item.usage !== undefined ? [item.usage] : [],
  );
  const totalIn = usages.reduce((sum, u) => sum + u.input, 0);
  const totalOut = usages.reduce((sum, u) => sum + u.output, 0);
  const totalCached = usages.reduce((sum, u) => sum + (u.cached ?? 0), 0);
  const cachePct = totalIn > 0 ? Math.round((totalCached / totalIn) * 100) : 0;
  // The session's spend, when every answered turn's model is priced.
  const turnsCost = items.flatMap((item) =>
    item.kind === "user" && item.usage !== undefined
      ? [costOf(item.usage, info.models, item.routed?.model ?? info.modelId)]
      : [],
  );
  const sessionCost =
    turnsCost.length > 0 && turnsCost.every((part) => part !== undefined)
      ? turnsCost.reduce((sum, part) => sum + (part ?? 0), 0)
      : undefined;
  const ctxRatio = info.contextTokens > 0 ? Math.min(1, contextUsed / info.contextTokens) : 0;
  const ringCircumference = 2 * Math.PI * 6;

  const commitSessionTitle = () => {
    const next = editingTitle?.trim();
    setEditingTitle(undefined);
    if (sessionId === undefined || next === undefined || next === "" || next === sessionTitle)
      return;
    void window.kaelvik.markSession(sessionId, { title: next }).then(() => onRenamed?.());
  };

  return (
    <div className="chat-head">
      <h1 className="clip">{project ?? projectName(workspace)}</h1>
      {onMeeting && (
        <button type="button" className="btn" data-meet="return-meeting" onClick={onMeeting}>
          <Icon name="meetings" />
          {t("meet.minutes")}
        </button>
      )}
      {sessionId !== undefined &&
        (editingTitle !== undefined ? (
          <input
            className="rename session-head-rename"
            aria-label={t("sl.name")}
            // biome-ignore lint/a11y/noAutofocus: user initiated inline title edit
            autoFocus
            value={editingTitle}
            onChange={(event) => setEditingTitle(event.target.value)}
            onBlur={commitSessionTitle}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) commitSessionTitle();
              else if (event.key === "Escape") setEditingTitle(undefined);
            }}
          />
        ) : (
          sessionTitle !== undefined &&
          sessionTitle !== "" && (
            <button
              type="button"
              className="session-head-title clip"
              title={`${sessionTitle}\n${t("sess.rename.hint")}`}
              onDoubleClick={() => setEditingTitle(sessionTitle)}
            >
              {sessionTitle}
            </button>
          )
        ))}
      <button
        type="button"
        className="pill clip path-open"
        style={{ flex: "0 1 auto" }}
        title={`${workspace}\n${t("sess.head.openPath")}`}
        onClick={() => void window.kaelvik.openFolder()}
        onContextMenu={(event) => {
          event.preventDefault();
          void window.kaelvik.openFolder();
        }}
      >
        {workspace}
      </button>
      {contextUsed > 0 && info.contextTokens > 0 && (
        <span className="ctx-wrap">
          <button
            type="button"
            className={`ctx ctx-ring${ctxRatio > 0.85 ? " warn" : ""}`}
            title={t("sess.context.title")}
            aria-expanded={ctxOpen}
            onClick={() => setCtxOpen((was) => !was)}
          >
            <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="8" cy="8" r="6" fill="none" stroke="var(--line-strong)" strokeWidth="2" />
              <circle
                cx="8"
                cy="8"
                r="6"
                fill="none"
                stroke={ctxRatio > 0.85 ? "var(--warn)" : "var(--accent-fg)"}
                strokeWidth="2"
                strokeDasharray={`${ctxRatio * ringCircumference} ${ringCircumference}`}
                transform="rotate(-90 8 8)"
              />
            </svg>
            {t("sess.context", {
              used: formatTokens(contextUsed),
              total: formatTokens(info.contextTokens),
            })}
          </button>
          {ctxOpen && (
            <>
              {/* biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: click-outside backdrop */}
              <div className="menu-backdrop" onClick={() => setCtxOpen(false)} />
              <div className="ctx-pop" role="dialog" aria-label={t("sess.context.title")}>
                <b>
                  {t("sess.context", {
                    used: formatTokens(contextUsed),
                    total: formatTokens(info.contextTokens),
                  })}{" "}
                  ({Math.round(ctxRatio * 100)}%)
                </b>
                <span>{t("sess.ctx.turns", { n: usages.length })}</span>
                <span>
                  {t("sess.ctx.inOut", {
                    input: formatTokens(totalIn),
                    output: formatTokens(totalOut),
                  })}
                </span>
                <span>
                  {t("sess.ctx.cache", {
                    pct: cachePct,
                    cached: formatTokens(totalCached),
                  })}
                </span>
                {sessionCost !== undefined && (
                  <span>{t("sess.ctx.cost", { cost: `≈${money(sessionCost)}` })}</span>
                )}
              </div>
            </>
          )}
        </span>
      )}
      {sessionCost !== undefined && (
        <span className="ctx" title={t("sess.cost.title")}>
          ≈{money(sessionCost)}
        </span>
      )}
      {worktree !== null && (
        <span className="pill wt" title={t("sess.worktree.title", { path: worktree.path })}>
          <Icon name="branch" size={12} /> {worktree.branch}
        </span>
      )}
      {onGroupExcerpt && items.some((item) => item.kind === "user") && (
        <button
          type="button"
          className="btn"
          title={t("group.ui.excerpt")}
          onClick={onGroupExcerpt}
        >
          {t("group.ui.excerpt")}
        </button>
      )}
      {onDiscuss && !onMeeting && items.some((item) => item.kind === "user") && (
        <button
          type="button"
          className="btn grow"
          data-meet="discuss"
          title={t("meet.fromChat")}
          onClick={onDiscuss}
        >
          <Icon name="meetings" />
          {t("meet.discuss")}
        </button>
      )}
      <button
        type="button"
        className="btn grow"
        id="open-browser"
        onClick={onBrowser}
        title={`${t("panel.preview.focus")} · ${window.kaelvik.platform === "darwin" ? "⌘" : "Ctrl+"}L`}
        aria-keyshortcuts="Control+L Meta+L"
      >
        <Icon name="globe" />
        {t("panel.preview.open")}
      </button>
      <button type="button" className="btn" id="panel-toggle" onClick={onPanelToggle}>
        <Icon name="diff" />
        {t("panel.changes", { count: changesCount })}
      </button>
    </div>
  );
}
