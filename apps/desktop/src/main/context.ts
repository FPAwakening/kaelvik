import { AsyncLocalStorage } from "node:async_hooks";
import type { Browser, CoreGateway, StepInfo, SubagentView } from "@kaelvik/agent-runtime";
import type { Message } from "@kaelvik/engine";
import { type BrowserWindow, type IpcMainInvokeEvent, ipcMain } from "electron";
import type { Attachment, FlowState, SessionEvent } from "../shared.js";
import type { RuntimeIdentity } from "./market.js";
import type { StoredSession } from "./sessions.js";
import type { Worktree } from "./worktrees.js";

/** The unrestricted flow: the agent decides what to do next. */
export const FREE = { mode: "agent", procedure: "", step: 0 } as const;

export interface Queued {
  id: string;
  text: string;
  attachments: Attachment[];
  /**
   * The person asked for it to be delivered at once: the run in progress
   * takes it in at its next step instead of leaving it for afterwards.
   */
  steer?: boolean;
}

export interface Conversation {
  id: string;
  core: CoreGateway;
  /** The core's start-up setup (rules, actor, policy), run in the background; awaited before it is used. */
  boot: Promise<void>;
  history: Message[];
  /**
   * How many messages at the start are not in `history` yet: a long conversation is shown from its
   * end at once and the rest is read in the background. `full` settles when they are in.
   */
  missing: number;
  full: Promise<void>;
  running: AbortController | undefined;
  /** Trips when the person steers a message in: the run's operation in flight is cut short so it is heard at once. */
  steering?: import("@kaelvik/engine").Steering | undefined;
  /** Messages sent while a run was in progress, with what was attached to them; each starts when the one before it ends. */
  queue: Queued[];
  /** Chosen while the run in progress is still using the old mode; applied before the next message starts. */
  pendingFlow?: { mode: FlowState["mode"]; procedure: string; step: number } | undefined;
  /** The run was paused: queued messages wait until the person carries on. */
  paused?: boolean;
  /** The thinking effort this conversation asks of the model, overriding its profile's; undefined leaves the profile's. */
  effort?: "low" | "medium" | "high";
  flow: { mode: FlowState["mode"]; procedure: string; step: number };
  /** The step in force, as the security core described it when it was entered. */
  step: StepInfo | undefined;
  /** A market entry only selects a core-known procedure; its verified identity is pinned until completion. */
  marketProcedure?: RuntimeIdentity;
  runtimeChanging?: boolean;
  /** The saved conversation `history` belongs to; created on the first message. */
  session: StoredSession | undefined;
  /** How many of its messages are already stored. */
  stored: number;
  writes: Promise<void>;
  retryWrite?: () => Promise<void>;
  rewinding?: boolean;
  rolledBack?: Set<string>;
  savedCheckpoint?: StoredSession["checkpoint"];
  /** How many messages there were when the run in progress began. */
  base: number;
  /** What has been shown since the run in progress began, so the window can catch up when it comes back. */
  replay: SessionEvent[];
  /** How many confirmations it is waiting on. */
  waiting: number;
  title: string;
  /** Its own headless browser, started on first use and closed with the conversation. */
  browser?: Browser;
  /** Starts reading the older part of a restored conversation, once, when it is first wanted. */
  startRest?: (() => void) | undefined;
  /** Where its agent works: the project, or a git worktree of its own. */
  root: string;
  /** The project it belongs to; it keeps that when the window moves on to another one. */
  project: string;
  /** The window it was started in, which hears about it while it works in the background. */
  home: WindowContext;
  worktree?: Worktree;
  /** Deferred tools activated in this conversation, least recently activated first. */
  deferredTools: string[];
  /** Writable subagents it started this time, as last reported. */
  subagents?: Map<string, SubagentView>;
  /** While an approved subagent merge is written: the workspace paths whose confirmations it answers. */
  merging?: Set<string> | undefined;
  /** The security cores of its subagents at work, which hear about rule and sign-in changes too. */
  subCores?: Set<CoreGateway>;
  /** The person lifted this conversation's budget cap for good. */
  sessionLifted?: boolean;
  /** The local day (YYYY-MM-DD) this conversation's daily budget was lifted for. */
  dayLifted?: string;
  /** Instruction files of subdirectories already brought into this conversation, so each is injected once. */
  conventionLayers?: Set<string>;
  /** The conversation's masking state; placeholders it mints are put back in file-tool arguments. */
  redactor?: import("@kaelvik/protocol").Redactor;
  /** The mode `redactor` was made with; a changed setting or policy remakes it. */
  dlpMode?: string;
}

/** What one window of this application has open and is doing. */
export interface WindowContext {
  window: BrowserWindow | undefined;
  /** The project opened in it, if any. */
  workspace: string | undefined;
  /** The project's security core, for the panel and listings that are not one conversation's. */
  gateway: import("@kaelvik/agent-runtime").CoreGateway | undefined;
  /** The conversation the window shows. */
  active: Conversation | undefined;
  /** Events kept back while the window is switching conversations, until it says it is ready for them. */
  held: SessionEvent[] | undefined;
  /** Changes to which project and conversation are open, one at a time. */
  lifecycle: Promise<unknown>;
  /** Counts the conversations asked to be opened: only the latest is, when clicks come faster than opens. */
  opening: number;
}

export function newContext(): WindowContext {
  return {
    window: undefined,
    workspace: undefined,
    gateway: undefined,
    active: undefined,
    held: undefined,
    lifecycle: Promise.resolve(),
    opening: 0,
  };
}

/** Every window's context; the first stands in for work that no window started (start-up, timers). */
export const contexts: WindowContext[] = [newContext()];
const scope = new AsyncLocalStorage<{ here: WindowContext; project?: string }>();

/** The window the work in progress is for: the one whose handler started it, else the first. */
export function ctx(): WindowContext {
  return scope.getStore()?.here ?? contexts[0] ?? newContext();
}

/**
 * The project the work in progress answers for, when one was pinned. A
 * conversation's run pins its own project at start: the window it began in
 * may move on to another project while the run is still working in the
 * background, and the window's workspace must never decide the rules a run
 * in flight answers to.
 */
export function scopeProject(): string | undefined {
  return scope.getStore()?.project;
}

/** Runs `work` as though `here`'s window had asked for it: `ctx()` answers it throughout. */
export function runIn<Result>(here: WindowContext, work: () => Result): Result {
  return scope.run({ here }, work);
}

/** Runs `work` with the project pinned on top of whatever scope the caller is in. */
export function runForProject<Result>(project: string, work: () => Result): Result {
  const current = scope.getStore();
  return scope.run({ here: current?.here ?? contexts[0] ?? newContext(), project }, work);
}

/** The window showing a conversation, if any does. */
export function ownerOf(c: Conversation): WindowContext | undefined {
  return contexts.find((each) => each.active === c);
}

/** The window that has a project open, if one does. */
export function windowWith(path: string): WindowContext | undefined {
  return contexts.find((each) => each.workspace === path && each.window !== undefined);
}

/** Events about the whole application or every list reach every window; the rest, the window at work. */
const SHARED_EVENTS: ReadonlySet<SessionEvent["type"]> = new Set([
  "approval_mode",
  "auth",
  "info",
  "sessions",
  "update",
]);

export function emit(event: SessionEvent): void {
  if (SHARED_EVENTS.has(event.type)) {
    for (const each of contexts) sendTo(each, event);
  } else {
    sendTo(ctx(), event);
  }
}

export function sendTo(target: WindowContext, event: SessionEvent): void {
  const shown = target.window;
  if (shown !== undefined && !shown.isDestroyed()) shown.webContents.send("session:event", event);
}

/** Events kept back while the window is switching conversations, until it says it is ready for them. */
export function hold(): void {
  const mine: SessionEvent[] = [];
  const here = ctx();
  here.held = mine;
  // Never kept for long: if the window does not ask, they are sent anyway.
  setTimeout(() => {
    if (here.held === mine) release(here);
  }, 3000).unref();
}

export function release(here: WindowContext = ctx()): void {
  const events = here.held ?? [];
  here.held = undefined;
  for (const event of events) sendTo(here, event);
}

/** The window a request came from, if it is one of this application's own pages. */
function contextOf(event: IpcMainInvokeEvent): WindowContext | undefined {
  return contexts.find(
    (each) =>
      each.window !== undefined &&
      !each.window.isDestroyed() &&
      event.sender === each.window.webContents &&
      event.senderFrame === each.window.webContents.mainFrame,
  );
}

export function handle<Args extends unknown[], Result>(
  channel: string,
  handler: (...args: Args) => Result,
): void {
  ipcMain.handle(channel, (event, ...args) => {
    const here = contextOf(event);
    if (here === undefined) {
      throw new Error("Untrusted sender.");
    }
    // Everything the handler does, now and in what it leaves running, is for this window.
    return scope.run({ here }, () => handler(...(args as Args)));
  });
}
