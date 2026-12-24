import type {
  ApprovalRequest,
  LanguageServerSettings,
  LanguageServersView,
  MemoryRule,
  MemoryRulesView,
  SubagentChange,
  SubagentView,
} from "@kaelvik/agent-runtime";

export type { MemoryRule, MemoryRulesView, SubagentChange, SubagentView };

import type { AgentEvent, Message, Usage } from "@kaelvik/engine";
import type { LocalText, previewPackageSource, SubmissionSummary } from "@kaelvik/extensions";
import type {
  ExtensionPolicy,
  ExtensionType,
  MarketSourceSpec,
  PermissionRule,
  PolicyDlp,
  ProtectedPath,
} from "@kaelvik/protocol";
import type { GroupAuditPage } from "./group-audit-types.js";
import type {
  GroupHeader,
  GroupHistoryContext,
  GroupHistoryLocation,
  GroupHistoryPage,
  GroupHistoryRequest,
} from "./group-history.js";
import type {
  Group,
  GroupAction,
  GroupDraft,
  GroupExecutionTarget,
  GroupPreview,
  GroupRecommendation,
  GroupRequest,
  GroupView,
} from "./groups.js";
import type {
  GroupMeetingLink,
  GroupMeetingReturn,
  Meeting,
  MeetingContext,
  MeetingRequest,
  MeetingView,
} from "./meetings.js";
import type { SkillDraft, SkillExport } from "./skill-source.js";

/** Which slice of recorded usage a total covers. */
export type UsageRange = "today" | "month" | "year" | "all";

export interface Stats {
  /** Tokens used since the application started. */
  usage: Usage;
  /** Token totals for each range, from the ledger kept across restarts. */
  history: Record<UsageRange, Usage>;
  /** Today's authorization decisions, read from the audit log. */
  decisions: { allowed: number; asked: number; denied: number };
  /** Commands waiting for the user's confirmation. */
  pending: number;
}

/** How far back the insights page looks. */
export type InsightRange = "today" | "7d" | "30d" | "all";

/** Tokens and cost of a group of runs. `cost` covers the `pricedRuns` that had prices; the rest are not in it. */
export interface UsageRow {
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cost: number;
  pricedRuns: number;
  /** Some runs used both priced and unpriced models. */
  partial?: boolean;
}

/** What the ledger knows about a stretch of time. Counts and durations only; nothing that was said. */
export interface UsageInsights {
  incomplete?: boolean;
  range: InsightRange;
  totals: UsageRow & {
    sessions: number;
    /** Runs recorded with timing; the time figures and call counts cover only these. */
    timedRuns: number;
    modelCalls: number;
    toolCalls: number;
  };
  /** Where the time of the timed runs went, in milliseconds. */
  time: {
    totalMs: number;
    waitMs: number;
    thinkMs: number;
    outputMs: number;
    toolMs: number;
    otherMs: number;
  };
  /** Output tokens per second of the model reasoning and writing, when any run was timed. */
  outputPerSecond?: number;
  /** The trend's bucket size: an hour for the 24h range, a day otherwise. */
  granularity: "hour" | "day";
  /** One point per bucket of the range, buckets without a run included. `at` is the local `YYYY-MM-DD` day or `YYYY-MM-DD HH` hour. */
  trend: {
    at: string;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cost: number;
  }[];
  /** The last 17 weeks by day, whatever the range. */
  activity: { day: string; tokens: number; runs: number }[];
  /** Conversations with runs in the range, latest first. */
  sessions: (UsageRow & {
    id: string;
    lastAt: string;
    /** Absent when the conversation no longer exists. */
    title?: string;
    model?: string;
    project?: string;
  })[];
  models: (UsageRow & { name: string })[];
  projects: (UsageRow & { name: string })[];
}

/** Part of a conversation: some messages and where they start in the whole. */
export interface SessionPage {
  id?: string;
  messages: Message[];
  /** How many messages come before these. */
  start: number;
  /** The tool results among them that were cut down to show; `sessionOutput` gives the whole of one. */
  clipped?: string[];
  /** For a conversation being put on screen: what has happened in its run in progress, and the mode it is in. */
  resume?: { replay: SessionEvent[]; flow: FlowState };
}

/** A terminal runner task the signed-in member may take over (ADR 0068). */
export interface RunnerTaskView {
  id: string;
  repo: string;
  creatorLogin: string;
  assignee?: string;
  status: "done" | "failed" | "cancelled";
  error: string;
  reason: string;
  changed: number;
  createdAt: number;
  finishedAt: number | null;
}

/** One timed task as the panel shows it, from the desktop's own list or the organization's. */
export interface ScheduleView {
  id: string;
  prompt: string;
  cron: string;
  enabled: boolean;
  /** Next fire in epoch ms; null while paused. */
  nextAt: number | null;
  lastAt: number | null;
  /** Who set an organization's schedule up; undefined for a personal one. */
  creatorLogin?: string;
  /** False when this is one of the organization's runner schedules. */
  local: boolean;
  /** The project a personal schedule runs in: its directory and that directory's name. */
  project?: string;
  projectName?: string;
  /**
   * Whether that project's directory is still on disk. A personal schedule
   * fires while the desktop runs whether the project is open or not; one
   * whose directory is gone never fires.
   */
  exists?: boolean;
}

/** A project a personal schedule can be set on. */
export interface ScheduleProject {
  path: string;
  name: string;
  open: boolean;
}

/**
 * What the schedules page works on. New ones go to the organization's runner
 * for a signed-in administrator of a registered project ("org"), to this
 * machine's own list otherwise; the machine's own are listed either way.
 */
export interface SchedulesView {
  mode: "local" | "org";
  schedules: ScheduleView[];
  /** The projects a personal schedule can be set on: the open ones first, then the recent ones still on disk. */
  projects: ScheduleProject[];
  /** The project this window is on. */
  current?: string;
  error?: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  /** The conversation this one branched from, and how much of it was kept. */
  parent?: string;
  fork?: number;
  /** Set while the conversation is alive in the background: at work, waiting for a confirmation, or idle with commands still running. */
  state?: "running" | "waiting" | "jobs";
  pinned?: boolean;
  archived?: boolean;
  /** The git branch of the worktree it works in, if it has one. */
  branch?: string;
}

/** A picture the user added from their own disk for the hero card. It never leaves this machine. */
export interface CustomArt {
  id: string;
  label: string;
  /** Data URL, so the window needs no file access to show it. */
  src: string;
}

/** One source of the extension market as the market page shows it. */
export interface MarketSourceView {
  id: string;
  name: string;
  url: string;
  signers: { keyId: string; fingerprint: string }[];
  /** "built-in" and "environment" come with the app, "personal" the person added, "policy" the organization set. */
  origin: "built-in" | "environment" | "personal" | "policy";
}

export interface MarketSignerChange {
  sourceId: string;
  keyId: string;
  url: string;
  fingerprint: string;
  action: "trust" | "revoke";
}

export type MarketSourceReview = { token: string; changes: MarketSignerChange[] };

/** What the market page needs to know about the rules in force. */
export interface MagpieOptions {
  agent?: boolean;
  port: number;
  models: boolean;
  skills: boolean;
  instructions: boolean;
  mcp: boolean;
  auto: boolean;
}
export interface MagpieView {
  pluginFile?: string;
  options: MagpieOptions;
  connected: boolean;
  version?: string;
  synced?: number;
  failure?: string;
  models: string[];
  skills: string[];
  instructions: boolean;
  mcp: McpStatus["state"] | "conflict";
  tools?: number;
  managed: boolean;
}
export interface ExtensionLog {
  at: number;
  target: string;
  action: string;
  message?: string;
}
export interface MarketState {
  logs?: ExtensionLog[];
  /** Set while the organization's policy has switched the market off. */
  disabled: boolean;
  /** Set while the organization's policy decides the sources. */
  managed: boolean;
  /** The kinds allowed; absent means every kind. */
  types?: ExtensionType[];
  sources: MarketSourceView[];
  /** The person's own sources, as saved. */
  personal: MarketSourceSpec[];
  sourceRevision: string;
  installed: InstalledView[];
  /** For each kind: its label, whether it is in use yet, and what it does. */
  points: Record<ExtensionType, { available: boolean }>;
}

export interface InstalledView {
  id: string;
  name: LocalText;
  type: ExtensionType;
  version: string;
  source: string;
  enabled: boolean;
  status: "active" | "disabled" | "blocked" | "reserved" | "broken";
  reason?: string;
  installedAt: number;
  keyId: string;
  previousVersion?: string;
  permissions?: string[];
  author?: string;
  description?: LocalText;
}

/** One listing of the market, with what is installed here. */
export interface MarketItem {
  sha256: string;
  id: string;
  name: LocalText;
  type: ExtensionType;
  version: string;
  description?: LocalText;
  author?: string;
  tags?: string[];
  size?: number;
  source: { id: string; name: string };
  installed?: { version: string; enabled: boolean };
  updatable: boolean;
  blocked?: string;
}

/** A listing's verified manifest, for its details. */
export interface MarketDetails {
  id: string;
  name: LocalText;
  version: string;
  type: ExtensionType;
  description: LocalText;
  author: string;
  license?: string;
  homepage?: string;
  engines: string;
  /** Each permission with what it lets the extension do. */
  permissions: { id: string; text: string }[];
  files: number;
  size: number;
  keyId: string;
  fingerprint?: string;
}

/** What the active extensions contribute to the interface. */
export interface ActiveExtensions {
  heroCard?: {
    id: string;
    title: LocalText;
    sub: LocalText;
    defaultArt: string;
    defaultColour?: string;
    /** Pictures as data URLs, so the window needs no file access. */
    artwork: { id: string; label: LocalText; src: string; tint: boolean }[];
  };
  themes: {
    id: string;
    name: LocalText;
    accent?: { colour: string; ink: string };
    tokens: Record<string, string>;
    dark: Record<string, string>;
    light: Record<string, string>;
  }[];
}

/** The outcome of a market action: the fresh state, or a sentence saying what went wrong. */
export type SourcePreview = Awaited<ReturnType<typeof previewPackageSource>> | { error: string };
export type SubmissionDraft = Omit<SubmissionSummary, "schemaVersion"> & {
  packageDigest: string;
  channel: import("@kaelvik/extensions").SubmissionChannel;
};

export type MarketResult = { state: MarketState } | { error: string };

/** How the agent is working: freely, proposing a plan first, or step by step through a fixed procedure. */
export interface FlowState {
  mode: "agent" | "plan" | "sop";
  /** The procedure being followed, when `mode` is "sop". */
  procedure?: string;
  step?: { index: number; total: number; title: string };
}

/** Who is signed in on this desktop, or how far a sign-in has got. */
export interface AuthState {
  /** False when no control plane is configured; signing in is then not offered. */
  available: boolean;
  user?: { login: string; name: string; role: "admin" | "member" };
  /** A sign-in is waiting for the person to enter this code in their browser. */
  signIn?: { userCode: string; verificationUri: string };
  error?: string;
}

/** The organization's rules in force on this desktop, and where they came from. */
export interface PolicyInfo {
  /** Zero for the built-in policy. */
  version: number;
  /** True when the policy came from the control plane and its signature was verified. */
  signed: boolean;
  procedures: { id: string; title: string; steps: string[] }[];
  /** Where commands may connect, and how firmly that holds on this machine. */
  network: { mode: "allowlist" | "open"; allow: string[]; state: "open" | "enforced" | "advisory" };
  /**
   * Whether browser pages face the network rules, per dimension — the pin the
   * organization made, or "member" where the person's own setting decides.
   */
  browserNetwork?: { agent: "enforced" | "open" | "member"; human: "enforced" | "open" | "member" };
  /** Checks a submission must pass, by name. */
  gates: string[];
  /** The organization's coding standards. */
  standards: string;
  /** The repository this workspace is; empty when it has none. */
  repository: string;
  /** Set when the repository is a registered project: what the signed-in person may have the agent do in it. */
  project?: { key: string; name: string; role: "maintainer" | "developer" | "reader" | "none" };
  /** Present only while the signed policy in force is past its expiry: the agent reads but cannot change anything (FR-AC-13). */
  degraded?: boolean;
  /** Whether a control plane is configured. */
  managed: boolean;
  /** External (MCP) servers the signed policy allows; absent means none while it is in force. */
  mcpServers?: {
    name: string;
    command: string;
    identity?: "user";
    /** Confinement inside the workspace or below it; absent means the whole workspace (ADR 0090). */
    dir?: string;
    /** The server's own network allowlist; absent means the command network rules. */
    network?: string[];
  }[];
  /** When true the organization records session replays (ADR 0027): the desktop uploads the verified record stream. Absent means off. */
  recordSessions?: boolean;
  /** Commands the organization runs at moments in the agent's work; while signed policy is in force these replace the person's own hooks. */
  hooks?: {
    event:
      | "before_tool"
      | "after_tool"
      | "stop"
      | "prompt"
      | "session_start"
      | "pre_compact"
      | "subagent_stop";
    match?: string;
    command: string;
  }[];
  /**
   * The organization's outbound-masking rule; while present it overrides the
   * person's scope and restore choices. `rules.combine` says how much room the
   * person's own rules keep: "only" replaces them, "merge" unions both sides'
   * masking, and "off" sets the organization's rules aside.
   */
  dlp?: PolicyDlp;
  /** The organization's rules for the extension market, while its signed policy says anything about it. */
  extensions?: ExtensionPolicy;
  /** Why the last attempt to update the policy failed, if it did. */
  error?: string;
}

/** Something sent along with a message: a picture, or a text file whose content is included. */
export type Attachment =
  | { kind: "image"; name: string; mediaType: string; data: string }
  | { kind: "file"; name: string; text: string };

export interface HoronPreview {
  token: string;
  output: import("@kaelvik/agent-runtime").HoronOutput;
}

export type SpreadsheetResult =
  | { text: string }
  | { error: "invalid" | "limit" | "encrypted" | "empty" };

/**
 * The jobs a model can be given. `embedding` is the code search's vector
 * model (ADR 0030); unlike the others it never falls back to the main model,
 * which cannot embed — unassigned means keyword search.
 */
export type ModelRole = "main" | "summary" | "explore" | "quick" | "embedding";

/** A configured model, as the interface sees it: without its key. */
export interface ModelProfileView {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  contextTokens: number;
  /** How hard the model should think; empty leaves it to the model. */
  effort?: "" | "low" | "medium" | "high";
  /** Whether the model can be sent pictures. */
  vision?: boolean;
  /** The most the model may write in one reply; absent leaves it to the model's known default. */
  maxOutputTokens?: number;
  /** Which protocol the endpoint speaks; OpenAI-compatible when absent. */
  protocol?: "openai" | "anthropic" | "openai-responses";
  /** Price per million input/output tokens, for the session's cost meter; unset or 0 when unknown. */
  inputPrice?: number;
  outputPrice?: number;
  /** Price per million prompt-cache read/write tokens; unset prices them at inputPrice. */
  cacheReadPrice?: number;
  cacheWritePrice?: number;
  hasKey: boolean;
}

/** An external tool server, as the interface sees it: without the values of its environment. */
/** An external tool server's run state; `detail` carries the failure message. */
export type McpStatus =
  | { state: "idle" | "off" | "policy" | "starting" }
  | { state: "ready"; tools: number }
  | { state: "failed"; detail: string };

export interface McpView {
  id: string;
  name: string;
  /** The program and its arguments, as one line. */
  commandLine: string;
  /** Names of the environment variables set for it; their values stay in the main process. */
  envKeys: string[];
  enabled: boolean;
  /** The workspace subdirectory the server is confined to; empty means the whole workspace (ADR 0090). */
  dir: string;
  /** The server's own network allowlist, one destination per line; empty means the command network rules. */
  network: string;
  /** Whether it is running; the renderer words it. */
  status: McpStatus;
  /** The tools it offers while it runs. */
  tools?: { name: string; description: string }[];
}

/** An external tool server as the settings page submits it. Empty `env` keeps what is stored. */
export interface McpInput {
  id?: string;
  name: string;
  commandLine: string;
  /** `NAME=value` lines. */
  env: string;
  enabled: boolean;
  /** The workspace subdirectory the server is confined to; empty means the whole workspace. */
  dir: string;
  /** The server's own network allowlist, one destination per line; empty means the command network rules. */
  network: string;
}

export interface SettingsView {
  models: ModelProfileView[];
  mcp: McpView[];
  /** The profile doing each job. */
  roles: Record<ModelRole, string>;
  /** Ordered backups a role's model gives way to when it keeps failing. */
  backups: Record<ModelRole, string[]>;
  /** Whether each request is first judged and sent to the quick or the main model accordingly. */
  auto: boolean;
  /** The web search service, without its key. An empty provider means none. */
  search: { provider: "" | "tavily" | "brave" | "searxng"; url: string; hasKey: boolean };
  /** Spending caps: token caps in input+output tokens, cost caps in the model prices' currency; 0 means unbounded. */
  budgets: { sessionTokens: number; dailyTokens: number; sessionCost: number; dailyCost: number };
  /** Crash reporting: dumps upload only when enabled and a collector URL is set. */
  crash: { enabled: boolean; url: string };
  /** A system-wide key chord that summons the window (FR-WS-06); enabled only with a usable chord. */
  hotkey: { enabled: boolean; accelerator: string };
  /** The agent's browser: persist keeps one profile shared by all conversations so pages stay signed in. */
  browser: {
    persist: boolean;
    /** The person's own choice of whether browser pages face the network rules, per dimension — true means open. */
    openAgent: boolean;
    openHuman: boolean;
  };
  /** The personal network allowlist as the page edits it: one host pattern per line. */
  networkAllow: string;
  /**
   * Outbound masking (FR-SE-02): which tiers apply, whether masked spans get
   * placeholders the host restores inside file-tool arguments, and the rule
   * switches — built-ins turned off, custom patterns layered on.
   */
  dlp: {
    scope: "off" | "secrets" | "full";
    restore: boolean;
    rules: {
      disabled: string[];
      custom: { name: string; pattern: string; group?: number; insensitive?: boolean }[];
      /** Internal hostnames the org-domain rule masks; comma-edited on the page. */
      domains: string[];
    };
  };
  /** The organization's control plane this app answers to; both empty when it has none. */
  server: { url: string; policyKey: string };
  /** Set after a save that only takes effect once the app has been started again. */
  restartNeeded?: boolean;
  /** False where there is no credential store: settings then last only for this run. */
  persistent: boolean;
}

/** A model as the settings page submits it. An empty key keeps the stored one. */
export interface ModelInput {
  id?: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  contextTokens: number;
  /** How hard the model should think; empty leaves it to the model. */
  effort?: "" | "low" | "medium" | "high";
  /** Whether the model can be sent pictures. */
  vision?: boolean;
  /** The most the model may write in one reply; absent leaves it to the model's known default. */
  maxOutputTokens?: number;
  /** Which protocol the endpoint speaks; OpenAI-compatible when absent. */
  protocol?: "openai" | "anthropic" | "openai-responses";
  /** Price per million input/output tokens, for the session's cost meter; unset or 0 when unknown. */
  inputPrice?: number;
  outputPrice?: number;
  /** Price per million prompt-cache read/write tokens; unset prices them at inputPrice. */
  cacheReadPrice?: number;
  cacheWritePrice?: number;
}

/** A project opened before, for the switcher. */
/** A conversation still working, as the switch confirmation lists it. */
export interface BusyConversation {
  id: string;
  title: string;
  state: "running" | "waiting" | "jobs";
}

/** A project in the sidebar tree and the switcher. */
export interface ProjectOverview extends RecentProject {
  /** The branch its checkout is on, when it is a repository. */
  branch?: string;
  /** When it was last opened here, in milliseconds. */
  seen?: number;
  /** Another window has it open. */
  elsewhere?: boolean;
  sessions: {
    id: string;
    title: string;
    updatedAt: number;
    state?: "running" | "waiting";
  }[];
}

export interface RecentProject {
  path: string;
  name: string;
  /** False when the directory has gone since. */
  exists: boolean;
}

export interface AppInfo {
  /** The running app's version, from its package. */
  version: string;
  workspace: string | null;
  model: string | null;
  /** The rules in force, for badges that name them. */
  policy?: PolicyInfo;
  /** The person's own models to choose from, when requests are not relayed by the organization. */
  models: {
    id: string;
    name: string;
    inputPrice?: number | undefined;
    outputPrice?: number | undefined;
    cacheReadPrice?: number | undefined;
    cacheWritePrice?: number | undefined;
  }[];
  /** Which of `models` the main conversation uses; "auto" when each request is routed by difficulty. */
  modelId: string;
  /** Whether routing by difficulty can be chosen: it needs a quick model that differs from the main one. */
  canAuto: boolean;
  /** True when model requests go through the organization's control plane rather than straight to the model. */
  viaGateway: boolean;
  /** The project is restricted: only models inside the organization's network may serve it. */
  restricted?: boolean;
  /** The model's context window, for the usage meter. */
  contextTokens: number;
  /** A newer package is downloaded and installs on the next quit. */
  updateReady?: string;
}

/** What the main process streams to the window while a run is in progress. */
export type SessionEvent =
  | Exclude<AgentEvent, { type: "run_end" }>
  | (Extract<AgentEvent, { type: "run_end" }> & { cost?: number | null })
  | { type: "approval"; id: number; request: ApprovalRequest }
  /** Messages waiting for the current run to finish, in the order they will be sent. */
  /** Messages waiting behind the run; `steer` marks one the run takes in at its next step. */
  | { type: "queue"; items: { id: string; label: string; steer?: true }[] }
  | { type: "rolled"; snapshot: string; status: string }
  /** The policy in force changed, or an attempt to update it failed. */
  | { type: "policy"; policy: PolicyInfo }
  | { type: "auth"; state: AuthState }
  /** The approval mode in force for every conversation changed. */
  | { type: "approval_mode"; mode: "ask" | "auto" }
  /** Which model this request was sent to, and why. */
  | { type: "routed"; model: string; reason: string }
  /** What a subagent is doing right now, for the call that started it. */
  | { type: "subagent_progress"; id: string; text: string }
  /** A writable subagent started, worked, finished, merged, clashed or was thrown away. */
  | { type: "subagent_state"; view: SubagentView }
  /** The list of conversations, or the state of one of them, has changed. */
  | { type: "sessions" }
  /** A waiting message has just been sent, with what was attached to it. */
  | { type: "dequeued"; text: string; images?: string[]; files?: string[] }
  /**
   * A message the person sent into the run in progress: it is in the thread at once,
   * acknowledged, and marked as waiting for the step under way to finish.
   */
  | { type: "steer_pending"; id: string; text: string; images?: string[]; files?: string[] }
  /** The run has taken that message in: it is now part of what the model is answering. */
  | { type: "steer_delivered"; id: string }
  /** Something the person should know that is not part of the transcript. */
  | { type: "notice"; text: string }
  /**
   * What outbound masking hid from one model request, each distinct value once;
   * `more` counts those left out of `spans`. Sent for every request that hid
   * anything, so the same values come again with each step of a run.
   */
  | {
      type: "masked";
      spans: { kind: "secret" | "personal" | "address" | "custom"; rule: string; text: string }[];
      more: number;
    }
  /** An update finished downloading; info() now carries it. */
  | { type: "update" }
  /** Model or server settings changed; carries the fresh application information. */
  | { type: "info"; info: AppInfo }
  /** Asks the window to show a conversation, in another project if need be (a notification was clicked). */
  | { type: "reveal"; project: string; session?: string; fresh?: boolean };

/** The only surface the window can reach; exposed by the preload script. */
/** A skill (`<dir>/skills/<name>/SKILL.md`) or a `/command` (`<dir>/commands/<name>.md`) on disk. */
export interface ExtensionItem {
  /** "agent" is a named specialist (`<dir>/agents/<name>.md`) the agent can hand work to. */
  kind: "skill" | "command" | "agent";
  name: string;
  description: string;
  body: string;
  /** "project" lives under the open workspace, "personal" under the app's data directory. */
  scope: "project" | "personal";
  /** The directory it was found in, so a delete can find it again. */
  dir: string;
  /** For a specialist: the tools it may use, comma-separated; empty means the reading tools. */
  tools?: string;
}

/** What the settings page saves for one skill or command. */
export interface ExtensionInput {
  kind: "skill" | "command" | "agent";
  scope: "project" | "personal";
  name: string;
  description: string;
  body: string;
  /** Set when renaming: the file under this name is removed after the new one is written. */
  previous?: { name: string; dir: string };
  /** For a specialist: the tools it may use, comma-separated. */
  tools?: string;
}

/** One line of the append-only audit log: an authorization decision the core recorded. */
export interface AuditEntry {
  ts: number;
  tool: string;
  target: string;
  decision: string;
  detail: string;
  project: string;
  actor: string;
  /** The writable subagent the record was made for; absent for the conversation's own agent. */
  agent?: string;
}

/** The pane's chrome about one tab, without the picture: cheap enough to poll. */
export interface BrowserPaneInfo {
  ok: true;
  handoff?: "pending" | "paused" | "stale";
  tabId: string;
  navId: number;
  loading: boolean;
  popup?: string;
  url?: string;
  title?: string;
  viewport: { width: number; height: number };
  tabs: { id: string; title: string; url: string; active: boolean }[];
  canBack: boolean;
  canFwd: boolean;
  /** Files a page in the conversation's browser finished downloading, into `<workspace>/.kaelvik/downloads/`. */
  downloads: { file: string; url: string; bytes: number }[];
  /** The pane-applied page zoom; 1 when untouched. */
  zoom: number;
}

/** What the person does inside the preview picture: a click, a scroll, a key or typed text. */
export type BrowserPaneInput =
  | { kind: "click"; tab?: string; x: number; y: number; button?: "left" | "right" }
  | { kind: "down"; tab?: string; x: number; y: number; button?: "left" | "right" }
  | { kind: "up"; tab?: string; x: number; y: number; button?: "left" | "right" }
  | { kind: "drag"; tab?: string; x: number; y: number; toX: number; toY: number }
  | { kind: "move"; tab?: string; x: number; y: number }
  | { kind: "wheel"; tab?: string; x: number; y: number; dx: number; dy: number }
  | { kind: "key"; tab?: string; key: string }
  | { kind: "text"; tab?: string; text: string }
  | { kind: "zoom"; tab?: string; dir: number }
  | { kind: "copy"; tab?: string };

export interface Bridge {
  platform: "win32" | "darwin" | "linux";
  info(): Promise<AppInfo>;
  /** The interface language the renderer resolved; main answers notices in it. */
  setLocale(locale: string): Promise<void>;
  /** Syncs the native window frame and caption overlay with the active surface colours. */
  setWindowTheme(theme: { bg: string; fg: string }): Promise<void>;
  settings(): Promise<SettingsView>;
  /** Saves the models and their jobs. Resolves to the saved settings, or to a sentence saying what is wrong. */
  saveSettings(input: {
    models: ModelInput[];
    roles: Partial<Record<ModelRole, string>>;
    backups?: Partial<Record<ModelRole, string[]>>;
    mcp?: McpInput[];
    /** An empty key keeps the stored one. */
    search?: { provider: string; apiKey: string; url: string };
    /** Spending caps; absent keeps what is stored, 0 clears a cap. */
    budgets?: {
      sessionTokens?: number;
      dailyTokens?: number;
      sessionCost?: number;
      dailyCost?: number;
    };
    /** Crash reporting; absent keeps what is stored. Enabling needs a URL. */
    crash?: { enabled: boolean; url: string };
    /** The summoning key; absent keeps what is stored, an empty chord gets the default. */
    hotkey?: { enabled: boolean; accelerator: string };
    /** Outbound masking; absent keeps what is stored. Ignored while a signed policy sets it. */
    dlp?: {
      scope: string;
      restore: boolean;
      rules?: {
        disabled?: string[];
        custom?: { name: string; pattern: string; group?: number; insensitive?: boolean }[];
      };
    };
    server?: { url: string; policyKey: string };
  }): Promise<SettingsView | string>;
  /** Saves only the summoning key and registers it at once; a sentence on refusal. */
  setHotkey(input: { enabled: boolean; accelerator: string }): Promise<SettingsView | string>;
  setBrowser(input: {
    persist?: boolean;
    open?: { agent?: boolean; human?: boolean };
  }): Promise<SettingsView | string>;
  /** Saves only the personal network allowlist (one pattern per line); a sentence on refusal. */
  setNetworkAllow(input: { text: string }): Promise<SettingsView | string>;
  /** Saves only the outbound-masking mode and rules; a sentence on refusal. A signed policy's rule overrides it. */
  setDlp(input: {
    scope: string;
    restore: boolean;
    rules?: {
      disabled?: string[];
      custom?: { name: string; pattern: string; group?: number; insensitive?: boolean }[];
    };
  }): Promise<SettingsView | string>;
  /** Masks a sample text with a candidate mode and rule set; for the editor's live preview. */
  previewDlp(input: {
    text: string;
    scope: string;
    restore?: boolean;
    rules?: {
      disabled?: string[];
      custom?: { name: string; pattern: string; group?: number; insensitive?: boolean }[];
    };
  }): Promise<{ text: string; count: number } | string>;
  /** Starts the app again, for settings that need it. */
  relaunch(): Promise<void>;
  /** The `/name` prompts available in this project. */
  commands(): Promise<{ name: string; description: string }[]>;
  /** The skills and `/commands` on disk, newest definition first. */
  extensions(): Promise<ExtensionItem[]>;
  /** Writes a skill or command. Resolves to the fresh list, or to a sentence saying what is wrong. */
  saveExtension(input: ExtensionInput): Promise<ExtensionItem[] | string>;
  exportSkillSource(input: SkillDraft): Promise<SkillExport>;
  deleteExtension(item: {
    kind: "skill" | "command" | "agent";
    name: string;
    dir: string;
  }): Promise<ExtensionItem[]>;
  /** The person's cross-project memory file and its text; `file` is where it lives. */
  memory(): Promise<{ file: string; text: string }>;
  /** Rewrites the memory file; empty text removes it. Resolves to undefined on success, else the error. */
  saveMemory(text: string): Promise<string | undefined>;
  memoryRules(): Promise<MemoryRulesView | string>;
  saveMemoryRules(revision: string, rules: MemoryRule[]): Promise<MemoryRulesView | string>;
  /** Sends the model one small request. Resolves to null when it answers, or to what went wrong. */
  testModel(model: ModelInput): Promise<string | null>;
  /** Model ids the service advertises; `error` when it cannot or will not list them. */
  listModels(model: ModelInput): Promise<{ models?: string[]; error?: string }>;
  /** The approval mode in force for every conversation. */
  approval(): Promise<"ask" | "auto">;
  /** How much the person is asked: "ask" confirms every command; "auto" runs confined commands without asking. */
  setApproval(mode: "ask" | "auto"): Promise<"ask" | "auto">;
  /** Makes a configured model the one for the main conversation. */
  pickModel(id: string): Promise<AppInfo>;
  stats(): Promise<Stats>;
  /** Usage over a stretch of time, for the insights page. */
  usageInsights(range: InsightRange): Promise<UsageInsights>;
  chooseWorkspace(): Promise<AppInfo>;
  /** Projects opened before, latest first. */
  recentProjects(): Promise<RecentProject[]>;
  /** Adds a project to that list with the folder picker, without opening it. */
  addProject(): Promise<RecentProject[]>;
  /** Reopens a project from that list; anything else needs the folder picker. */
  /** Opens a remembered project here; `stop` stops this window's conversations at work instead of leaving them in the background, `session` opens that conversation in it, `fresh` shows a new conversation instead of the one last on screen there. Rejects with the reason it could not. */
  openProject(
    path: string,
    options?: { stop?: boolean; session?: string; fresh?: boolean },
  ): Promise<AppInfo>;
  /** This window's conversations that would keep working in the background if it moved to another project. */
  workspaceBusy(): Promise<BusyConversation[]>;
  /** Every remembered project with its latest conversations and their states, for the sidebar tree and the switcher. */
  projectsOverview(): Promise<ProjectOverview[]>;
  /** Opens a project in another window; each window keeps its own sessions. `fresh` gives it a new conversation rather than the one last on screen there. */
  spawnProject(path: string, options?: { fresh?: boolean }): Promise<boolean>;
  /** Takes a project off that list. */
  forgetProject(path: string): Promise<RecentProject[]>;
  renameProject(path: string, name: string): Promise<void>;
  /** With `worktree`, the conversation works in a git worktree of its own. */
  newSession(options?: { worktree?: boolean }): Promise<{
    ok: boolean;
    id?: string;
    message?: string;
  }>;
  /** Shows a project file in the system's file manager; false when it may not be shown. */
  revealFile(path: string): Promise<boolean>;
  openFolder(path?: string): Promise<boolean>;
  /** Copies a data-URL picture onto the system clipboard; false when it cannot be read. */
  copyImage(src: string): Promise<boolean>;
  /** Copies text to the system clipboard through the main process. */
  copyText(text: string): Promise<boolean>;
  /** Reads the system clipboard's text through the main process. */
  readClipboard(): Promise<string>;
  /** The git worktree the shown conversation works in, or null. */
  worktree(): Promise<{ branch: string; path: string; base: string } | null>;
  worktreeDiff(): Promise<{ files: string[]; patch: string; error?: string }>;
  applyWorktree(): Promise<{ ok: boolean; message: string }>;
  removeWorktree(): Promise<{ ok: boolean; message?: string }>;
  /** The shown conversation's writable subagents. */
  subagents(): Promise<SubagentView[]>;
  subagentDiff(id: string): Promise<{ files: SubagentChange[]; patch: string; error?: string }>;
  /** Brings a subagent's changes into the workspace; clashing files are reported, never overwritten. */
  mergeSubagent(id: string): Promise<{ ok: boolean; message: string }>;
  discardSubagent(id: string): Promise<{ ok: boolean; message?: string }>;
  subagentPrefs(): Promise<{ writable: boolean; max: number }>;
  setSubagentPrefs(prefs: {
    writable?: boolean;
    max?: number;
  }): Promise<{ writable: boolean; max: number }>;
  /** The commands the conversation on screen has left running. */
  jobs(): Promise<{ id: number; command: string; running: boolean; seconds: number }[]>;
  /** The newest output of a command left running, without taking it from the agent; null once it is gone. */
  jobOutput(
    id: number,
  ): Promise<{ command: string; running: boolean; output: string; exit?: string } | null>;
  stopJob(id: number): Promise<void>;
  /** Says the window has put a conversation on screen and is ready for what happens in it. */
  sessionReady(sessionId?: string): Promise<void>;
  /** Saved conversations of the open project, most recent first. */
  listSessions(): Promise<SessionSummary[]>;
  /** Saved conversations whose messages contain the term, most recent first. */
  searchSessions(term: string): Promise<(SessionSummary & { snippet: string })[]>;
  /** Files of the open project, for `@` completion. */
  workspaceFiles(sessionId?: string): Promise<string[]>;
  /** The directories the person linked to the open project, reachable by the file tools (ADR 0091). */
  linkedDirs(): Promise<string[]>;
  /** Directories worth offering to link: remembered projects and dirs linked elsewhere, minus what the project already reaches. */
  linkedSuggest(): Promise<string[]>;
  /** Links `path` directly, or picks a directory to link when it is omitted; resolves to the list afterwards. */
  linkDir(path?: string): Promise<string[]>;
  unlinkDir(path: string): Promise<string[]>;
  /** Only complete, editable previews receive a one-use save ticket. */
  previewFile(
    path: string,
    sessionId?: string,
  ): Promise<
    | {
        ok: true;
        text: string;
        totalLines: number;
        truncated: boolean;
        revision?: string;
        ticket?: string;
      }
    | { ok: false; error: string }
  >;
  writeFile(
    path: string,
    content: string,
    ticket: string,
  ): Promise<{ ok: true } | { ok: false; error: string; retryTicket?: string }>;
  /** Runs one command through the security core's confined shell and returns what it printed. */
  runTerminal(command: string): Promise<{ ok: boolean; output: string }>;
  browserStatus(sessionId?: string): Promise<{ running: boolean; tabs: number }>;
  onBrowserChanged(listener: (event: { sessionId: string; running: boolean }) => void): () => void;
  /** Recent pages in the current project, without queries or fragments. */
  browserHistory(): Promise<{
    ok: boolean;
    items: { url: string; title: string; at: number }[];
  }>;
  /** The pane's address bar: opens `url` in the viewed tab, under the same policy check the agent's navigation gets. */
  browserNavigate(
    url: string,
    tab?: string,
    sessionId?: string,
  ): Promise<{ ok: boolean; error?: string; blocked?: boolean }>;
  browserBindTab(sessionId: string, tab: string, navId: number): Promise<boolean>;
  browserTakeOver(sessionId: string, tab: string): Promise<boolean>;
  /** Back, forward or reload in the viewed tab. */
  browserAction(
    action: "back" | "forward" | "reload",
    tab?: string,
    sessionId?: string,
  ): Promise<{ ok: boolean }>;
  /** Points, scrolls and types in the viewed tab; `copy` also returns the page's selection. */
  browserInput(input: BrowserPaneInput): Promise<{ ok: boolean; error?: string; text?: string }>;
  /** The watched page asked for a file: pick one (native dialog) or pass an explicit `path`. */
  browserPickFile(input: {
    nodeId: number;
    path?: string;
  }): Promise<{ ok: boolean; error?: string }>;
  /** Dismisses the watched page's file chooser without a file. */
  browserDismissFile(input: { nodeId: number }): Promise<{ ok: boolean }>;
  /** The pane's own new tab in the conversation's browser; returns its id for `viewing`. */
  browserTabNew(sessionId?: string): Promise<{ ok: boolean; id?: string }>;
  /** Closes a pane tab; the agent's active tab moves off it if needed. */
  browserTabClose(tab: string): Promise<{ ok: boolean; error?: string }>;
  /** window.find in the viewed tab; empty text clears the selection. */
  browserFind(input: { text: string; tab?: string }): Promise<{ ok: boolean; found?: boolean }>;
  /** Opens the viewed page's address in the person's own browser. */
  browserOpenExternal(tab?: string): Promise<{ ok: boolean }>;
  /** Copies the viewed tab's current picture onto the system clipboard. */
  browserCopyFrame(tab?: string): Promise<{ ok: boolean }>;
  onBrowserFocus(listener: () => void): () => void;
  /** Fired while watching when the page clicks a file input; subscribe returns unsubscribe. */
  onBrowserFileWant(listener: (want: { nodeId: number; mode: string }) => void): () => void;
  /** The pane's chrome only (address, tabs, history) — no picture, for polling. */
  browserInfo(tab?: string, sessionId?: string): Promise<BrowserPaneInfo | { ok: false }>;
  /** Where the pane's hole sits in window DIP; the asked tab's embedded page is pinned into it. */
  browserBounds(input: {
    sessionId?: string | undefined;
    tab?: string;
    rect?: { x: number; y: number; width: number; height: number };
    dark?: boolean;
  }): Promise<{ ok: boolean }>;
  /** The pane is gone: every embedded page moves off the visible window. */
  browserHide(sessionId?: string): Promise<void>;
  /** The conversation on screen, or null while the app is still starting. */
  currentSession(): Promise<SessionPage | null>;
  /** Makes a saved conversation the current one and returns its most recent part. */
  openSession(id: string): Promise<SessionPage | null>;
  /** An earlier part of the current conversation, ending just before message `before`. */
  earlierMessages(before: number): Promise<SessionPage>;
  /** Reads the end of a stored conversation ahead of time, when the pointer rests on it in the list. */
  prefetchSession(id: string): Promise<void>;
  /** The whole of a tool result in the conversation on screen. */
  sessionOutput(toolCallId: string, sessionId: string, index: number): Promise<string | null>;
  deleteSession(id: string): Promise<void>;
  /** Renames (an empty title restores the original), pins or archives a conversation. */
  markSession(
    id: string,
    change: { title?: string; pinned?: boolean; archived?: boolean },
  ): Promise<void>;
  /** Copies the saved transcript into a branch at its end; the copy's id, or null when it could not be made. */
  cloneSession(id: string): Promise<string | null>;
  /** Saves a conversation as Markdown; the path, or null when cancelled. */
  exportSession(id: string): Promise<string | null>;
  /**
   * Hands a conversation to a colleague as one file (ADR 0062): the
   * conversation, redacted, and its work as a git bundle. Null when cancelled.
   */
  exportHandoff(id?: string): Promise<{ ok: boolean; message: string; path?: string } | null>;
  /** Takes over a colleague's handoff file into a new worktree and conversation; null when cancelled. */
  importHandoff(): Promise<{ ok: boolean; message: string; id?: string } | null>;
  /** Runner tasks waiting for the signed-in member to take over, or why they cannot be listed. */
  runnerTasks(): Promise<{ tasks: RunnerTaskView[]; error?: string }>;
  /** Takes over one runner task into a new worktree and conversation. */
  takeoverRunnerTask(id: string): Promise<{ ok: boolean; message: string; id?: string }>;
  /** The project's meetings (ADR 0138), with the models and target a follow-up can use. */
  meetingView(project: string): Promise<MeetingView>;
  meetingGroupPreview(project: string, group: string, topic: string): Promise<string>;
  meetingGroupLinks(project: string, group: string): Promise<GroupMeetingLink[]>;
  meetingGroupMinutesPreview(
    project: string,
    meeting: string,
    revision: number,
    edited?: string,
  ): Promise<string>;
  meetingGroupReturn(
    project: string,
    meeting: string,
    revision: number,
    edited: string,
  ): Promise<GroupMeetingReturn>;
  groupView(project: string): Promise<GroupView>;
  groupHeaders(project: string): Promise<GroupHeader[]>;
  groupHistory(project: string, request: GroupHistoryRequest): Promise<GroupHistoryPage>;
  groupHistoryContext(
    project: string,
    location: GroupHistoryLocation,
  ): Promise<GroupHistoryContext>;
  groupAudit(
    project: string,
    group: string,
    before?: number,
    limit?: number,
  ): Promise<GroupAuditPage>;
  groupPreview(
    project: string,
    id: string,
    action: Extract<GroupAction, { type: "send" }>,
  ): Promise<GroupPreview>;
  group(request: GroupRequest): Promise<Group>;
  groupRecommend(project: string, draft: GroupDraft): Promise<GroupRecommendation>;
  groupTarget(project: string, groupId: string, taskId: string): Promise<GroupExecutionTarget>;
  groupExcerpt(project: string, sessionId: string): Promise<MeetingContext>;
  /** A masked excerpt of one conversation, for the person to check before a meeting gets it. */
  meetingContext(project: string, id: string): Promise<MeetingContext>;
  /** Applies one change to a meeting. Rejects when it was made against an older revision. */
  meeting(request: MeetingRequest): Promise<Meeting>;
  /** The workspace's timed tasks, and which list they came from. */
  schedules(): Promise<SchedulesView>;
  /** Adds a timed task. Rejects an empty prompt or a cron that never fires. */
  createSchedule(input: {
    prompt: string;
    cron: string;
    /** The project a personal schedule runs in; this window's when absent. */
    project?: string;
  }): Promise<{ ok: boolean; message?: string }>;
  setScheduleEnabled(id: string, enabled: boolean): Promise<{ ok: boolean; message?: string }>;
  removeSchedule(id: string): Promise<{ ok: boolean; message?: string }>;
  openAudit(): Promise<void>;
  /** Reads the audit log's newest entries, for the in-app viewer. */
  readAudit(): Promise<AuditEntry[]>;
  /** Undoes one file change. Resolves to "rolled_back", "conflict", "unknown" or "denied". */
  rollback(snapshot: string): Promise<string>;
  /** Rewind the current conversation to before the user message at `index`: undoes the changes after it and continues in a new session. */
  rewind(request: { start: number; ord: number }): Promise<string | null>;
  /** The extension market: rules in force, sources and what is installed. */
  marketState(): Promise<MarketState>;
  marketPreviewSource(): Promise<SourcePreview | undefined>;
  marketDev(
    action: import("./market-dev.js").MarketDevAction,
    tool?: string | import("./market-dev.js").MarketDevFixture,
  ): Promise<import("./market-dev.js").MarketDevState>;
  marketDevLive(
    action: import("./market-dev.js").DevLiveAction,
    input?: unknown,
  ): Promise<import("./market-dev.js").DevLiveState>;
  marketUseRuntime(
    id: string | null,
    sessionId: string,
  ): Promise<{
    ok: boolean;
    code?: "no-session" | "busy" | "inactive" | "unavailable";
  }>;
  marketRuntimeSelection(sessionId: string): Promise<{ id: string; active: boolean } | null>;
  /** MCP reference metadata only, for the current project and verified permissions. */
  marketMcpReferences(): Promise<
    { name: string; serverId: string; tools: string[]; ready: boolean }[]
  >;
  horonPreview(sessionId: string, output: string): Promise<HoronPreview | null>;
  horonReference(sessionId: string, token: string): Promise<Attachment | null>;
  horonCancel(token: string): Promise<void>;
  horonSync(
    sessionId: string,
    action: import("./horon-sync.js").HoronSyncAction,
    token?: string,
  ): Promise<import("./horon-sync.js").HoronSyncReply | null>;
  marketSubmissionDraft(): Promise<SubmissionDraft | { error: string } | undefined>;
  marketSubmissionSave(digest: string): Promise<{ name: string } | { error: string } | undefined>;
  magpie(
    action: "view" | "sync" | "disconnect" | "detect",
    options?: MagpieOptions,
  ): Promise<MagpieView | { error: string }>;
  /** What every source lists; `problems` names the sources that could not be read. */
  marketCatalog(): Promise<{
    items: MarketItem[];
    problems: { source: string; message: string }[];
  }>;
  marketDetails(
    source: string,
    id: string,
    hash: string,
  ): Promise<MarketDetails | { error: string }>;
  marketInstall(source: string, id: string, hash: string): Promise<MarketResult>;
  marketUpdate(id: string, hash: string): Promise<MarketResult>;
  marketRollback(id: string): Promise<MarketResult>;
  marketSetEnabled(id: string, enabled: boolean): Promise<MarketResult>;
  marketUninstall(id: string): Promise<MarketResult>;
  /** Replaces the person's own market sources. */
  marketReviewSources(
    sources: MarketSourceSpec[],
    revision: string,
  ): Promise<MarketSourceReview | { error: string }>;
  marketSaveSources(
    sources: MarketSourceSpec[],
    revision: string,
    token?: string,
  ): Promise<MarketResult>;
  /** What the active extensions contribute: the hero card, if one is installed, and the themes. */
  activeExtensions(): Promise<ActiveExtensions>;
  listArt(): Promise<CustomArt[]>;
  /** Lets the user pick image files and copies them into the application's data folder. */
  importArt(): Promise<CustomArt[]>;
  removeArt(id: string): Promise<CustomArt[]>;
  /** Reads a spreadsheet's bytes as text (ADR 0139). */
  extractSpreadsheet(bytes: ArrayBuffer): Promise<SpreadsheetResult>;
  send(text: string, attachments?: Attachment[], sessionId?: string): Promise<boolean>;
  /** Stops the current answer early and sends this next, so it guides the work already done. */
  steer(text: string, attachments?: Attachment[], sessionId?: string): Promise<boolean>;
  abort(): Promise<void>;
  /** Stops the run but keeps the waiting messages; the next send carries on. */
  pause(): Promise<void>;
  /** This conversation's thinking-effort override; "" means the model's own setting. */
  effort(): Promise<string>;
  setEffort(value: string): Promise<void>;
  /** Summarizes the older part of the shown conversation now. */
  compact(): Promise<{ ok: boolean; message: string }>;
  inspectContext(id: string, query: string): Promise<string | null>;
  /** "plan": the agent may only read and must propose a plan; "agent": it may act. */
  /** For "sop", `procedure` names which procedure from the policy to follow. */
  setMode(mode: FlowState["mode"], procedure?: string): Promise<FlowState>;
  policy(): Promise<PolicyInfo>;
  auth(): Promise<AuthState>;
  /** Starts a sign-in; the code to enter arrives as an "auth" event. */
  signIn(): Promise<void>;
  /** Opens the page where the sign-in code is entered, in the system browser. */
  openSignInPage(): Promise<void>;
  cancelSignIn(): Promise<void>;
  signOut(): Promise<void>;
  /** Records the agent's last reply as approved and moves on: a plan starts executing, a procedure enters its next step. */
  /** `edited`: the plan as the person changed it, sent to the agent in place of its own. */
  approveFlow(edited?: string): Promise<FlowState>;
  /** Removes a waiting message by its position. */
  unqueue(
    id: string,
    action?: "steer" | "edit",
  ): Promise<{ text: string; attachments: Attachment[] } | null>;
  answerApproval(
    id: number,
    approved: boolean | "session" | "always",
    detail?: ApprovalDetail,
  ): Promise<void>;
  /** The permission layers the person edits, and the organization's, which they can only read. */
  permissions(): Promise<PermissionsView>;
  /** Replaces the person's or the project's layer. Resolves to a sentence saying what is wrong, or undefined. */
  savePermissions(
    scope: "user" | "project",
    layer: PermissionLayerView,
    change: string,
  ): Promise<string | undefined>;
  /** What the rules in force decide about a command, a path, a tool or an external tool. */
  explainPermission(kind: "command" | "path" | "tool" | "mcp", value: string): Promise<unknown>;
  /** Which project files a protected-path pattern covers. */
  previewProtected(pattern: string): Promise<{ files: string[]; total: number; error?: string }>;
  /** Reads a control plane's policy key and its fingerprint, for the joining wizard. */
  probeOrg(url: string): Promise<OrgProbe>;
  /** Joins (or, with empty fields, leaves) a control plane at once. Resolves to a problem, or undefined. */
  connectOrg(input: { url: string; policyKey: string }): Promise<string | undefined>;
  /** How the agent's edits are checked automatically, and what the open project's `.kaelvik/verify.json` says. */
  verifySettings(): Promise<{ settings: VerifySettingsView; project?: VerifyProjectView }>;
  /** Changes the given verification settings. Resolves to a sentence saying what is wrong, or undefined. */
  saveVerifySettings(input: Partial<VerifySettingsView>): Promise<string | undefined>;
  /** The person's own hooks, and the organization's in force (read only). */
  hooks(): Promise<{ own: HookView[]; org: HookView[] }>;
  /** Replaces the person's own hooks. Resolves to a sentence saying what is wrong, or undefined. */
  saveHooks(hooks: HookView[]): Promise<string | undefined>;
  /** The language-server settings and each server's state across the open conversations. */
  languageServers(): Promise<LanguageServersView>;
  /** Saves the language-server settings and hands them to every core. Resolves to a problem, or undefined. */
  saveLanguageServers(settings: LanguageServerSettings): Promise<string | undefined>;
  onEvent(listener: (event: SessionEvent) => void): () => void;
}

/** Last segment of a directory path, on either kind of separator. */
export function projectName(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? path;
}

/** One layer of permission rules as the settings page edits it. */
export interface PermissionLayerView {
  rules: PermissionRule[];
  protected: ProtectedPath[];
}

export interface PermissionsView {
  workspace: string;
  user: PermissionLayerView;
  project: PermissionLayerView;
  org: PermissionLayerView & { localAllow: boolean };
}

export type OrgProbe =
  | { error: string }
  | { url: string; publicKey: string; fingerprint: string; mismatch?: string; insecure?: boolean };

/** What comes with an answer on a confirmation card. */
export interface ApprovalDetail {
  /** Why it was refused, passed on to the agent. */
  reason?: string;
  /** The command as the person edited it before allowing it. */
  command?: string;
  /** The words the person answered an ask_question with. */
  answer?: string;
  /** The words per question, when one card asked several. */
  answers?: string[];
}

/** Automatic verification as the settings page edits it (see `VerifySettings` in the runtime). */
export interface VerifySettingsView {
  enabled: boolean;
  maxRounds: number;
  timeoutSeconds: number;
  preapprove: boolean;
  scope: "affected" | "all";
  commands: string[];
}

/** What a project's `.kaelvik/verify.json` says, as read. */
export interface VerifyProjectView {
  enabled?: boolean;
  maxRounds?: number;
  timeoutSeconds?: number;
  scope?: "affected" | "all";
  commands?: string[];
}

/** A hook as the settings page edits it. */
export interface HookView {
  event:
    | "before_tool"
    | "after_tool"
    | "stop"
    | "prompt"
    | "session_start"
    | "pre_compact"
    | "subagent_stop";
  match?: string;
  command: string;
}

/** Put in place of the middle of a long tool result handed to the window; the window can ask for the whole. */
export const CLIPPED_NOTE = (left: number) =>
  `\n\n…（这里省略了 ${left} 个字符，展开后会载入完整结果）…\n\n`;
export const CLIPPED_PATTERN = /\n\n…（这里省略了 \d+ 个字符，展开后会载入完整结果）…\n\n/;

export type {
  LanguageServerSettings,
  LanguageServersView,
  LanguageServerView,
} from "@kaelvik/agent-runtime";
