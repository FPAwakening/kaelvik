import type { MessageKey } from "@kaelvik/i18n";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrowserPreview, type BrowserRequest } from "./BrowserPreview.js";
import type { SessionDrafts } from "./drafts.js";
import { Icon } from "./Icon.js";
import { tNow, useT } from "./i18n.js";
import { localServices } from "./localServices.js";

export type PanelTab = "changes" | "terminal" | "files" | "preview";

function ServiceLinks({ output, open }: { output: string; open: (url: string) => void }) {
  const t = useT();
  const addresses = useMemo(() => localServices(output), [output]);
  return addresses.map((url) => (
    <button
      key={url}
      type="button"
      className="link-btn service-link"
      title={url}
      onClick={() => open(url)}
    >
      {t("panel.preview.open")} · {url}
    </button>
  ));
}

/** The person's own terminal: each line runs through the security core's confined shell. */
function TerminalBox({ open }: { open: (url: string) => void }) {
  const t = useT();
  const [log, setLog] = useState<{ cmd: string; out: string; err: boolean }[]>([]);
  const [pending, setPending] = useState(false);
  const [draft, setDraft] = useState("");
  const run = async () => {
    const command = draft.trim();
    if (command === "" || pending) return;
    setPending(true);
    setDraft("");
    const res = await window.kaelvik.runTerminal(command);
    setLog((list) => [...list, { cmd: command, out: res.output, err: !res.ok }]);
    setPending(false);
  };
  return (
    <div className="term-box">
      {log.map((entry, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the log is append-only
        <div key={index}>
          <div className="tool">
            <b>$</b>
            <span className="clip">{entry.cmd}</span>
          </div>
          {entry.out !== "" && (
            <div className={entry.err ? "tool-out warn-out" : "tool-out"}>{entry.out}</div>
          )}
          <ServiceLinks output={entry.out} open={open} />
        </div>
      ))}
      <form
        className="term-input"
        onSubmit={(event) => {
          event.preventDefault();
          void run();
        }}
      >
        <span className="term-prompt">›</span>
        <input
          value={draft}
          disabled={pending}
          placeholder={pending ? t("panel.term.running") : t("panel.term.ph")}
          aria-label={t("panel.term.ph")}
          onChange={(event) => setDraft(event.target.value)}
        />
      </form>
    </div>
  );
}

/** A change the agent made with an editing tool, which can be undone. */
export interface PanelChange {
  snapshot: string;
  path: string;
  added: number;
  removed: number;
  diff: string;
  settled?: "rolled_back" | "conflict" | "unknown" | "denied";
}

/** A file a command changed, as the security core observed; these cannot be undone here. */
export interface PanelCommandChange {
  id: string;
  path: string;
  kind: "added" | "modified" | "deleted";
}

export interface PanelTodo {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface PanelJob {
  id: number;
  command: string;
  running: boolean;
}

/** The most files a filter lists; more than that and the filter should be narrowed. */
const MAX_MATCHES = 200;

interface Folder {
  folders: Map<string, Folder>;
  files: string[];
}

/** The project's files as a tree, from their paths. */
function treeOf(paths: readonly string[]): Folder {
  const root: Folder = { folders: new Map(), files: [] };
  for (const path of paths) {
    const parts = path.split("/");
    let at = root;
    for (const part of parts.slice(0, -1)) {
      let next = at.folders.get(part);
      if (next === undefined) {
        next = { folders: new Map(), files: [] };
        at.folders.set(part, next);
      }
      at = next;
    }
    at.files.push(parts.at(-1) ?? path);
  }
  return root;
}

function FileRow({
  path,
  label,
  onPreview,
  onMention,
  onReveal,
}: {
  path: string;
  label: string;
  onPreview: (path: string) => void;
  onMention: (path: string) => void;
  onReveal: (path: string) => void;
}) {
  const t = useT();
  return (
    <div className="tool file-row">
      <button
        type="button"
        className="link-btn clip"
        title={t("panel.files.mention.of", { path })}
        onClick={() => onMention(path)}
      >
        {label}
      </button>
      <button
        type="button"
        className="icon-btn preview-btn"
        aria-label={t("panel.file.preview")}
        title={t("panel.file.preview")}
        onClick={() => onPreview(path)}
      >
        <Icon name="eye" size={13} />
      </button>
      <button
        type="button"
        className="icon-btn"
        aria-label={t("panel.reveal.of", { path })}
        title={t("panel.reveal")}
        onClick={() => onReveal(path)}
      >
        <Icon name="folder" size={13} />
      </button>
    </div>
  );
}

/** One folder: its contents are drawn only while it is open, so a large project costs nothing closed. */
function FolderRows({
  folder,
  prefix,
  onPreview,
  onMention,
  onReveal,
}: {
  folder: Folder;
  prefix: string;
  onPreview: (path: string) => void;
  onMention: (path: string) => void;
  onReveal: (path: string) => void;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const names = [...folder.folders.keys()].sort((a, b) => a.localeCompare(b));
  return (
    <>
      {names.map((name) => {
        const shown = open.has(name);
        return (
          <div key={name} className="folder">
            <button
              type="button"
              className="tool folder-row"
              aria-expanded={shown}
              onClick={() => {
                const next = new Set(open);
                if (shown) next.delete(name);
                else next.add(name);
                setOpen(next);
              }}
            >
              <Icon name={shown ? "down" : "right"} size={12} />
              <span className="clip">{name}</span>
            </button>
            {shown && (
              <div className="folder-in">
                <FolderRows
                  folder={folder.folders.get(name) as Folder}
                  prefix={`${prefix}${name}/`}
                  onPreview={onPreview}
                  onMention={onMention}
                  onReveal={onReveal}
                />
              </div>
            )}
          </div>
        );
      })}
      {[...folder.files]
        .sort((a, b) => a.localeCompare(b))
        .map((name) => (
          <FileRow
            key={name}
            path={`${prefix}${name}`}
            label={name}
            onPreview={onPreview}
            onMention={onMention}
            onReveal={onReveal}
          />
        ))}
    </>
  );
}

function Files({
  sessionId,
  drafts,
  files,
  onMention,
  onReveal,
}: {
  sessionId: string | undefined;
  drafts: SessionDrafts;
  files: readonly string[];
  onMention: (path: string) => void;
  onReveal: (path: string) => void;
}) {
  const t = useT();
  const [filter, setFilter] = useState("");
  const [preview, setPreview] = useState<{
    path: string;
    loading?: boolean;
    text?: string;
    truncated?: boolean;
    ticket?: string;
    base?: string;
    error?: string;
    editing?: boolean;
    draft?: string;
    saving?: boolean;
    notice?: { ok: boolean; text: string };
  }>();
  const revision = useRef(0);
  const openPreview = useCallback(
    async (path: string, saved = false) => {
      const current = ++revision.current;
      setPreview({ path, loading: true });
      const saving = drafts.files.get(path)?.saving;
      if (saving) await saving;
      if (current !== revision.current) return;
      const res = await window.kaelvik
        .previewFile(path, sessionId)
        .catch(() => ({ ok: false as const, error: tNow("panel.file.readFail") }));
      if (current !== revision.current) return;
      const held = drafts.files.get(path);
      if (held) drafts.editing = path;
      if (held && (!res.ok || !res.ticket || res.revision !== held.revision)) {
        setPreview({
          path,
          base: held.revision,
          editing: true,
          draft: held.text,
          notice: { ok: false, text: res.ok ? tNow("panel.file.draftConflict") : res.error },
        });
      } else if (res.ok) {
        setPreview({
          path,
          text: res.text,
          truncated: res.truncated,
          ...(res.ticket && res.revision ? { ticket: res.ticket, base: res.revision } : {}),
          ...(held ? { editing: true, draft: held.text } : {}),
          ...(saved ? { notice: { ok: true, text: tNow("panel.file.saved") } } : {}),
        });
      } else setPreview({ path, error: res.error });
    },
    [drafts, sessionId],
  );
  useEffect(() => {
    if (drafts.editing) void openPreview(drafts.editing);
    return () => {
      revision.current += 1;
    };
  }, [drafts, openPreview]);
  const saveEdit = async () => {
    if (preview?.ticket === undefined || preview.draft === undefined || preview.saving) return;
    const current = ++revision.current;
    const { ticket, ...pending } = preview;
    setPreview({ ...pending, saving: true });
    const held = drafts.files.get(preview.path);
    const saving = window.kaelvik.writeFile(preview.path, preview.draft, ticket).catch(() => ({
      ok: false as const,
      error: t("panel.file.writeFail"),
      retryTicket: undefined,
    }));
    if (held) held.saving = saving;
    const res = await saving;
    if (held && held === drafts.files.get(preview.path)) {
      delete held.saving;
      if (res.ok) {
        drafts.files.delete(preview.path);
        if (drafts.editing === preview.path) drafts.editing = undefined;
      }
    }
    if (current !== revision.current) return;
    if (res.ok) {
      void openPreview(preview.path, true);
    } else {
      setPreview({
        ...pending,
        ...(res.retryTicket === undefined ? {} : { ticket: res.retryTicket }),
        saving: false,
        notice: { ok: false, text: res.error || t("panel.file.stale") },
      });
    }
  };
  const tree = useMemo(() => treeOf(files), [files]);
  const wanted = filter.trim().toLowerCase();
  const matches = useMemo(
    () => (wanted === "" ? [] : files.filter((path) => path.toLowerCase().includes(wanted))),
    [files, wanted],
  );
  if (files.length === 0) return <p className="sub">{t("panel.files.none")}</p>;
  if (preview !== undefined) {
    return (
      <div className="file-preview">
        <div className="file-preview-head">
          <button
            type="button"
            className="btn"
            disabled={preview.saving}
            onClick={() => {
              revision.current += 1;
              drafts.editing = undefined;
              setPreview(undefined);
            }}
          >
            <Icon name="left" size={12} /> {t("panel.file.back")}
          </button>
          <code className="clip" title={preview.path}>
            {preview.path}
          </code>
          <button type="button" className="link-btn" onClick={() => onMention(preview.path)}>
            {t("panel.file.mention")}
          </button>
          {preview.ticket !== undefined && preview.editing !== true && (
            <button
              type="button"
              className="link-btn"
              onClick={() =>
                setPreview({
                  ...preview,
                  editing: true,
                  draft: preview.text ?? "",
                })
              }
            >
              {t("panel.file.edit")}
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label={t("panel.reveal.of", { path: preview.path })}
            title={t("panel.reveal")}
            onClick={() => onReveal(preview.path)}
          >
            <Icon name="folder" size={13} />
          </button>
        </div>
        {preview.loading === true ? (
          <p className="sub">{t("common.loading")}</p>
        ) : preview.error !== undefined ? (
          <p className="sub warn">{preview.error || t("panel.file.binary")}</p>
        ) : preview.editing === true ? (
          <>
            <textarea
              className="file-editor"
              aria-label={preview.path}
              readOnly={preview.saving}
              value={preview.draft ?? ""}
              spellCheck={false}
              onChange={(event) => {
                const text = event.target.value;
                if (preview.base !== undefined) {
                  drafts.editing = preview.path;
                  drafts.files.set(preview.path, { revision: preview.base, text });
                }
                setPreview({ ...preview, draft: text });
              }}
            />
            <div className="actions">
              <button
                type="button"
                className="btn primary"
                disabled={preview.saving === true || preview.ticket === undefined}
                onClick={() => void saveEdit()}
              >
                {preview.saving === true ? t("panel.file.saving") : t("panel.file.save")}
              </button>
              <button
                type="button"
                className="btn"
                disabled={preview.saving === true}
                onClick={() => {
                  drafts.files.delete(preview.path);
                  drafts.editing = undefined;
                  if (preview.ticket === undefined) void openPreview(preview.path);
                  else setPreview({ ...preview, editing: false });
                }}
              >
                {t("common.cancel")}
              </button>
              {preview.notice !== undefined && (
                <span className={preview.notice.ok ? "sub" : "sub warn"}>
                  {preview.notice.text}
                </span>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="diff numbered file-preview-code">
              {preview.text
                ?.replace(/\n$/, "")
                .split("\n")
                .map((line, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: line numbers identify rows in this immutable snapshot
                  <div key={index + 1} className="ctx">
                    <span className="no">{index + 1}</span>
                    <span className="body">{line === "" ? " " : line}</span>
                  </div>
                ))}
            </div>
            {preview.truncated === true && <p className="sub">{t("panel.file.truncated")}</p>}
            {preview.notice !== undefined && (
              <p className={preview.notice.ok ? "sub" : "sub warn"}>{preview.notice.text}</p>
            )}
          </>
        )}
      </div>
    );
  }
  return (
    <>
      <input
        className="file-filter"
        type="search"
        value={filter}
        placeholder={t("panel.files.filter")}
        aria-label={t("panel.files.filter")}
        onChange={(event) => setFilter(event.target.value)}
      />
      {wanted === "" ? (
        <FolderRows
          folder={tree}
          prefix=""
          onPreview={openPreview}
          onMention={onMention}
          onReveal={onReveal}
        />
      ) : (
        <>
          {matches.slice(0, MAX_MATCHES).map((path) => (
            <FileRow
              key={path}
              path={path}
              label={path}
              onPreview={openPreview}
              onMention={onMention}
              onReveal={onReveal}
            />
          ))}
          {matches.length === 0 && <p className="sub">{t("panel.files.nomatch")}</p>}
          {matches.length > MAX_MATCHES && (
            <p className="sub">{t("panel.files.more", { count: matches.length - MAX_MATCHES })}</p>
          )}
        </>
      )}
    </>
  );
}

/** The commands left running, each with its output on request, refreshed while it shows. */
function Jobs({
  jobs,
  onStop,
  open,
}: {
  jobs: readonly PanelJob[];
  onStop: (id: number) => void;
  open: (url: string) => void;
}) {
  const t = useT();
  const [watching, setWatching] = useState<number>();
  const [output, setOutput] = useState<{ output: string; exit?: string }>();
  useEffect(() => {
    setOutput(undefined);
    if (watching === undefined) return;
    const id = watching;
    let gone = false;
    const read = () =>
      void window.kaelvik.jobOutput(id).then((shown) => {
        if (!gone) setOutput(shown ?? { output: "", exit: "" });
      });
    read();
    const timer = setInterval(read, 2000);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [watching]);
  return (
    <>
      {jobs.map((job) => (
        <div key={job.id}>
          <div className="tool job">
            <b>{job.running ? t("job.background") : t("job.ended")}</b>
            <span className="clip" title={job.command}>
              {job.command}
            </span>
            <button
              type="button"
              className="link-btn"
              aria-expanded={watching === job.id}
              onClick={() => setWatching(watching === job.id ? undefined : job.id)}
            >
              {watching === job.id ? t("job.output.hide") : t("job.output.show")}
            </button>
            {job.running && (
              <button type="button" className="btn" onClick={() => onStop(job.id)}>
                {t("job.stop")}
              </button>
            )}
          </div>
          {watching === job.id && (
            <div className="tool-out job-out">
              {output === undefined
                ? t("job.reading")
                : output.output === ""
                  ? t("job.noOutput")
                  : output.output}
              {output?.exit !== undefined &&
                `\n${t("job.exit", { exit: output.exit === "" ? t("job.gone") : output.exit })}`}
            </div>
          )}
          {job.running && watching === job.id && output && (
            <ServiceLinks output={output.output} open={open} />
          )}
        </div>
      ))}
    </>
  );
}

/**
 * The panel beside the conversation: what the agent changed, what it ran,
 * its task list, and the project's files. It only shows; every action is the
 * conversation's, handed in.
 */
export function WorkPanel({
  sessionId,
  drafts,
  open,
  maximized = false,
  onToggleMaximize,
  onResizeStart,
  onResizeReset,
  tab,
  onTab,
  changes,
  byCommand,
  commands,
  jobs,
  todos,
  files,
  busy,
  ended,
  empty,
  renderDiff,
  onRollback,
  onReveal,
  onMention,
  onStopJob,
  onReview,
  onFold,
  onUnfold,
  browserWide = false,
  browserRequest,
  onOpenBrowser,
  onToggleBrowserWide,
}: {
  sessionId: string | undefined;
  drafts: SessionDrafts;
  open: boolean;
  maximized?: boolean | undefined;
  browserWide?: boolean | undefined;
  browserRequest: BrowserRequest | undefined;
  onOpenBrowser: (url: string) => void;
  onToggleBrowserWide?: (() => void) | undefined;
  onToggleMaximize?: (() => void) | undefined;
  onResizeStart?: ((event: React.PointerEvent<HTMLElement>) => void) | undefined;
  onResizeReset?: (() => void) | undefined;
  tab: PanelTab;
  onTab: (tab: PanelTab) => void;
  changes: readonly PanelChange[];
  byCommand: readonly PanelCommandChange[];
  commands: readonly { target: string; output: string }[];
  jobs: readonly PanelJob[];
  todos: readonly PanelTodo[];
  files: readonly string[];
  busy: boolean;
  /** How the last run ended, when it has. */
  ended: string | undefined;
  /** Nothing to show in the changes or the terminal, and no tasks: the folded rail offers the files instead. */
  empty: boolean;
  renderDiff: (diff: string) => ReactNode;
  onRollback: (snapshot: string) => void;
  onReveal: (path: string) => void;
  /** Names a file in the message being written. */
  onMention: (path: string) => void;
  onStopJob: (id: number) => void;
  onReview: () => void;
  onFold: () => void;
  onUnfold: () => void;
}) {
  const t = useT();
  const changed = changes.length + byCommand.length;
  const ran = commands.length + jobs.length;
  const done = todos.filter((todo) => todo.status === "completed").length;
  // The step in hand, or the next one waiting: what the folded line names.
  const current =
    todos.find((todo) => todo.status === "in_progress") ??
    todos.find((todo) => todo.status !== "completed");
  // The steps belong beside the work they produce — the changes, the terminal,
  // the files — and fold to one line; the browser and other tabs keep their room.
  const [tasksOpen, setTasksOpen] = useState(true);
  // A dot on the preview tab while the conversation's browser is alive.
  const [browserLive, setBrowserLive] = useState(false);
  useEffect(() => {
    let current = true;
    const stop = window.kaelvik.onBrowserChanged((event) => {
      if (event.sessionId !== sessionId) return;
      current = false;
      setBrowserLive(event.running);
    });
    void window.kaelvik.browserStatus(sessionId).then((status) => {
      if (current) setBrowserLive(status.running);
    });
    return () => {
      current = false;
      stop();
    };
  }, [sessionId]);
  const closePanel = () => {
    onFold();
    if (tab === "preview")
      queueMicrotask(() =>
        document.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus(),
      );
  };
  return (
    <div className={`panel${open ? " open" : ""}`}>
      {!maximized && onResizeStart !== undefined && (
        <button
          type="button"
          className="panel-resize"
          aria-label={t("panel.resize")}
          title={t("panel.resize")}
          onPointerDown={onResizeStart}
          onDoubleClick={onResizeReset}
        />
      )}
      <button
        type="button"
        className="rail-open"
        aria-label={t("panel.open")}
        title={t("panel.open")}
        onClick={onUnfold}
      >
        <span className="vert">
          {empty ? t("panel.files") : t("panel.changes", { count: changed })}
        </span>
      </button>
      <div className="tabs">
        <button type="button" aria-pressed={tab === "changes"} onClick={() => onTab("changes")}>
          {t("panel.changes", { count: changed })}
        </button>
        <button type="button" aria-pressed={tab === "terminal"} onClick={() => onTab("terminal")}>
          {t("panel.terminal", { count: ran })}
        </button>
        <button type="button" aria-pressed={tab === "files"} onClick={() => onTab("files")}>
          {t("panel.files")}
        </button>
        <button type="button" aria-pressed={tab === "preview"} onClick={() => onTab("preview")}>
          {t("panel.preview")}
          {browserLive && <i className="live-dot" title={t("panel.preview.live")} />}
        </button>
        <button
          type="button"
          className="link-btn"
          title={t("panel.review.hint")}
          onClick={onReview}
        >
          {t("panel.review")}
        </button>
        {onToggleMaximize !== undefined && (
          <button
            type="button"
            className="icon-btn maximize"
            aria-label={t(maximized ? "panel.restore" : "panel.maximize")}
            title={t(maximized ? "panel.restore" : "panel.maximize")}
            onClick={onToggleMaximize}
          >
            <Icon name={maximized ? "collapse" : "expand"} size={13} />
          </button>
        )}
        <button
          type="button"
          className="icon-btn close"
          aria-label={t(tab === "preview" ? "panel.preview.return" : "panel.close")}
          title={t("panel.close.hint")}
          onClick={closePanel}
        >
          <Icon name="right" />
        </button>
      </div>
      {todos.length > 0 && (tab === "changes" || tab === "terminal" || tab === "files") && (
        <details
          className="panel-tasks"
          open={tasksOpen}
          onToggle={(event) => setTasksOpen(event.currentTarget.open)}
        >
          <summary title={t("panel.tasks.hint")}>
            <Icon name={tasksOpen ? "down" : "right"} size={12} />
            <b>{t("panel.tasks", { done, total: todos.length })}</b>
            {!tasksOpen && current !== undefined && (
              <span className="clip panel-tasks-cur">{current.content}</span>
            )}
          </summary>
          {todos.map((todo, index) => {
            // Only a run that was stopped or failed stopped its step; one that
            // ended normally just left the step unticked.
            const idle = !busy && todo.status === "in_progress";
            const stopped = idle && (ended === "aborted" || ended === "error");
            return (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced whole each time
                key={index}
                className={`todo ${idle ? "stopped" : todo.status}`}
                title={idle && !stopped ? t("panel.task.unfinished.hint") : undefined}
              >
                {todo.status === "completed"
                  ? "✓"
                  : stopped
                    ? `◼ ${t("panel.task.stopped")}`
                    : idle
                      ? `◻ ${t("panel.task.unfinished")}`
                      : todo.status === "in_progress"
                        ? "▸"
                        : "·"}{" "}
                {todo.content}
              </span>
            );
          })}
        </details>
      )}
      <div className="panel-body">
        {tab === "changes" && byCommand.length > 0 && (
          <div className="by-command">
            <p className="sub">{t("panel.byCommand")}</p>
            {byCommand.map((change) => (
              <div className="tool" key={`${change.id}:${change.path}`}>
                <span className={`tag ${change.kind === "deleted" ? "deny" : "ok"}`}>
                  {t(`change.kind.${change.kind}`)}
                </span>
                <span className="clip">{change.path}</span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={t("panel.reveal.of", { path: change.path })}
                  title={t("panel.reveal")}
                  onClick={() => onReveal(change.path)}
                >
                  <Icon name="folder" size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
        {tab === "changes" &&
          (changed === 0 ? (
            <p className="sub">{t("panel.changes.none")}</p>
          ) : (
            changes.map((change) => (
              <details className="change" key={change.snapshot}>
                <summary className="tool">
                  <span
                    className={`clip${change.settled !== undefined ? " reverted" : ""}`}
                    title={change.path}
                  >
                    {change.path}
                  </span>
                  <span className={`tag ok${change.added === 0 ? " zero" : ""}`}>
                    +{change.added}
                  </span>
                  <span className={`tag deny${change.removed === 0 ? " zero" : ""}`}>
                    -{change.removed}
                  </span>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={t("panel.reveal.of", { path: change.path })}
                    title={t("panel.reveal")}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      onReveal(change.path);
                    }}
                  >
                    <Icon name="folder" size={13} />
                  </button>
                  {change.settled === undefined ? (
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={(event) => {
                        // A click inside the summary must not fold the row open.
                        event.preventDefault();
                        onRollback(change.snapshot);
                      }}
                    >
                      {t("panel.undo")}
                    </button>
                  ) : (
                    <span className="tag ask">
                      {t(`change.settled.${change.settled}` as MessageKey)}
                    </span>
                  )}
                </summary>
                {renderDiff(change.diff)}
              </details>
            ))
          ))}
        {tab === "terminal" && <TerminalBox open={onOpenBrowser} />}
        {tab === "terminal" && <Jobs jobs={jobs} onStop={onStopJob} open={onOpenBrowser} />}
        {tab === "terminal" &&
          (ran === 0 ? (
            <p className="sub">{t("panel.terminal.none")}</p>
          ) : (
            commands.map((command, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: commands are append-only
              <div key={index}>
                <div className="tool">
                  <b>$</b>
                  <span className="clip">{command.target}</span>
                </div>
                {command.output !== "" && <div className="tool-out">{command.output}</div>}
                <ServiceLinks output={command.output} open={onOpenBrowser} />
              </div>
            ))
          ))}
        {tab === "files" && (
          <Files
            sessionId={sessionId}
            drafts={drafts}
            files={files}
            onMention={onMention}
            onReveal={onReveal}
          />
        )}
        {tab === "preview" && (
          <BrowserPreview
            sessionId={sessionId}
            busy={busy}
            jobIds={jobs
              .filter((job) => job.running)
              .slice(0, 4)
              .map((job) => job.id)
              .join(",")}
            onClose={closePanel}
            request={browserRequest}
            wide={browserWide}
            onToggleWide={onToggleBrowserWide}
          />
        )}
      </div>
    </div>
  );
}
