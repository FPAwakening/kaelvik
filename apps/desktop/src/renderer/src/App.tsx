import type { Message } from "@kaelvik/engine";
import { localText } from "@kaelvik/extensions/local";
import { LOCALE_NAMES, LOCALES } from "@kaelvik/i18n";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { MAX_ATTACHMENTS } from "../../attachment-limits.js";
import type { GroupHeader } from "../../group-history.js";
import {
  type ActiveExtensions,
  type AppInfo,
  type AuthState,
  type BusyConversation,
  type CustomArt,
  type ProjectOverview,
  projectName,
  type SessionPage,
  type SessionSummary,
  type Stats,
} from "../../shared.js";
import { AccountCard, AppBar } from "./AppChrome.js";
import { ContextActions } from "./context-actions.js";
import { discardDrafts, draftsFor } from "./drafts.js";
import { GroupChat } from "./GroupChat.js";
import { Home, Options } from "./Home.js";
import { Icon } from "./Icon.js";
import { Insights } from "./Insights.js";
import { useLocale, useT } from "./i18n.js";
import { ACCENTS, MODES, useLook } from "./look.js";
import { Market } from "./Market.js";
import { Meetings } from "./Meetings.js";
import { Palette, type PaletteItem } from "./Palette.js";
import { middleClip, ProjectSwitcher } from "./ProjectSwitcher.js";
import { setPref, usePrefs } from "./prefs.js";
import { discardReview } from "./reviewComments.js";
import { Schedules } from "./Schedules.js";
import { Session } from "./Session.js";
import { SessionList } from "./SessionList.js";
import { SETTING_GROUPS, Settings } from "./Settings.js";
import { Backdrop, menuSpot, RowMenu, type Spot } from "./ui.js";

type View =
  | "home"
  | "session"
  | "settings"
  | "market"
  | "insights"
  | "schedules"
  | "meetings"
  | "groups";

const NO_STATS: Stats = {
  usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
  history: {
    today: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    month: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    year: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    all: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
  },
  decisions: { allowed: 0, asked: 0, denied: 0 },
  pending: 0,
};

/** Whether the viewport currently matches `query`, kept in sync as it resizes. */
function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      const list = matchMedia(query);
      list.addEventListener("change", listener);
      // `change` covers real window resizes; emulated viewport changes (the
      // end-to-end driver resizes that way) update `matches` without firing
      // it, so the value is also polled — getSnapshot stays a cheap boolean.
      const tick = setInterval(listener, 400);
      return () => {
        list.removeEventListener("change", listener);
        clearInterval(tick);
      };
    },
    () => matchMedia(query).matches,
  );
}

export function App() {
  /** What the installed extensions contribute; nothing until the main process says. */
  const [extensions, setExtensions] = useState<ActiveExtensions>({ themes: [] });
  const [look, setLook] = useLook(extensions.themes);
  const prefs = usePrefs();
  const t = useT();
  const locale = useLocale();
  // The sidebar folds into an icon rail when the window is narrow, or on demand.
  const narrow = useMedia("(max-width: 1024px)");
  const folded = narrow || prefs.sideFold;
  const [view, setView] = useState<View>("home");
  const [info, setInfo] = useState<AppInfo>({
    version: "",
    workspace: null,
    model: null,
    contextTokens: 0,
    models: [],
    modelId: "",
    canAuto: false,
    viaGateway: false,
  });
  const [stats, setStats] = useState(NO_STATS);
  const [appearance, setAppearance] = useState(false);
  const [palette, setPalette] = useState(false);
  /** A settings group to bring into view; a new object each time. */
  const [settingsFocus, setSettingsFocus] = useState<{ key: string }>();
  /** Bumped to start a fresh conversation; the session view remounts on it. */
  const [epoch, setEpoch] = useState(0);
  /** A task typed into the title bar, handed to the session view to send. */
  const [customArt, setCustomArt] = useState<CustomArt[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  /** Until the first list of this workspace arrives, the tree says so instead of looking empty. */
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [overviewLoading, setOverviewLoading] = useState(true);
  /** What the session list is filtered by; "" shows it all. */
  const [sessionQuery, setSessionQuery] = useState("");
  /** Sessions matching `sessionQuery`, with the matched text. */
  const [hits, setHits] = useState<(SessionSummary & { snippet: string })[]>([]);
  /** For a conversation that was at work when it was opened: what to catch up on. */
  const [resume, setResume] = useState<SessionPage["resume"]>();
  /** Messages the session view starts from; empty for a new conversation. */
  const [initial, setInitial] = useState<readonly Message[]>([]);
  /** How many messages of the opened conversation come before `initial` and have not been fetched. */
  const [earlier, setEarlier] = useState(0);
  const [activeSessionId, setActiveSessionId] = useState<string>();
  const [meetingSource, setMeetingSource] = useState<string>();
  const [meetingId, setMeetingId] = useState<string>();
  const [groupSelected, setGroupSelected] = useState<string>();
  const [groupAnchor, setGroupAnchor] = useState<string>();
  const [groupRows, setGroupRows] = useState<{ scope: string; groups: GroupHeader[] }>({
    scope: "",
    groups: [],
  });
  const [groupIncoming, setGroupIncoming] = useState<string>();
  const [groupMeeting, setGroupMeeting] = useState<{
    group: string;
    topic: string;
    text: string;
    project: string;
  }>();
  /** The meetings page was opened to discuss that conversation, not to go back to its meeting. */
  const [discuss, setDiscuss] = useState(false);
  const [linkedSession, setLinkedSession] = useState<string>();
  const [windowBlurred, setWindowBlurred] = useState(false);
  const [handoff, setHandoff] = useState<{ id: number; text: string }>();

  const [auth, setAuth] = useState<AuthState>({ available: false });
  const [authRevision, setAuthRevision] = useState(0);
  const groupScope = JSON.stringify([
    info.workspace,
    auth.user?.login,
    auth.available,
    authRevision,
  ]);
  const currentGroupScope = useRef(groupScope);
  currentGroupScope.current = groupScope;
  useEffect(() => {
    const project = info.workspace;
    const scope = groupScope;
    let active = true;
    setGroupRows({ scope, groups: [] });
    setGroupSelected(undefined);
    setGroupAnchor(undefined);
    setGroupIncoming(undefined);
    setGroupMeeting(undefined);
    setMeetingId(undefined);
    if (!project) return;
    const load = () =>
      void window.kaelvik.groupHeaders(project).then(
        (value) => {
          if (active) setGroupRows({ scope, groups: value });
        },
        () => {
          if (active) setGroupRows({ scope, groups: [] });
        },
      );
    load();
    const timer = setInterval(load, 1500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [info.workspace, groupScope]);
  /** Every remembered project with its latest conversations: the sidebar tree and the switcher. */
  const [overview, setOverview] = useState<ProjectOverview[]>([]);
  /** The project switcher, either picking a project to open or one to start a fresh conversation in. */
  const [switcher, setSwitcher] = useState<"open" | "fresh">();
  /** A switch waiting on the person: conversations in this window are still at work. */
  const [confirmSwitch, setConfirmSwitch] = useState<{
    path: string;
    session?: string;
    fresh?: boolean;
    busy: BusyConversation[];
  }>();
  /** Other projects whose conversations are unfolded in the sidebar. */
  const [unfolded, setUnfolded] = useState<Record<string, boolean>>({});
  /** Set by the project switch below; events reach it through this, as the listener is made once. */
  const reveal = useRef<(project: string, session?: string, fresh?: boolean) => void>(
    () => undefined,
  );

  const refreshStats = useCallback(() => {
    void window.kaelvik.stats().then(setStats);
    void window.kaelvik.listSessions().then((list) => {
      setSessions(list);
      setSessionsLoading(false);
    });
    void window.kaelvik.projectsOverview().then((list) => {
      setOverview(list);
      setOverviewLoading(false);
    });
  }, []);

  // Switching projects makes the old list stale: the tree shows loading until the new one lands.
  const workspace = info.workspace;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the effect is exactly the change of workspace
  useEffect(() => {
    setSessionsLoading(true);
    setOverviewLoading(true);
  }, [workspace]);

  useEffect(() => {
    void window.kaelvik.info().then(setInfo);
    void window.kaelvik.listArt().then(setCustomArt);
    void window.kaelvik.activeExtensions().then(setExtensions);
    void window.kaelvik.auth().then(setAuth);
    // A restart that brought back the conversation on screen goes straight to it.
    void window.kaelvik.currentSession().then((page) => {
      if (page?.id !== undefined) setActiveSessionId(page.id);
      if (page === null || page.messages.length === 0) return;
      setInitial(page.messages);
      setEarlier(page.start);
      setResume(page.resume);
      setEpoch((value) => value + 1);
      setView("session");
    });
    refreshStats();
    const unsubscribe = window.kaelvik.onEvent((event) => {
      if (
        event.type === "run_end" ||
        event.type === "approval" ||
        event.type === "tool_end" ||
        event.type === "sessions"
      )
        refreshStats();
      if (event.type === "reveal")
        reveal.current(event.project, event.session, event.fresh === true);
      if (event.type === "info") setInfo(event.info);
      if (event.type === "auth" || event.type === "update") {
        if (event.type === "auth") {
          setAuth(event.state);
          setAuthRevision((v) => v + 1);
        }
        // Signing in or out can change which model is used and how it is reached.
        void window.kaelvik.info().then(setInfo);
      }
    });
    return () => unsubscribe();
  }, [refreshStats]);

  const open = (next: View, fromSession?: string, discuss = false) => {
    if (next !== "groups") setGroupIncoming(undefined);
    setGroupAnchor(undefined);
    if (next === "meetings") setGroupMeeting(undefined);
    setMeetingId(undefined);
    setMeetingSource(fromSession);
    setDiscuss(discuss);
    setView(next);
    refreshStats();
  };
  // The tree follows whichever project is open.
  useEffect(() => {
    void info.workspace;
    void window.kaelvik.projectsOverview().then(setOverview);
  }, [info.workspace]);
  const refreshOverview = () => void window.kaelvik.projectsOverview().then(setOverview);
  /** Puts the window on the project it has just opened, with the conversation it opened there. */
  const switchTo = async (next: AppInfo) => {
    if (next.workspace !== info.workspace) {
      const page = await window.kaelvik.currentSession();
      setOpening(undefined);
      setActiveSessionId(page?.id);
      setInitial(page?.messages ?? []);
      setEarlier(page?.start ?? 0);
      setResume(page?.resume);
      setEpoch((value) => value + 1);
    }
    setInfo(next);
    if (next.workspace !== null) open("session");
  };
  const [projectMenu, setProjectMenu] = useState<{ path: string; at?: Spot | undefined }>();
  const [renamingProject, setRenamingProject] = useState<{ path: string; name: string }>();
  /** Keeps the typed project name: it becomes the display name everywhere, the path stays the identity. */
  const commitProjectName = async () => {
    if (renamingProject === undefined) return;
    await window.kaelvik.renameProject(renamingProject.path, renamingProject.name);
    setRenamingProject(undefined);
    refreshOverview();
  };
  /** The project being opened: its row is lit and the main area waits, and no second switch starts. */
  const [switching, setSwitching] = useState<string>();
  const switchingRef = useRef<string | undefined>(undefined);
  const switchNow = async (
    path: string,
    options: { stop?: boolean; session?: string; fresh?: boolean } = {},
  ) => {
    if (switchingRef.current !== undefined) return;
    switchingRef.current = path;
    setSwitching(path);
    try {
      await switchTo(await window.kaelvik.openProject(path, options));
      if (options.fresh === true) focusComposer();
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).replace(
        /^Error invoking remote method '[^']+': (Error: )?/,
        "",
      );
      setAppNote(t("app.switchFailed", { name: projectName(path), reason }));
    } finally {
      switchingRef.current = undefined;
      setSwitching(undefined);
      refreshOverview();
    }
  };
  /** Opens a project here (and a conversation in it); asks first if conversations here are still at work. */
  const openProject = async (path: string, options: { session?: string; fresh?: boolean } = {}) => {
    if (switchingRef.current !== undefined) return;
    if (path === info.workspace) {
      if (options.session !== undefined) await openSession(options.session);
      else if (options.fresh === true) await newSession().then(focusComposer);
      else open("session");
      return;
    }
    const busy = await window.kaelvik.workspaceBusy();
    if (busy.length > 0) {
      setConfirmSwitch({ path, ...options, busy });
      return;
    }
    await switchNow(path, options);
  };
  reveal.current = (project, session, fresh) =>
    void openProject(project, {
      ...(session === undefined ? {} : { session }),
      ...(fresh === true ? { fresh: true } : {}),
    });
  const spawnProject = (path: string, fresh = false) =>
    void window.kaelvik.spawnProject(path, { fresh }).then(() => refreshOverview());
  const shown: ProjectOverview[] =
    info.workspace !== null && !overview.some((entry) => entry.path === info.workspace)
      ? [
          { path: info.workspace, name: projectName(info.workspace), exists: true, sessions: [] },
          ...overview,
        ]
      : overview;
  const forgetProject = async (path: string) => {
    await window.kaelvik.forgetProject(path);
    discardDrafts(path);
    refreshOverview();
  };
  /** Where "choose a project" leads: the switcher, or straight to the folder picker while there is nothing to switch to. */
  const chooseProject = () => {
    if (overview.length === 0) void addProject();
    else setSwitcher("open");
  };
  /** Adds a directory through the folder picker and opens it; `fresh` starts a new conversation in it. */
  const addProject = async (fresh = false) => {
    const before = new Set(overview.map((project) => project.path));
    const list = await window.kaelvik.addProject();
    refreshOverview();
    const added = list.find((project) => !before.has(project.path));
    if (added !== undefined) await openProject(added.path, { fresh });
  };
  const [appNote, setAppNote] = useState<string>();
  const newSession = async (worktree = false) => {
    const result = await window.kaelvik.newSession(worktree ? { worktree: true } : undefined);
    if (result?.ok === false) {
      setAppNote(result.message ?? t("app.newSessionFailed"));
      return;
    }
    setActiveSessionId(result?.id);
    setInitial([]);
    setEarlier(0);
    setResume(undefined);
    setEpoch((value) => value + 1);
    open("session");
  };
  /** Takes over a colleague's handoff file and opens the conversation it becomes (ADR 0062). */
  const importHandoff = async () => {
    const result = await window.kaelvik.importHandoff();
    if (result === null) return;
    setAppNote(result.message);
    if (result.ok && result.id !== undefined) await openSession(result.id);
  };
  /** The conversation being fetched; the session view shows a loading hint for it. */
  const [opening, setOpening] = useState<string>();
  const openEpoch = useRef(0);
  const openSession = async (id: string) => {
    // Jump first, fill in second: the click answers at once, history follows.
    const ticket = ++openEpoch.current;
    setOpening(id);
    setActiveSessionId(id);
    setInitial([]);
    setEarlier(0);
    setResume(undefined);
    setEpoch((value) => value + 1);
    open("session");
    const page = await window.kaelvik.openSession(id);
    if (ticket !== openEpoch.current) return;
    setOpening(undefined);
    if (page === null) return;
    if (page.id !== undefined) setActiveSessionId(page.id);
    // No remount here: the already-mounted view hydrates from these.
    setInitial(page.messages);
    setEarlier(page.start);
    setResume(page.resume);
  };
  // A deleted conversation leaves the list at once and is only removed for
  // good a few seconds later, so the toast's 撤销 can bring it back.
  const [deleting, setDeleting] = useState<{ id: string; title: string }>();
  const deleteTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const commitDelete = useCallback(
    (id: string) => {
      clearTimeout(deleteTimer.current);
      deleteTimer.current = undefined;
      setDeleting(undefined);
      discardReview(id);
      if (workspace) discardDrafts(workspace, id);
      void window.kaelvik.deleteSession(id).then(refreshStats);
    },
    [refreshStats, workspace],
  );
  const deleteSession = (id: string, title: string) => {
    if (deleting !== undefined) commitDelete(deleting.id);
    setDeleting({ id, title });
    deleteTimer.current = setTimeout(() => commitDelete(id), 6000);
  };
  const undoDelete = () => {
    clearTimeout(deleteTimer.current);
    deleteTimer.current = undefined;
    setDeleting(undefined);
  };
  useEffect(() => {
    if (deleting === undefined) return;
    const flush = () => {
      void window.kaelvik.deleteSession(deleting.id);
    };
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("beforeunload", flush);
    };
  }, [deleting]);
  const focusComposer = () => {
    requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus();
    });
  };
  // Window-wide shortcuts; the list is shown in 设置 › 快捷键.
  const shortcuts = useRef<(event: globalThis.KeyboardEvent) => void>(() => undefined);
  const focusBrowser = useRef<() => void>(null);
  shortcuts.current = (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing) return;
    const key = event.key.toLowerCase();
    if (event.shiftKey && key !== "l") return;
    if (key === "k") {
      event.preventDefault();
      setPalette((shown) => !shown);
    } else if (key === "n") {
      event.preventDefault();
      void newSession().then(focusComposer);
    } else if (key === ",") {
      event.preventDefault();
      open("settings");
    } else if (key === "o") {
      event.preventDefault();
      setPalette(false);
      setSwitcher((shown) => (shown === undefined ? "open" : undefined));
    } else if (key === "l") {
      event.preventDefault();
      open("session");
      if (event.shiftKey) focusComposer();
      else focusBrowser.current?.();
    } else if (key === "b" && !narrow) {
      event.preventDefault();
      setPref("sideFold", !prefs.sideFold);
    }
  };
  useEffect(() => {
    const listener = (event: globalThis.KeyboardEvent) => shortcuts.current(event);
    const onBlur = () => setWindowBlurred(true);
    const onFocus = () => setWindowBlurred(false);
    window.addEventListener("keydown", listener);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("keydown", listener);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, []);
  const paletteItems: PaletteItem[] = [
    {
      id: "new",
      group: t("app.pal.ops"),
      label: t("home.quick.new"),
      hint: "Ctrl+N",
      run: () => void newSession(),
    },
    {
      id: "new-worktree",
      group: t("app.pal.ops"),
      label: t("app.pal.worktree"),
      words: t("app.pal.worktree.words"),
      run: () => void newSession(true),
    },
    {
      id: "import-handoff",
      group: t("app.pal.ops"),
      label: t("app.pal.handoff"),
      words: t("app.pal.handoff.words"),
      run: () => void importHandoff(),
    },
    {
      id: "projects",
      group: t("app.pal.ops"),
      label: t("app.pal.projects"),
      hint: "Ctrl+O",
      words: t("app.pal.projects.words"),
      run: () => setSwitcher("open"),
    },
    {
      id: "home",
      group: t("app.pal.ops"),
      label: t("app.pal.home"),
      words: t("app.pal.home.words"),
      run: () => open("home"),
    },
    {
      id: "meetings",
      group: t("app.pal.ops"),
      label: t("nav.meetings"),
      words: t("nav.meetings"),
      run: () => open("meetings"),
    },
    {
      id: "groups",
      group: t("app.pal.ops"),
      label: t("group.ui.create"),
      words: t("group.ui.search"),
      run: () => {
        setGroupSelected(undefined);
        open("groups");
      },
    },
    {
      id: "group-history",
      group: t("group.ui.groups"),
      label: t("group.history.search"),
      words: t("group.history.projectScope"),
      run: () => {
        open("groups");
        setGroupAnchor(`history:${Date.now()}`);
      },
    },
    ...(groupRows.scope === groupScope ? groupRows.groups.slice(0, 100) : []).map((group) => ({
      id: `group:${group.id}`,
      group: t("group.ui.groups"),
      label: group.title,
      run: () => {
        setGroupSelected(group.id);
        open("groups");
      },
    })),
    {
      id: "schedules",
      group: t("app.pal.ops"),
      label: t("nav.schedules"),
      words: t("app.pal.schedules.words"),
      run: () => open("schedules"),
    },
    {
      id: "market",
      group: t("app.pal.ops"),
      label: t("nav.market"),
      words: t("app.pal.market.words"),
      run: () => open("market"),
    },
    {
      id: "appearance",
      group: t("app.pal.ops"),
      label: t("appearance.title"),
      words: t("app.pal.appearance.words"),
      run: () => setAppearance(true),
    },
    {
      id: "settings",
      group: t("app.pal.settings"),
      label: t("app.pal.openSettings"),
      hint: "Ctrl+,",
      run: () => open("settings"),
    },
    ...SETTING_GROUPS.map((group) => ({
      id: `settings:${group.key}`,
      group: t("app.pal.settings"),
      label: t(group.label),
      words: t(group.words),
      run: () => {
        open("settings");
        setSettingsFocus({ key: group.key });
      },
    })),
    ...(info.viaGateway && info.models.length <= 1
      ? []
      : info.models.map((model) => ({
          id: `model:${model.id}`,
          group: t("app.pal.model"),
          label: t("app.pal.model.switch", { name: model.name }),
          ...(model.id === info.modelId ? { hint: t("app.pal.model.current") } : {}),
          run: () => void window.kaelvik.pickModel(model.id).then(setInfo),
        }))),
    ...sessions.map((session) => ({
      id: `session:${session.id}`,
      group: t("app.pal.session"),
      label: session.title || t("app.pal.session.untitled"),
      hint: new Date(session.updatedAt).toLocaleDateString(locale),
      run: () => void openSession(session.id),
    })),
  ];
  const [sidePreviewWidth, setSidePreviewWidth] = useState<number>();
  const startSideResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = prefs.sideWidth;
    let latest = startWidth;
    let collapsed = false;
    document.documentElement.dataset.resizing = "col";
    const onMove = (move: PointerEvent) => {
      const raw = startWidth + (move.clientX - startX);
      if (raw < 148) {
        collapsed = true;
        setSidePreviewWidth(undefined);
        setPref("sideFold", true);
        cleanup();
        return;
      }
      const max = Math.max(220, Math.min(460, window.innerWidth - 450));
      latest = Math.round(Math.max(200, Math.min(max, raw)));
      setSidePreviewWidth(latest);
    };
    const cleanup = () => {
      delete document.documentElement.dataset.resizing;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
    const onUp = () => {
      cleanup();
      setSidePreviewWidth(undefined);
      if (!collapsed) setPref("sideWidth", latest);
    };
    const onCancel = () => {
      cleanup();
      setSidePreviewWidth(undefined);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };
  const sidePx = folded ? 52 : (sidePreviewWidth ?? prefs.sideWidth);
  return (
    <div
      className={folded ? "app thin" : "app"}
      style={{ "--side": `${sidePx}px` } as React.CSSProperties}
    >
      <AppBar
        info={info}
        onPalette={() => setPalette(true)}
        onAppearance={() => setAppearance(!appearance)}
      />

      <aside className="side" data-window-blur={windowBlurred ? "true" : undefined}>
        <div className="side-top">
          <span className="side-brand" aria-hidden="true">
            <Icon name="spark" size={16} />
            <b>Kaelvik</b>
          </span>
          {!narrow && (
            <button
              type="button"
              className="icon-btn side-fold no-drag"
              aria-label={prefs.sideFold ? t("side.unfold") : t("side.fold")}
              title={`${prefs.sideFold ? t("side.unfold") : t("side.fold")} (Ctrl+B)`}
              onClick={() => setPref("sideFold", !prefs.sideFold)}
            >
              <Icon name="sidebar" size={15} />
            </button>
          )}
        </div>
        <div className="side-actions">
          <button
            type="button"
            className="new-task-btn"
            aria-label={t("home.quick.new")}
            title={t("side.newTask.hint")}
            onClick={() => {
              if (shown.length === 0) void addProject(true);
              else setSwitcher("fresh");
            }}
          >
            <Icon name="plus" size={14} />
            <span>{t("home.quick.new")}</span>
          </button>
        </div>
        <nav className="nav">
          <button
            type="button"
            data-nav="home"
            aria-current={view === "home"}
            onClick={() => open("home")}
          >
            <Icon name="home" />
            <span>{t("nav.home")}</span>
          </button>
          <button
            type="button"
            data-nav="session"
            aria-current={view === "session"}
            title={t("nav.session")}
            onClick={() => open("session")}
          >
            <Icon name="chat" />
            <span>{t("nav.session")}</span>
            {stats.pending > 0 && <span className="count">{stats.pending}</span>}
          </button>
          <button
            type="button"
            data-nav="meetings"
            title={t("nav.meetings")}
            aria-current={view === "meetings"}
            onClick={() => open("meetings")}
          >
            <Icon name="meetings" />
            <span>{t("nav.meetings")}</span>
          </button>
          <button
            type="button"
            data-nav="groups"
            data-group="new"
            aria-current={view === "groups"}
            title={t("group.ui.groups")}
            onClick={() => {
              setGroupSelected(undefined);
              open("groups");
            }}
          >
            <Icon name="meetings" />
            <span>{t("group.ui.groups")}</span>
          </button>
          <button
            type="button"
            data-nav="market"
            aria-current={view === "market"}
            onClick={() => open("market")}
          >
            <Icon name="grid" />
            <span>{t("nav.market")}</span>
          </button>
          <button
            type="button"
            data-nav="schedules"
            aria-current={view === "schedules"}
            onClick={() => open("schedules")}
          >
            <Icon name="clock" />
            <span>{t("nav.schedules")}</span>
          </button>
          <button
            type="button"
            data-nav="insights"
            aria-current={view === "insights"}
            onClick={() => open("insights")}
          >
            <Icon name="chart" />
            <span>{t("nav.insights")}</span>
          </button>
          <button
            type="button"
            data-nav="settings"
            aria-current={view === "settings"}
            onClick={() => open("settings")}
          >
            <Icon name="sliders" />
            <span>{t("nav.settings")}</span>
          </button>
        </nav>
        <div className="side-scroll">
          <h6 className="with-action">
            {t("app.side.projects")}
            <button
              type="button"
              className="icon-btn"
              aria-label={t("app.side.switchProject")}
              title={t("app.side.switchProject.title")}
              onClick={() => setSwitcher("open")}
            >
              <Icon name="plus" size={12} />
            </button>
          </h6>
          {shown.length === 0 ? (
            <button type="button" className="item" onClick={() => void addProject()}>
              <span className="clip">{t("app.side.addProject")}</span>
            </button>
          ) : (
            shown.map((project) => {
              const current = project.path === info.workspace;
              const pending = switching === project.path;
              const unfold = current ? prefs.projectOpen : unfolded[project.path] === true;
              const running = current
                ? 0
                : project.sessions.filter((item) => item.state === "running").length;
              const waiting = current
                ? 0
                : project.sessions.filter((item) => item.state === "waiting").length;
              const menuItems: { label: string; run: () => void; off?: boolean }[] = [
                {
                  label: t("app.menu.rename"),
                  run: () => setRenamingProject({ path: project.path, name: project.name }),
                },
                ...(current
                  ? []
                  : [
                      {
                        label: t("app.menu.openHere"),
                        run: () => void openProject(project.path),
                        off: !project.exists,
                      },
                      {
                        label: t("app.menu.openNew"),
                        run: () => spawnProject(project.path),
                        off: !project.exists,
                      },
                    ]),
                {
                  label: t("app.menu.remove"),
                  run: () => void forgetProject(project.path),
                },
              ];
              return (
                <div className="project" key={project.path}>
                  {/* biome-ignore lint/a11y/noStaticElementInteractions: a right-click anywhere on the row opens the menu its three dots open */}
                  <div
                    className={`item project${current ? " current" : ""}${pending ? " pending" : ""}`}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      setProjectMenu({ path: project.path, at: menuSpot(event) });
                    }}
                  >
                    <button
                      type="button"
                      className="icon-btn fold"
                      aria-label={t(unfold ? "app.side.collapse" : "app.side.expand", {
                        name: project.name,
                      })}
                      aria-expanded={unfold}
                      onClick={() => {
                        if (current) setPref("projectOpen", !prefs.projectOpen);
                        else setUnfolded((was) => ({ ...was, [project.path]: !unfold }));
                      }}
                    >
                      <Icon name={unfold ? "down" : "right"} size={10} />
                    </button>
                    {renamingProject?.path === project.path ? (
                      <input
                        className="rename"
                        aria-label={t("app.side.projectName")}
                        // biome-ignore lint/a11y/noAutofocus: the person just chose to rename it
                        autoFocus
                        value={renamingProject.name}
                        onChange={(event) =>
                          setRenamingProject({ path: project.path, name: event.target.value })
                        }
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && !event.nativeEvent.isComposing)
                            void commitProjectName();
                          else if (event.key === "Escape") setRenamingProject(undefined);
                        }}
                        onBlur={() => void commitProjectName()}
                      />
                    ) : (
                      <button
                        type="button"
                        className="clip"
                        title={
                          !project.exists && !current
                            ? t("app.proj.missing", { path: project.path })
                            : current
                              ? project.path
                              : project.elsewhere === true
                                ? t("app.proj.elsewhere", { path: project.path })
                                : t("app.proj.open", { path: project.path })
                        }
                        disabled={
                          (!project.exists && !current) || (switching !== undefined && !pending)
                        }
                        aria-busy={pending}
                        onClick={() => {
                          if (current) open("session");
                          else void openProject(project.path);
                        }}
                        data-initial={(project.name.trim()[0] ?? "?").toUpperCase()}
                      >
                        {middleClip(project.name)}
                        {pending && <small className="sub"> {t("app.proj.opening")}</small>}
                      </button>
                    )}
                    {running > 0 && (
                      <span
                        className="state-dot running"
                        role="img"
                        aria-label={t("app.proj.running", { n: running })}
                        title={t("app.proj.running", { n: running })}
                      />
                    )}
                    {waiting > 0 && (
                      <span
                        className="state-dot waiting"
                        role="img"
                        aria-label={t("app.proj.waiting", { n: waiting })}
                        title={t("app.proj.waiting", { n: waiting })}
                      />
                    )}
                    {project.branch !== undefined && (
                      <span
                        className="lvl"
                        title={t("app.proj.branch", { branch: project.branch })}
                      >
                        {project.branch}
                      </span>
                    )}
                    {project.elsewhere === true && (
                      <span className="lvl">{t("app.proj.otherWindow")}</span>
                    )}
                    {current && (
                      <span className="lvl" title={info.policy?.error ?? undefined}>
                        {info.policy?.signed !== true
                          ? t("home.policy.builtin")
                          : info.policy.degraded === true
                            ? t("home.policy.degraded", { v: info.policy.version })
                            : t("home.policy.org", { v: info.policy.version })}
                      </span>
                    )}
                    <button
                      type="button"
                      className="icon-btn more"
                      aria-label={t("app.proj.actions", { name: project.name })}
                      aria-expanded={projectMenu?.path === project.path}
                      onClick={(event) =>
                        setProjectMenu(
                          projectMenu?.path === project.path
                            ? undefined
                            : { path: project.path, at: menuSpot(event) },
                        )
                      }
                    >
                      ⋯
                    </button>
                    {projectMenu?.path === project.path && (
                      <RowMenu
                        items={menuItems}
                        at={projectMenu.at}
                        onClose={() => setProjectMenu(undefined)}
                      />
                    )}
                  </div>
                  {!current && (unfold || folded) && (
                    <div className="project-sessions other">
                      {project.sessions.length === 0 ? (
                        <span className="sub empty">
                          {overviewLoading
                            ? t("app.side.sessionsLoading")
                            : t("app.side.noSessions")}
                        </span>
                      ) : (
                        project.sessions.map((item) => (
                          <button
                            type="button"
                            className="item session-link"
                            key={item.id}
                            disabled={!project.exists || switching !== undefined}
                            title={t("app.side.openIn", { name: project.name })}
                            onClick={() => void openProject(project.path, { session: item.id })}
                          >
                            {item.state !== undefined && (
                              <span
                                className={`state-dot ${item.state}`}
                                role="img"
                                aria-label={
                                  item.state === "waiting"
                                    ? t("app.state.waiting")
                                    : t("app.state.running")
                                }
                              />
                            )}
                            <span className="clip">{item.title || t("home.quick.new")}</span>
                          </button>
                        ))
                      )}
                    </div>
                  )}
                  {current && (prefs.projectOpen || folded) && (
                    <div className="project-sessions">
                      <h6 className="with-action">
                        {t("group.ui.groups")}
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={t("group.ui.create")}
                          title={t("group.ui.create")}
                          onClick={() => {
                            setGroupSelected(undefined);
                            open("groups");
                          }}
                        >
                          <Icon name="plus" size={12} />
                        </button>
                      </h6>
                      {(groupRows.scope === groupScope ? groupRows.groups : [])
                        .filter((g) => !g.archived)
                        .map((group) => (
                          <button
                            type="button"
                            className={`item session-link ${view === "groups" && groupSelected === group.id ? "current" : ""}`}
                            key={group.id}
                            onClick={() => {
                              setGroupSelected(group.id);
                              open("groups");
                            }}
                          >
                            <Icon name="meetings" size={13} />
                            <span className="clip">{group.title}</span>
                          </button>
                        ))}
                      <h6 className="with-action">
                        {t("app.side.sessions")}
                        <span className="h6-acts">
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={t("home.quick.new")}
                            title={t("app.side.newSession")}
                            onClick={() => void newSession()}
                          >
                            <Icon name="plus" size={12} />
                            <span>{t("side.act.new")}</span>
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={t("app.pal.worktree")}
                            title={t("app.side.worktree.title")}
                            onClick={() => void newSession(true)}
                          >
                            <Icon name="branch" size={12} />
                            <span>{t("side.act.worktree")}</span>
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={t("app.side.import")}
                            title={t("app.side.import.title")}
                            onClick={() => void importHandoff()}
                          >
                            <Icon name="open" size={12} />
                            <span>{t("side.act.import")}</span>
                          </button>
                        </span>
                      </h6>
                      {sessions.length > 0 && (
                        <input
                          className="session-search"
                          placeholder={t("app.side.searchSessions")}
                          value={sessionQuery}
                          onChange={(event) => {
                            setSessionQuery(event.target.value);
                            const term = event.target.value.trim();
                            if (term === "") setHits([]);
                            else void window.kaelvik.searchSessions(term).then(setHits);
                          }}
                        />
                      )}
                      {sessionsLoading && sessions.length === 0 && sessionQuery.trim() === "" && (
                        <span className="sub" style={{ padding: "4px 12px" }}>
                          {t("app.side.sessionsLoading")}
                        </span>
                      )}
                      <SessionList
                        sessions={(
                          (sessionQuery.trim() === "" ? sessions : hits) as (SessionSummary & {
                            snippet?: string;
                          })[]
                        ).filter((session) => session.id !== deleting?.id)}
                        activeId={activeSessionId}
                        searching={sessionQuery.trim() !== ""}
                        onOpen={(id) => void openSession(id)}
                        onDelete={deleteSession}
                      />
                      {sessionQuery.trim() !== "" && hits.length === 0 && (
                        <span className="sub" style={{ padding: "4px 12px" }}>
                          {t("app.side.noHits", { q: sessionQuery.trim() })}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
        <AccountCard auth={auth} />
        {!folded && (
          <button
            type="button"
            className="side-resize"
            aria-label={t("side.resize")}
            title={t("side.resize")}
            onPointerDown={(event) =>
              startSideResize(event as unknown as React.PointerEvent<HTMLDivElement>)
            }
            onDoubleClick={() => setPref("sideWidth", 256)}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft") {
                event.preventDefault();
                setPref("sideWidth", Math.max(200, prefs.sideWidth - 16));
              } else if (event.key === "ArrowRight") {
                event.preventDefault();
                const max = Math.max(220, Math.min(460, window.innerWidth - 450));
                setPref("sideWidth", Math.min(max, prefs.sideWidth + 16));
              }
            }}
          />
        )}
      </aside>

      <main aria-busy={switching !== undefined}>
        {switching !== undefined && (
          <div className="switch-skeleton" role="status">
            <p>{t("app.opening", { name: projectName(switching) })}</p>
            <span className="bone wide" />
            <span className="bone" />
            <span className="bone short" />
          </div>
        )}
        {view === "settings" && (
          <Settings
            focus={settingsFocus}
            viaGateway={info.viaGateway}
            onSaved={() => void window.kaelvik.info().then(setInfo)}
          />
        )}
        {view === "insights" && <Insights />}
        {view === "schedules" && <Schedules />}
        {view === "groups" &&
          (info.workspace ? (
            <GroupChat
              key={groupScope}
              project={info.workspace}
              selected={groupSelected}
              anchor={groupAnchor}
              incoming={groupIncoming}
              onIncomingTaken={() => setGroupIncoming(undefined)}
              onSelected={(id) => {
                setGroupSelected(id);
              }}
              onSession={(id) => void openSession(id)}
              onMeeting={(text, group, topic) => {
                if (!info.workspace) return;
                setGroupMeeting({ group, topic, text, project: info.workspace });
                setMeetingId(undefined);
                setMeetingSource(undefined);
                setDiscuss(false);
                setView("meetings");
              }}
              onOpenMeeting={(id) => {
                setGroupMeeting(undefined);
                setMeetingId(id);
                setMeetingSource(undefined);
                setDiscuss(false);
                setView("meetings");
              }}
            />
          ) : (
            <section className="view on">
              <button type="button" className="btn" onClick={chooseProject}>
                {t("home.quick.open")}
              </button>
            </section>
          ))}
        {view === "meetings" && (
          <Meetings
            key={groupScope}
            info={info}
            fromSession={meetingSource}
            groupSource={groupMeeting?.project === info.workspace ? groupMeeting : undefined}
            meetingId={meetingId}
            onGroupReturn={(result) => {
              if (currentGroupScope.current !== groupScope) return;
              setGroupIncoming(undefined);
              setGroupSelected(result.group);
              setGroupAnchor(result.message);
              setView("groups");
              setGroupMeeting(undefined);
              setMeetingId(undefined);
            }}
            discuss={discuss}
            onSession={(id) => {
              setLinkedSession(id);
              void openSession(id);
            }}
            onProject={chooseProject}
            onSettings={() => open("settings")}
          />
        )}
        {view === "market" && (
          <Market
            sessionId={activeSessionId}
            sessionLabel={sessions.find((item) => item.id === activeSessionId)?.title}
            onOpenSession={(id) => void openSession(id)}
            onHoronReference={(id, item) => {
              if (!info.workspace || id !== activeSessionId) return false;
              const draft = draftsFor(info.workspace, id);
              const held = draft.message().attached;
              if (held.length >= MAX_ATTACHMENTS) return false;
              let name = item.name;
              let n = 2;
              while (held.some((attachment) => attachment.name === name))
                name = `${item.name} (${n++})`;
              draft.setAttached([...held, { ...item, name }]);
              open("session");
              return true;
            }}
            onChanged={() => void window.kaelvik.activeExtensions().then(setExtensions)}
          />
        )}
        {view === "home" && (
          <Home
            info={info}
            stats={stats}
            auth={auth}
            look={look}
            onLook={setLook}
            onOpenSession={() => open("session")}
            onNewSession={() => void newSession()}
            onChooseWorkspace={chooseProject}
            onAppearance={() => setAppearance(true)}
            onMarket={() => open("market")}
            onSettings={(key) => {
              open("settings");
              setSettingsFocus({ key });
            }}
            onTry={async (text) => {
              if (initial.length > 0) await newSession();
              setHandoff({ id: Date.now(), text });
              open("session");
            }}
            heroCard={extensions.heroCard}
            customArt={customArt}
            onImportArt={async () => {
              const before = new Set(customArt.map((art) => art.id));
              const next = await window.kaelvik.importArt();
              setCustomArt(next);
              // Show what was just added straight away.
              const added = next.find((art) => !before.has(art.id));
              if (added !== undefined) setLook({ art: `custom:${added.id}` });
            }}
            onRemoveArt={async (id) => {
              setCustomArt(await window.kaelvik.removeArt(id));
              setLook({ art: "none" });
            }}
            onOpenImported={(id) => void openSession(id)}
          />
        )}
        {/* Kept mounted so a running conversation survives a visit to the workbench. */}
        <div style={{ display: view === "session" ? "contents" : "none" }}>
          <Session
            key={epoch}
            focusBrowser={focusBrowser}
            project={
              info.workspace === null
                ? undefined
                : (shown.find((entry) => entry.path === info.workspace)?.name ??
                  projectName(info.workspace))
            }
            sessionId={activeSessionId}
            onMeeting={
              activeSessionId &&
              (activeSessionId === linkedSession ||
                initial.some((m) => m.role === "user" && "meetingTask" in m))
                ? () => open("meetings", activeSessionId)
                : undefined
            }
            onDiscuss={activeSessionId ? () => open("meetings", activeSessionId, true) : undefined}
            onGroupExcerpt={
              activeSessionId && info.workspace
                ? () =>
                    void (
                      info.workspace &&
                      window.kaelvik.groupExcerpt(info.workspace, activeSessionId).then(
                        (value) => {
                          if (currentGroupScope.current !== groupScope) return;
                          setGroupIncoming(value.text);
                          setGroupSelected(undefined);
                          open("groups");
                        },
                        (error) => setAppNote(String(error)),
                      )
                    )
                : undefined
            }
            sessionTitle={sessions.find((item) => item.id === activeSessionId)?.title}
            onRenamed={refreshStats}
            loading={opening !== undefined}
            initial={initial}
            earlier={earlier}
            resume={resume}
            onInfo={setInfo}
            info={info}
            handoff={handoff}
            onHandoffTaken={() => setHandoff(undefined)}
            onChooseWorkspace={chooseProject}
            onNewSession={() => void newSession()}
            onRewind={async (request) => {
              const id = await window.kaelvik.rewind(request);
              if (id !== null) await openSession(id);
            }}
          />
        </div>
      </main>

      {palette && <Palette items={paletteItems} onClose={() => setPalette(false)} />}

      {switcher !== undefined && (
        <ProjectSwitcher
          projects={shown}
          current={info.workspace}
          fresh={switcher === "fresh"}
          onOpen={(path) => void openProject(path, switcher === "fresh" ? { fresh: true } : {})}
          onSpawn={(path) =>
            // The open project cannot get a second window; a fresh conversation lands here instead.
            switcher === "fresh" && path === info.workspace
              ? void newSession().then(focusComposer)
              : void spawnProject(path, switcher === "fresh")
          }
          onAdd={() => void addProject(switcher === "fresh")}
          onClose={() => setSwitcher(undefined)}
        />
      )}
      {confirmSwitch !== undefined && (
        <Backdrop
          back="palette-back"
          className="palette confirm-switch"
          label={t("app.pal.projects")}
          alert
          onClose={() => setConfirmSwitch(undefined)}
        >
          <h3>
            {t("app.confirm.h", {
              n: confirmSwitch.busy.length,
              name: projectName(confirmSwitch.path),
            })}
          </h3>
          <ul>
            {confirmSwitch.busy.map((item) => (
              <li key={item.id}>
                <span className={`state-dot ${item.state === "waiting" ? "waiting" : "running"}`} />
                <span className="clip">{item.title}</span>
                <small className="sub">
                  {item.state === "waiting"
                    ? t("app.confirm.waiting")
                    : item.state === "jobs"
                      ? t("app.confirm.jobs")
                      : t("app.confirm.working")}
                </small>
              </li>
            ))}
          </ul>
          <p className="sub">{t("app.confirm.note")}</p>
          <div className="actions">
            <button
              type="button"
              className="btn primary"
              // biome-ignore lint/a11y/noAutofocus: the safe choice is the one Enter takes
              autoFocus
              onClick={() => {
                const { path, session, fresh } = confirmSwitch;
                setConfirmSwitch(undefined);
                void switchNow(path, {
                  ...(session === undefined ? {} : { session }),
                  ...(fresh === true ? { fresh: true } : {}),
                });
              }}
            >
              {t("app.confirm.keep")}
            </button>
            <button
              type="button"
              className="btn end"
              onClick={() => {
                const { path, session, fresh } = confirmSwitch;
                setConfirmSwitch(undefined);
                void switchNow(path, {
                  stop: true,
                  ...(session === undefined ? {} : { session }),
                  ...(fresh === true ? { fresh: true } : {}),
                });
              }}
            >
              {t("app.confirm.stop")}
            </button>
            <button type="button" className="btn" onClick={() => setConfirmSwitch(undefined)}>
              {t("common.cancel")}
            </button>
          </div>
        </Backdrop>
      )}
      {appNote !== undefined && (
        <div className="toast" role="status">
          <span>{appNote}</span>
          <button type="button" className="btn" onClick={() => setAppNote(undefined)}>
            {t("app.gotIt")}
          </button>
        </div>
      )}

      {deleting !== undefined && (
        <div className="toast" role="status">
          <span className="clip">{t("app.deleted", { title: deleting.title })}</span>
          <button type="button" className="btn" onClick={undoDelete}>
            {t("app.undo")}
          </button>
        </div>
      )}

      {appearance && (
        <div className="pop on">
          <h5>{t("appearance.title")}</h5>
          <Options
            items={MODES.map(([id, key]) => [id, t(key)] as const)}
            value={look.mode}
            onPick={(mode) => setLook({ mode })}
          />
          <h5>{t("appearance.accent")}</h5>
          <Options
            items={ACCENTS.map(([id, key, colour, ink]) => [id, t(key), colour, ink] as const)}
            value={look.accent}
            onPick={(accent) => setLook({ accent })}
          />
          <h5>
            {t("appearance.theme")}
            <small>{t("appearance.theme.source")}</small>
          </h5>
          <Options
            items={[
              ["", t("appearance.theme.default")],
              ...extensions.themes.map(
                (theme) => [theme.id, localText(theme.name, locale)] as const,
              ),
            ]}
            value={extensions.themes.some((theme) => theme.id === look.theme) ? look.theme : ""}
            onPick={(theme) => setLook({ theme })}
          />
          {extensions.themes.length === 0 && (
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setAppearance(false);
                open("market");
              }}
            >
              {t("appearance.theme.install")}
            </button>
          )}
          <h5>{t("appearance.conversation")}</h5>
          <label className="pref-check">
            <input
              type="checkbox"
              checked={prefs.showThinking}
              onChange={(event) => setPref("showThinking", event.target.checked)}
            />
            {t("appearance.showThinking")}
          </label>
          <h5>{t("appearance.language")}</h5>
          <Options
            items={[
              ["system", t("appearance.language.system")],
              ...LOCALES.map((locale) => [locale, LOCALE_NAMES[locale]] as const),
            ]}
            value={prefs.language}
            onPick={(language) => setPref("language", language as typeof prefs.language)}
          />
          {prefs.language !== "zh-CN" && (
            <small className="sub">{t("appearance.language.partial")}</small>
          )}
          <h5 style={{ marginTop: 14 }}>
            <button type="button" className="btn" onClick={() => setAppearance(false)}>
              {t("common.close")}
            </button>
          </h5>
        </div>
      )}
      <ContextActions />
    </div>
  );
}
