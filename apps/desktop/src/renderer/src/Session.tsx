/**
 * The conversation page: header, transcript, composer and the work panel
 * beside them. The transcript itself is transcript.ts; what draws it is
 * rows.tsx; the input strip is Composer.tsx.
 */
import type { Message } from "@kaelvik/engine";
import type { MessageKey } from "@kaelvik/i18n";
import {
  type Ref,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  AppInfo,
  ApprovalDetail,
  Attachment,
  FlowState,
  PolicyInfo,
  SessionEvent,
  SessionPage,
} from "../../shared.js";
import {
  BUILTIN_DESC,
  BUILTIN_PROMPT_KEYS,
  BUILTINS,
  parseBuiltin,
  pickModelByName,
} from "./builtins.js";
import { Composer } from "./Composer.js";
import { draftsFor } from "./drafts.js";
import { costOf, formatTokens, money } from "./format.js";
import { Icon } from "./Icon.js";
import { tNow, useT } from "./i18n.js";
import { settledText } from "./labels.js";
import { ReplyContext } from "./markdown.js";
import { setPref, usePrefs } from "./prefs.js";
import { ReviewView } from "./Review.js";
import { Diff, TurnView } from "./rows.js";
import { SessionHead } from "./SessionHead.js";
import { useSubagentsCtl, useWorktreeCtl, WorktreeArea } from "./SessionWorktree.js";
import { itemsFrom, PAGE, reduce, type State, turnsOf } from "./transcript.js";
import { type PanelTab, WorkPanel } from "./WorkPanel.js";

interface Props {
  focusBrowser: Ref<() => void>;
  info: AppInfo;
  /** The workspace's display name — the renamed project when there is one. */
  project?: string | undefined;
  sessionId?: string | undefined;
  onMeeting?: (() => void) | undefined;
  onDiscuss?: (() => void) | undefined;
  onGroupExcerpt?: (() => void) | undefined;
  sessionTitle?: string | undefined;
  onRenamed?: (() => void) | undefined;
  /** A saved conversation is still being fetched from the store. */
  loading?: boolean;
  /** A task entered elsewhere in the window, sent once when it arrives. */
  /** Messages of a saved conversation to show on mount. */
  initial: readonly Message[];
  /** How many earlier messages of this conversation have not been fetched. */
  earlier: number;
  /** For a conversation that was at work when it was opened: what has happened in its run, and its mode. */
  resume: SessionPage["resume"];
  /** Called when the model in use changes. */
  onInfo: (info: AppInfo) => void;
  /** A task handed over from the home page, sent once. */
  handoff: { id: number; text: string } | undefined;
  onHandoffTaken: () => void;
  onChooseWorkspace: () => void;
  onRewind?: ((request: { start: number; ord: number }) => void) | undefined;
  /** Starts a fresh conversation, for `/clear`. */
  onNewSession?: (() => void) | undefined;
}

export function Session({
  focusBrowser,
  info,
  project,
  sessionId,
  onMeeting,
  onDiscuss,
  onGroupExcerpt,
  sessionTitle,
  onRenamed,
  loading = false,
  initial,
  earlier,
  resume,
  onInfo,
  handoff,
  onHandoffTaken,
  onChooseWorkspace,
  onRewind,
  onNewSession,
}: Props) {
  const t = useT();
  const visibleSession = useRef(sessionId);
  visibleSession.current = loading ? undefined : sessionId;
  const [state, dispatch] = useReducer(reduce, initial, (messages): State => {
    // The last reply's input size is how full the window was when it answered.
    const last = messages.findLast((message) => message.role === "assistant");
    return {
      items: itemsFrom(messages, { start: earlier, sessionId }),
      busy: false,
      queue: [],
      contextUsed: last?.role === "assistant" ? last.usage.inputTokens : 0,
    };
  });
  const prefs = usePrefs();
  const drafts = useMemo(() => draftsFor(info.workspace, sessionId), [info.workspace, sessionId]);
  const { text: draft, attached } = useSyncExternalStore(drafts.subscribe, drafts.message);
  const setDraft = drafts.setText;
  const [files, setFiles] = useState<string[]>([]);
  const fileSet = useMemo(() => new Set(files), [files]);
  // Known from the start, so file names in replies can be links; looked at again after each run.
  useEffect(() => {
    if (loading || state.busy) return;
    let current = true;
    void window.kaelvik.workspaceFiles(sessionId).then((list) => {
      if (current) setFiles(list);
    });
    return () => {
      current = false;
    };
  }, [loading, sessionId, state.busy]);
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelMaximized, setPanelMaximized] = useState(false);
  /** The preview pane's own widen mode: most of the row while the chat stays visible. */
  const [panelWide, setPanelWide] = useState(false);
  const [panelPreviewWidth, setPanelPreviewWidth] = useState<number>();
  const [chatPreviewWidth, setChatPreviewWidth] = useState<number>();
  const [hoveredTurn, setHoveredTurn] = useState<{ ord: number; label: string }>();
  /** The rail folded away by hand; it opens itself again once there is something to show. */
  const [railFold, setRailFold] = useState<string>();
  /** The person opened the rail themselves, to browse files: it stays open though nothing has changed yet. */
  const [railHeld, setRailHeld] = useState(false);
  const [approval, setApproval] = useState<"ask" | "auto">("auto");
  /** Whether the agent's edits are checked automatically when it says it is done. */
  const [verifyOn, setVerifyOn] = useState<boolean>();
  /** This conversation's thinking-effort override; "" means the model's own setting. */
  const [effort, setEffort] = useState("");
  useEffect(() => {
    void window.kaelvik.approval().then(setApproval);
    void window.kaelvik.verifySettings().then((view) => setVerifyOn(view.settings.enabled));
    void window.kaelvik.effort().then(setEffort);
    const stop = window.kaelvik.onEvent((event) => {
      if (event.type === "approval_mode") setApproval(event.mode);
    });
    return () => {
      stop();
    };
  }, []);
  const [flow, setFlow] = useState<FlowState>({ mode: "agent" });
  /** The plan as the person is editing it before approving it. */
  const [planDraft, setPlanDraft] = useState<string>();
  const [policy, setPolicy] = useState<PolicyInfo>();
  useEffect(() => {
    void window.kaelvik.policy().then(setPolicy);
    const stop = window.kaelvik.onEvent((event) => {
      if (event.type === "policy") setPolicy(event.policy);
    });
    return () => {
      stop();
    };
  }, []);
  const switchMode = async (next: FlowState["mode"], procedure?: string) =>
    setFlow(await window.kaelvik.setMode(next, procedure));
  const [tab, setTab] = useState<PanelTab>("changes");
  const [browserRequest, setBrowserRequest] = useState<{ url: string | undefined }>();
  const openBrowser = useCallback((url?: string) => {
    setRailFold(undefined);
    setRailHeld(true);
    setPanelOpen(true);
    setTab("preview");
    setBrowserRequest({ url });
  }, []);
  useImperativeHandle(focusBrowser, () => openBrowser, [openBrowser]);
  const replyContext = useMemo(() => ({ files: fileSet, openBrowser }), [fileSet, openBrowser]);
  /** How many of the newest rows are on screen; a long transcript is not rendered all at once. */
  const [shown, setShown] = useState(PAGE);
  /** How many messages before the ones held here are still only in the store. */
  const [unfetched, setUnfetched] = useState(earlier);
  const fetchEarlier = async () => {
    const page = await window.kaelvik.earlierMessages(unfetched);
    dispatch({ type: "earlier", messages: page.messages, start: page.start, sessionId });
    setUnfetched(page.start);
    // Show what was just fetched as well as what was already on screen.
    setShown(shown + page.messages.length);
  };
  const bottom = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  /** Whether the transcript is following the newest output. Scrolling up unpins it; sending pins it again. */
  const pinned = useRef(true);
  /** The person has scrolled away from the bottom: offer the jump back. */
  const [away, setAway] = useState(false);
  /** Scroll events caused by our own scrollIntoView; they must not repin the transcript. */
  const autoScrolling = useRef(0);

  useEffect(() => {
    // Streamed text arrives a few characters at a time. Rendering the page for
    // each piece makes long replies stutter, so pieces are joined and applied
    // once per frame; anything else first applies what is waiting, in order.
    let waiting: Extract<SessionEvent, { type: "text_delta" | "thinking_delta" }>[] = [];
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      frame = 0;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      const batch = waiting;
      waiting = [];
      for (const event of batch) dispatch({ type: "event", event });
    };
    const unsubscribe = window.kaelvik.onEvent((event) => {
      if (event.type === "text_delta" || event.type === "thinking_delta") {
        const last = waiting.at(-1);
        if (last?.type === event.type) {
          waiting[waiting.length - 1] = { ...last, text: last.text + event.text };
        } else {
          waiting.push(event);
        }
        if (frame === 0) frame = requestAnimationFrame(flush);
        if (timer === undefined) timer = setTimeout(flush, 50);
        return;
      }
      flush();
      dispatch({ type: "event", event });
    });
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe();
    };
  }, []);
  /** The `/name` prompts there are, looked up when the person starts typing one. */
  const [prompts, setPrompts] = useState<{ name: string; description: string }[]>([]);
  const typingCommand = /^\/[\w-]*$/.test(draft);
  useEffect(() => {
    if (typingCommand)
      void window.kaelvik
        .commands()
        .then((rows) =>
          setPrompts(rows.filter((command) => command.name.toLowerCase() !== "context")),
        );
  }, [typingCommand]);
  const customNames = new Set(prompts.map((command) => command.name.toLowerCase()));
  const suggested = typingCommand
    ? [
        ...prompts.map((command) => ({ ...command, builtin: false })),
        ...BUILTINS.filter((command) => !customNames.has(command.name)).map((command) => ({
          name: command.name,
          description: "",
          builtin: true,
        })),
      ].filter((command) => command.name.startsWith(draft.slice(1).toLowerCase()))
    : [];
  /** Bumped by /model to open the model menu when typing the name finds nothing. */
  const [modelMenu, setModelMenu] = useState(0);
  const note = useCallback((text: string) => dispatch({ type: "local", text }), []);
  const wt = useWorktreeCtl(note);
  const sa = useSubagentsCtl(note);
  const [reviewing, setReviewing] = useState(false);
  const localReviewId = useId();
  const closeReview = useCallback(() => setReviewing(false), []);
  /** Commands the conversation has left running. */
  const [jobs, setJobs] = useState<Awaited<ReturnType<typeof window.kaelvik.jobs>>>([]);
  const refreshJobs = useCallback(() => {
    void window.kaelvik.jobs().then(setJobs);
  }, []);
  // Looked at again whenever a tool finishes, and regularly while something is still running.
  const toolsDone = state.items.filter(
    (item) => item.kind === "tool" && item.state !== "running",
  ).length;
  const jobsRunning = jobs.some((job) => job.running);
  // biome-ignore lint/correctness/useExhaustiveDependencies: toolsDone is the trigger
  useEffect(() => {
    refreshJobs();
    if (!jobsRunning) return;
    const timer = setInterval(refreshJobs, 4000);
    return () => clearInterval(timer);
  }, [toolsDone, jobsRunning, refreshJobs]);
  /** Catching up happens once, however often the effect runs. */
  const hydrated = useRef<
    | {
        initial: readonly Message[];
        resume: SessionPage["resume"];
        earlier: number;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    if (
      hydrated.current?.initial === initial &&
      hydrated.current?.resume === resume &&
      hydrated.current?.earlier === earlier
    )
      return;
    hydrated.current = { initial, resume, earlier };
    // The page arrives after the empty shell mounts (or is already there):
    // load its messages, then replay what a backgrounded run did, then tell
    // the main process to pass on what happens from here.
    dispatch({ type: "load", messages: initial, start: earlier, sessionId });
    setUnfetched(earlier);
    for (const event of resume?.replay ?? []) dispatch({ type: "event", event });
    if (resume !== undefined) setFlow(resume.flow);
  }, [initial, resume, earlier, sessionId]);
  useEffect(() => {
    if (!loading) void window.kaelvik.sessionReady(sessionId);
  }, [loading, sessionId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: send each handed-off task exactly once
  useEffect(() => {
    if (handoff === undefined) return;
    onHandoffTaken();
    void send(handoff.text, []).then((accepted) => {
      if (!accepted) setDraft((current) => current || handoff.text);
    });
  }, [handoff?.id]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow new output only while the person is at the bottom
  useEffect(() => {
    // Growing under a fixed scrollTop fires no scroll event: measure again
    // so the jump-back button appears the moment following stops.
    const view = scroller.current;
    if (view !== null) {
      setAway(view.scrollHeight - view.scrollTop - view.clientHeight >= 80);
    }
    if (!pinned.current) return;
    autoScrolling.current += 1;
    bottom.current?.scrollIntoView({ block: "end" });
    setTimeout(() => {
      autoScrolling.current = Math.max(0, autoScrolling.current - 1);
    }, 120);
  }, [state.items]);

  useEffect(() => {
    if (state.restored !== undefined) setDraft(state.restored.text);
  }, [state.restored, setDraft]);

  /** The task list as the agent last wrote it. */
  const toolItems = state.items.filter((item) => item.kind === "tool");
  const todos = toolItems.findLast((item) => item.todos !== undefined)?.todos ?? [];
  // Tasks moved into the side panel: slide it open the first time one appears.
  const panelTasksSeen = useRef(false);
  useEffect(() => {
    if (todos.length > 0 && !panelTasksSeen.current) {
      panelTasksSeen.current = true;
      setPanelOpen(true);
    }
  }, [todos.length]);

  /**
   * The transcript's callbacks, stable across renders so finished turns are
   * not drawn again while a reply streams in; each calls the current handler,
   * which is put in place once the handlers are defined below.
   */
  const handlers = useRef<{
    answer: (id: number, approved: boolean | "session" | "always", detail?: ApprovalDetail) => void;
    continueRun: () => void;
    rollback: (snapshot: string) => Promise<void>;
    onRewind: Props["onRewind"];
    unfetched: number;
  }>(undefined as never);
  const stable = useMemo(
    () => ({
      answer: (id: number, approved: boolean | "session" | "always", detail?: ApprovalDetail) =>
        handlers.current.answer(id, approved, detail),
      continueRun: () => handlers.current.continueRun(),
      rollback: (snapshot: string) => handlers.current.rollback(snapshot),
      rewind: (ord: number) =>
        handlers.current.onRewind?.({ start: handlers.current.unfetched, ord }),
      showChanges: () => {
        // Always answers with something visible: the full review, even when the side rail is already open.
        setReviewing(true);
      },
    }),
    [],
  );
  /** The composer's height, so the side panel can stop above it when it slides over a narrow window. */
  const sessionView = useRef<HTMLElement>(null);
  const composerWrap = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-attach when the view first appears
  useEffect(() => {
    const [view, wrap] = [sessionView.current, composerWrap.current];
    if (view === null || wrap === null) return;
    const observer = new ResizeObserver(() =>
      view.style.setProperty("--composer-h", `${wrap.offsetHeight}px`),
    );
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [info.workspace]);
  const firstShown = Math.max(0, state.items.length - shown);
  const turns = useMemo(
    () => turnsOf(state.items.slice(firstShown), firstShown),
    [state.items, firstShown],
  );

  if (info.workspace === null) {
    return (
      <section className="view on">
        <div className="empty">
          <p>{t("sess.workspace.hint")}</p>
          <button type="button" className="btn primary" onClick={onChooseWorkspace}>
            {t("sess.workspace.pick")}
          </button>
        </div>
      </section>
    );
  }

  const tools = toolItems;
  const changes = tools
    .flatMap((item) =>
      [...(item.review === undefined ? [] : [item.review]), ...(item.reviews ?? [])].filter(
        (review) => review.added + review.removed > 0,
      ),
    )
    .reverse();
  /** Files changed by commands rather than by the editing tools; these cannot be undone from here. */
  const byCommand = tools
    .flatMap((item) => (item.changed ?? []).map((change) => ({ ...change, id: item.id })))
    .reverse();
  // What the current step did wrong: everything after the message that started it.
  const stepStart = state.items.findLastIndex((item) => item.kind === "user");
  const violations = state.items
    .slice(stepStart + 1)
    .flatMap((item) =>
      item.kind === "tool" && item.violation === true ? (item.changed ?? []) : [],
    );
  const rollback = async (snapshot: string) => {
    const status = await window.kaelvik.rollback(snapshot);
    dispatch({ type: "rolled", snapshot, status });
  };
  /** Selects a changed file in the file manager; a deleted file opens the folder it was in. */
  const revealChange = async (path: string) => {
    if (await window.kaelvik.revealFile(path)) return;
    const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    await window.kaelvik.openFolder(slash < 0 ? undefined : path.slice(0, slash));
  };
  const commands = tools.filter(
    (item) => (item.name === "shell_run" || item.name === "shell_exec") && item.state !== "running",
  );
  /** Nothing to look at in either tab and no tasks: the rail folds into a thin strip
   * instead of holding a third of the width. Undone changes no longer hold it open. */
  const railEmpty =
    changes.every((change) => change.settled !== undefined) &&
    byCommand.length === 0 &&
    commands.length + jobs.length === 0 &&
    todos.length === 0;
  // Folding remembers exactly what was on the rail then. New content changes
  // this signature and opens it again; settling what was already there does not.
  const railSignature = [
    ...changes.map((change) => `${change.snapshot}:${change.added}:${change.removed}`),
    ...byCommand.map((change) => `${change.id}:${change.path}:${change.kind}`),
    ...commands.map((command) => command.id),
    ...jobs.map((job) => `${job.id}:${job.running}`),
    ...todos.map((todo) => `${todo.status}:${todo.content}`),
  ].join("|");
  const railThin = railFold === railSignature || (railEmpty && !railHeld);

  const hidden = Math.max(0, state.items.length - shown);

  // In a plan or a procedure, the agent's finished reply waits for the user's approval before anything further happens.
  const awaitingApproval =
    flow.mode !== "agent" && !state.busy && state.items.at(-1)?.kind === "assistant";
  const approve = async () => {
    const edited = planDraft?.trim();
    setPlanDraft(undefined);
    setFlow(await window.kaelvik.approveFlow(edited === "" ? undefined : edited));
  };

  const send = async (text: string, attachments: Attachment[]): Promise<boolean> => {
    if (loading) return false;
    // A question waiting for the person's own words takes the typed line as
    // its answer: the run is held by the card, not by a missing message, so
    // queueing behind it would never reach the agent. Cards asking several
    // questions at once still need their own fields.
    const waiting = state.items.findLast(
      (item) =>
        item.kind === "approval" && item.state === "pending" && item.tool === "ask_question",
    );
    if (
      waiting?.kind === "approval" &&
      attachments.length === 0 &&
      (waiting.questions?.length ?? 1) <= 1
    ) {
      answer(waiting.id, true, { answer: text });
      return true;
    }
    pinned.current = true;
    try {
      return await window.kaelvik.send(text, attachments, sessionId);
    } catch {
      dispatch({ type: "local", text: t("main.session.readFail") });
      return false;
    }
  };
  /** A run cut short at the turn limit can carry on as a new message. */
  const continueRun = () => send(tNow("cmd.continue.prompt"), []);
  /** Carries out a built-in `/command`; true when the line was one. */
  const runBuiltin = (typed: string): boolean => {
    const command = parseBuiltin(typed, customNames);
    if (command === undefined) return false;
    const say = (text: string) => dispatch({ type: "local", text });
    setDraft("");
    switch (command.name) {
      case "clear":
        onNewSession?.();
        break;
      case "compact":
        if (state.busy) say(t("cmd.compact.busy"));
        else {
          say(t("cmd.compact.start"));
          void window.kaelvik.compact().then((result) => say(result.message));
        }
        break;
      case "context": {
        if (!sessionId || loading) {
          say(t("ctxArchive.none"));
          break;
        }
        const id = sessionId;
        void window.kaelvik
          .inspectContext(id, command.args)
          .then((result) => {
            if (visibleSession.current === id) say(result ?? t("main.session.readFail"));
          })
          .catch(() => {
            if (visibleSession.current === id) say(t("main.session.readFail"));
          });
        break;
      }
      case "model": {
        if (info.viaGateway && info.models.length <= 1) {
          say(
            info.model === null
              ? t("cmd.model.fixed")
              : t("cmd.model.fixed.named", { model: info.model }),
          );
          break;
        }
        const picked = pickModelByName(info.models, command.args);
        if (picked !== undefined) {
          void window.kaelvik.pickModel(picked.id).then((next) => {
            onInfo(next);
            say(t("cmd.model.done", { model: picked.name }));
          });
        } else {
          if (command.args !== "") say(t("cmd.model.none", { name: command.args }));
          setModelMenu(Date.now());
        }
        break;
      }
      case "plan":
        void switchMode(flow.mode === "plan" ? "agent" : "plan").then(() =>
          say(flow.mode === "plan" ? t("cmd.plan.off") : t("cmd.plan.on")),
        );
        break;
      case "undo": {
        const lastAsked = state.items.findLastIndex((item) => item.kind === "user");
        const recent = state.items
          .slice(lastAsked + 1)
          .flatMap((item) =>
            item.kind === "tool" && item.review !== undefined && item.review.settled === undefined
              ? [item.review]
              : [],
          );
        if (state.busy) say(t("cmd.undo.busy"));
        else if (recent.length === 0) say(t("cmd.undo.none"));
        else {
          void (async () => {
            for (const review of [...recent].reverse()) await rollback(review.snapshot);
            say(t("cmd.undo.done", { count: recent.length }));
          })();
        }
        break;
      }
      case "cost": {
        const asked = state.items.flatMap((item) =>
          item.kind === "user" && item.usage !== undefined ? [item.usage] : [],
        );
        const input = asked.reduce((sum, usage) => sum + usage.input, 0);
        const output = asked.reduce((sum, usage) => sum + usage.output, 0);
        const cached = asked.reduce((sum, usage) => sum + (usage.cached ?? 0), 0);
        const priced = state.items.flatMap((item) =>
          item.kind === "user" && item.usage !== undefined
            ? [costOf(item.usage, info.models, item.routed?.model ?? info.modelId)]
            : [],
        );
        const spent = priced.every((part) => part !== undefined)
          ? priced.reduce((sum, part) => sum + (part ?? 0), 0)
          : undefined;
        say(
          asked.length === 0
            ? t("cmd.cost.none")
            : t("cmd.cost", {
                turns: asked.length,
                input: formatTokens(input),
                output: formatTokens(output),
                total: formatTokens(input + output),
                cached: formatTokens(cached),
                pct: input > 0 ? Math.round((cached / input) * 100) : 0,
                ctx: formatTokens(state.contextUsed),
              }) + (spent === undefined ? "" : t("cmd.cost.spent", { amount: money(spent) })),
        );
        break;
      }
      case "help":
        say(
          [
            t("cmd.help.head"),
            ...BUILTINS.filter((item) => !customNames.has(item.name)).map(
              (item) =>
                `/${item.name}${item.name === "model" ? ` ${t("builtin.model.usage")}` : ""} — ${t(BUILTIN_DESC[item.name] as MessageKey)}`,
            ),
            ...prompts.map(
              (item) => `/${item.name} — ${item.description}${t("builtin.custom.mark")}`,
            ),
          ].join("\n"),
        );
        break;
      default: {
        const promptKey = BUILTIN_PROMPT_KEYS[command.name];
        if (promptKey === undefined) return false;
        const prompt = tNow(promptKey);
        const text =
          command.args === ""
            ? prompt
            : `${prompt}\n\n${tNow("builtin.prompt.args", { args: command.args })}`;
        void send(text, []).then((accepted) => {
          if (!accepted) setDraft((current) => current || typed);
        });
      }
    }
    return true;
  };
  const answer = (
    id: number,
    approved: boolean | "session" | "always",
    detail?: ApprovalDetail,
  ) => {
    dispatch({
      type: "answered",
      id,
      approved,
      ...(detail === undefined ? {} : { detail }),
    });
    void window.kaelvik.answerApproval(id, approved, detail);
  };
  handlers.current = { answer, continueRun, rollback, onRewind, unfetched };

  const startPanelResize = (event: React.PointerEvent<HTMLElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startW = prefs.panelWidth;
    let latest = startW;
    document.documentElement.dataset.resizing = "col";
    const onMove = (move: PointerEvent) => {
      const containerW = sessionView.current?.clientWidth ?? 960;
      const maxW = Math.max(280, containerW - 440);
      latest = Math.round(Math.max(280, Math.min(maxW, startW - (move.clientX - startX))));
      setPanelPreviewWidth(latest);
    };
    const cleanup = () => {
      delete document.documentElement.dataset.resizing;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
    const onUp = () => {
      cleanup();
      setPanelPreviewWidth(undefined);
      setPanelWide(false);
      setPref("panelWidth", latest);
    };
    const onCancel = () => {
      cleanup();
      setPanelPreviewWidth(undefined);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const startChatWidthResize =
    (side: "left" | "right") => (event: React.PointerEvent<HTMLElement>) => {
      event.preventDefault();
      const startX = event.clientX;
      const startW = prefs.chatMaxWidth;
      let latest = startW;
      document.documentElement.dataset.resizing = "col";
      const onMove = (move: PointerEvent) => {
        const delta = (move.clientX - startX) * (side === "right" ? 2 : -2);
        latest = Math.round(Math.max(600, Math.min(1280, startW + delta)));
        setChatPreviewWidth(latest);
      };
      const cleanup = () => {
        delete document.documentElement.dataset.resizing;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
      };
      const onUp = () => {
        cleanup();
        setChatPreviewWidth(undefined);
        setPref("chatMaxWidth", latest);
      };
      const onCancel = () => {
        cleanup();
        setChatPreviewWidth(undefined);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
    };

  const isPanelMax = panelMaximized && !railThin;
  const wideW = (() => {
    const containerW = sessionView.current?.clientWidth ?? 960;
    return Math.min(Math.max(560, Math.round(containerW * 0.62)), Math.max(280, containerW - 440));
  })();
  const activePanelW = panelPreviewWidth ?? (panelWide ? wideW : prefs.panelWidth);
  const activeChatW = chatPreviewWidth ?? prefs.chatMaxWidth;
  const userTurns = turns.flatMap((turn, idx) => {
    if (turn.user === undefined) return [];
    const ord = turns.slice(0, idx + 1).filter((item) => item.user !== undefined).length - 1;
    const snippet = turn.user.text.replace(/\s+/g, " ").trim().slice(0, 48);
    return [{ ord, snippet }];
  });

  return (
    <ReplyContext.Provider value={replyContext}>
      <section
        className={`view on${railThin ? " thin" : ""}${isPanelMax ? " panel-max" : ""}`}
        id="session"
        ref={sessionView}
        style={
          {
            "--panel-w": `${activePanelW}px`,
            "--chat-max": `${activeChatW}px`,
          } as React.CSSProperties
        }
      >
        <div className="chat">
          <SessionHead
            info={info}
            workspace={info.workspace}
            project={project}
            items={state.items}
            contextUsed={state.contextUsed}
            sessionId={sessionId}
            onMeeting={onMeeting}
            onDiscuss={onDiscuss}
            onGroupExcerpt={onGroupExcerpt}
            sessionTitle={sessionTitle}
            onRenamed={onRenamed}
            worktree={wt.worktree}
            changesCount={changes.length + byCommand.length}
            onBrowser={() => openBrowser()}
            onPanelToggle={() => setPanelOpen(!panelOpen)}
          />
          <WorktreeArea wt={wt} sa={sa} busy={state.busy} />
          <div className="scroll-wrap">
            <button
              type="button"
              tabIndex={-1}
              className="width-handle left"
              aria-label={t("sess.width.handle")}
              title={t("sess.width.handle")}
              onPointerDown={startChatWidthResize("left")}
              onDoubleClick={() => setPref("chatMaxWidth", 980)}
            />
            <button
              type="button"
              tabIndex={-1}
              className="width-handle right"
              aria-label={t("sess.width.handle")}
              title={t("sess.width.handle")}
              onPointerDown={startChatWidthResize("right")}
              onDoubleClick={() => setPref("chatMaxWidth", 980)}
            />
            <div
              className="scroll"
              ref={scroller}
              onWheel={(event) => {
                if (event.deltaY < 0) pinned.current = false;
              }}
              onPointerDown={(event) => {
                const box = event.currentTarget.getBoundingClientRect();
                if (box.right - event.clientX < 18) pinned.current = false;
              }}
              onScroll={(event) => {
                const view = event.currentTarget;
                const near = view.scrollHeight - view.scrollTop - view.clientHeight < 80;
                if (autoScrolling.current === 0) pinned.current = near;
                setAway(!near);
              }}
            >
              <div className="thread">
                {loading && state.items.length === 0 && (
                  <div className="empty-hint">
                    <p>{t("sess.loading")}</p>
                  </div>
                )}
                {state.items.length === 0 && !loading && (
                  <div className="empty-hint">
                    <p>{t("sess.empty.hint")}</p>
                    <p className="sub">
                      {approval === "ask" ? t("sess.empty.ask") : t("sess.empty.auto")}
                    </p>
                  </div>
                )}
                {hidden > 0 && (
                  <button
                    type="button"
                    className="btn"
                    style={{ justifySelf: "center" }}
                    onClick={() => setShown(shown + PAGE)}
                  >
                    {t("sess.earlier.show", { count: Math.min(PAGE, hidden), total: hidden })}
                  </button>
                )}
                {hidden === 0 && unfetched > 0 && (
                  <button
                    type="button"
                    className="btn"
                    style={{ justifySelf: "center" }}
                    onClick={() => void fetchEarlier()}
                  >
                    {t("sess.earlier.load", { count: unfetched })}
                  </button>
                )}
                {turns.map((turn, index, all) => (
                  <TurnView
                    key={turn.at}
                    turn={turn}
                    models={info.models}
                    modelId={info.modelId}
                    at={all.filter((t, i) => i <= index && t.user !== undefined).length - 1}
                    onRewind={onRewind === undefined ? undefined : stable.rewind}
                    live={state.busy && index === all.length - 1}
                    busy={state.busy}
                    showThinking={prefs.showThinking}
                    onAnswer={stable.answer}
                    onContinue={stable.continueRun}
                    onRollback={stable.rollback}
                    onShowChanges={stable.showChanges}
                  />
                ))}
                {awaitingApproval && (
                  <div className="gate plan">
                    <h4>
                      {flow.step === undefined
                        ? t("sess.plan.pending")
                        : t("sess.plan.step", {
                            index: flow.step.index,
                            total: flow.step.total,
                            title: flow.step.title,
                          })}
                    </h4>
                    {flow.step !== undefined && violations.length > 0 && (
                      <p className="warn">
                        {t("sess.plan.violation", {
                          files:
                            violations
                              .slice(0, 5)
                              .map((change) => change.path)
                              .join(t("list.sep")) +
                            (violations.length > 5
                              ? t("sess.plan.violation.more", { count: violations.length })
                              : ""),
                        })}
                      </p>
                    )}
                    {planDraft !== undefined && (
                      <label className="gate-edit">
                        {t("sess.plan.edit.label")}
                        <textarea
                          rows={Math.min(16, planDraft.split("\n").length + 2)}
                          value={planDraft}
                          onChange={(event) => setPlanDraft(event.target.value)}
                        />
                      </label>
                    )}
                    <div className="actions">
                      {flow.step === undefined && planDraft === undefined && (
                        <button
                          type="button"
                          className="btn"
                          onClick={() => {
                            const last = state.items.at(-1);
                            setPlanDraft(last?.kind === "assistant" ? last.text : "");
                          }}
                        >
                          {t("sess.plan.edit")}
                        </button>
                      )}
                      <button type="button" className="btn primary" onClick={() => void approve()}>
                        {planDraft !== undefined
                          ? t("sess.plan.approve.edited")
                          : flow.step === undefined
                            ? t("sess.plan.approve")
                            : flow.step.index === flow.step.total
                              ? t("sess.plan.approve.last")
                              : t("sess.plan.approve.next")}
                      </button>
                      <span className="sub">{t("sess.plan.hint")}</span>
                    </div>
                  </div>
                )}
                <div ref={bottom} />
              </div>
            </div>
            {userTurns.length >= 2 && (
              <nav className="turn-minimap" aria-label={t("sess.minimap.aria")}>
                {hoveredTurn !== undefined && (
                  <div className="minimap-tip">{hoveredTurn.label}</div>
                )}
                {userTurns.map((entry, idx) => {
                  const label = t("sess.minimap.turn", {
                    n: idx + 1,
                    text: entry.snippet,
                  });
                  return (
                    <button
                      key={entry.ord}
                      type="button"
                      className="minimap-dash"
                      aria-label={label}
                      title={label}
                      onMouseEnter={() => setHoveredTurn({ ord: entry.ord, label })}
                      onMouseLeave={() => setHoveredTurn(undefined)}
                      onFocus={() => setHoveredTurn({ ord: entry.ord, label })}
                      onBlur={() => setHoveredTurn(undefined)}
                      onClick={() => {
                        pinned.current = false;
                        scroller.current
                          ?.querySelector<HTMLElement>(`.msg.user[data-turn-at="${entry.ord}"]`)
                          ?.scrollIntoView({ behavior: "smooth", block: "start" });
                      }}
                    />
                  );
                })}
              </nav>
            )}
            {away && (
              <button
                type="button"
                className="to-latest"
                aria-label={t("sess.toBottom")}
                title={t("sess.toBottom")}
                onClick={() => {
                  pinned.current = true;
                  setAway(false);
                  bottom.current?.scrollIntoView({ block: "end" });
                }}
              >
                <Icon name="down" />
              </button>
            )}
          </div>
          <Composer
            draft={draft}
            onDraft={setDraft}
            attached={attached}
            setAttached={drafts.setAttached}
            files={files}
            busy={state.busy}
            todos={todos}
            ended={state.ended}
            queue={state.queue}
            onUnqueue={window.kaelvik.unqueue}
            suggested={suggested}
            onPickCommand={(name) => setDraft(`/${name} `)}
            flow={flow}
            onMode={(mode, procedure) => void switchMode(mode, procedure)}
            policy={policy}
            approval={approval}
            onApproval={(mode) => void window.kaelvik.setApproval(mode).then(setApproval)}
            verifyOn={verifyOn}
            onVerify={(on) =>
              void window.kaelvik
                .saveVerifySettings({ enabled: on })
                .then((problem) => problem === undefined && setVerifyOn(on))
            }
            info={info}
            modelMenu={modelMenu}
            onPickModel={(id) => void window.kaelvik.pickModel(id).then(onInfo)}
            effort={effort}
            onEffort={(value) => void window.kaelvik.setEffort(value).then(() => setEffort(value))}
            onSend={send}
            onPause={() => void window.kaelvik.pause()}
            onAbort={() => void window.kaelvik.abort()}
            tryBuiltin={runBuiltin}
            wrapRef={composerWrap}
          />
        </div>
        <WorkPanel
          sessionId={sessionId}
          drafts={drafts}
          open={panelOpen}
          maximized={isPanelMax}
          onToggleMaximize={() => setPanelMaximized((was) => !was)}
          browserWide={panelWide}
          browserRequest={browserRequest}
          onOpenBrowser={openBrowser}
          onToggleBrowserWide={() => setPanelWide((was) => !was)}
          onResizeStart={startPanelResize}
          onResizeReset={() => setPref("panelWidth", 380)}
          tab={tab}
          onTab={(next) => {
            setBrowserRequest(undefined);
            setTab(next);
          }}
          changes={changes}
          byCommand={byCommand}
          commands={commands}
          jobs={jobs}
          todos={todos}
          files={files}
          busy={state.busy}
          ended={state.ended}
          empty={railEmpty}
          renderDiff={(diff) => <Diff text={diff} />}
          onRollback={(snapshot) => void rollback(snapshot)}
          onReveal={(path) => void revealChange(path)}
          onMention={(path) =>
            setDraft(
              (draft) => `${draft}${draft === "" || draft.endsWith(" ") ? "" : " "}@${path} `,
            )
          }
          onStopJob={(id) => void window.kaelvik.stopJob(id).then(refreshJobs)}
          onReview={() => setReviewing(true)}
          onFold={() => {
            setBrowserRequest(undefined);
            setPanelMaximized(false);
            setPanelOpen(false);
            setRailHeld(false);
            setRailFold(railSignature);
          }}
          onUnfold={() => {
            setRailFold(undefined);
            setRailHeld(true);
            // With no change and no command to show, the files are what is there to look at.
            if (railEmpty) setTab("files");
          }}
        />
        {reviewing && (
          <ReviewView
            key={sessionId ?? localReviewId}
            session={sessionId ?? localReviewId}
            changes={changes}
            busy={state.busy}
            settledLabel={(settled) => settledText(t, settled)}
            renderDiff={(diff, onLine, marked) => (
              <Diff
                text={diff}
                {...(onLine === undefined ? {} : { onLine })}
                {...(marked === undefined ? {} : { marked })}
              />
            )}
            onRollback={rollback}
            onClose={closeReview}
            onSendComments={(text) => send(text, [])}
            extra={
              wt.worktree !== null && (
                <button
                  type="button"
                  className="btn primary"
                  disabled={state.busy}
                  onClick={() => void wt.apply()}
                >
                  {t("sess.worktree.apply")}
                </button>
              )
            }
          />
        )}
      </section>
    </ReplyContext.Provider>
  );
}
