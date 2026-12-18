import type {
  CoreGateway,
  DelegateHost,
  LanguageServerSettings,
  SubagentTrees,
} from "@kaelvik/agent-runtime";
import type { Message, ModelClient, ToolGateway } from "@kaelvik/engine";
import type {
  AppInfo,
  Attachment,
  FlowState,
  PolicyInfo,
  SessionEvent,
  SettingsView,
  Stats,
} from "../shared.js";
import type { Account } from "./account.js";
import type { Conversation, Queued, WindowContext } from "./context.js";
import type { LinkedDirs } from "./linked.js";
import type { PermissionStore } from "./permissions.js";
import type { PolicySync } from "./policy-sync.js";
import type { Schedules } from "./schedules.js";
import type { SessionMarks } from "./session-marks.js";
import type { StoredSession } from "./sessions.js";
import type { ModelProfile, SettingsStore } from "./settings.js";
import type { SubagentPrefsStore } from "./subagent-prefs.js";
import type { UsageLedger } from "./usage-ledger.js";
import type { VerifyStore } from "./verify-settings.js";
import type { Worktree, Worktrees } from "./worktrees.js";

/** The models the signed-in organization offers for this project. */
export interface OrgModel {
  model: string;
  contextTokens: number;
  models: { id: string; name: string; inputPrice: number; outputPrice: number }[];
}

/**
 * The application services the IPC domain modules reach. index.ts builds one
 * after `userData` is final; mutable scalars it owns are passed as getters so a
 * module always sees the current value.
 */
export interface Host {
  // Stores and live state (constructed once).
  account: Account;
  settings: SettingsStore;
  marks: SessionMarks;
  live: Map<string, Conversation>;
  worktrees: Worktrees;
  subagentTrees: SubagentTrees;
  subagentPrefs: SubagentPrefsStore;
  scheduleStore: Schedules;
  verifyStore: VerifyStore;
  permissions: PermissionStore;
  linked: LinkedDirs;
  usageLedger: UsageLedger;
  policySync: PolicySync;
  /** The policy key the build or launch fixed; an organization whose key differs cannot be connected. */
  presetPolicyKey: string;
  languageServersFile: string;
  /** The control plane address/key at launch; a settings save that changes either needs a restart. */
  serverAtStart: { url: string; policyKey: string };
  /** The crash endpoint in force; a changed one takes effect on restart. */
  crashUrlAtStart: () => string;
  /** Applies the stored upload toggle to the running crash reporter after a save. */
  applyCrashUploads: () => void;
  /** (Re)registers the summoning key after a save. */
  applyHotkey: () => void;
  /** Closes the shared agent browser — when profile persistence is turned off. */
  resetAgentBrowser: () => void;
  memoryFile(): string;
  /** The person's cross-project memory file, outside every workspace. */
  userMemoryPath(): string;
  // Mutable scalars index.ts owns.
  storing(): boolean;
  policy(): PolicyInfo;
  approval(): "auto" | "ask";
  setApproval(mode: "auto" | "ask"): void;
  orgModel(): OrgModel | undefined;
  gatewayChoice(): string | undefined;
  setGatewayChoice(id: string): void;
  /** Confirmations the window is waiting on an answer for, by id. */
  approvals: Map<
    number,
    (
      approved: boolean | "session" | "always",
      detail?: {
        reason?: string | undefined;
        command?: string | undefined;
        answer?: string | undefined;
        answers?: string[] | undefined;
      },
    ) => void
  >;
  languageServers(): Promise<LanguageServerSettings>;
  setLanguageServers(next: Promise<LanguageServerSettings>): void;
  // Functions index.ts owns.
  info(): AppInfo;
  stats(): Promise<Stats>;
  settingsView(): SettingsView;
  openWorkspace(
    path: string,
    options?: { stop?: boolean; session?: string; fresh?: boolean },
  ): Promise<void>;
  focus(here: WindowContext): void;
  openWindow(path: string, fresh?: boolean): Promise<void>;
  serially<T>(task: () => Promise<T>): Promise<T>;
  atStake(here: WindowContext): Conversation[];
  busy(c: Conversation): Promise<boolean>;
  send(c: Conversation, text: string, attachments?: Attachment[]): Promise<void>;
  tell(c: Conversation, event: SessionEvent): void;
  applyFlow(c: Conversation): Promise<void>;
  flowState(c?: Conversation): FlowState;
  queuedLabel(item: Queued): { id: string; label: string; steer?: true };
  shownAttachments(attachments: readonly Attachment[]): { images?: string[]; files?: string[] };
  clearQueue(c: Conversation): void;
  leave(): Promise<void>;
  createConversation(
    from?: StoredSession,
    own?: Worktree,
    older?: { count: number; read: (c: Conversation) => Promise<Message[]> },
    project?: string,
  ): Promise<Conversation>;
  saveConversation(
    c: Conversation,
    session: StoredSession,
    history: readonly Message[],
  ): Promise<boolean>;
  readConversation(
    core: CoreGateway,
    id: string,
    until?: number,
    wanted?: () => boolean,
    piece?: number,
    expected?: { total: number; revision: number },
  ): Promise<StoredSession | undefined>;
  deleteConversation(id: unknown): Promise<void>;
  rememberSession(id: string | undefined): void;
  retire(c: Conversation, keepBrowser?: boolean): Promise<void>;
  delegateHost(
    c: Conversation,
    wrap?: (gateway: ToolGateway, root: string) => ToolGateway,
  ): DelegateHost;
  syncMcp(): Promise<void>;
  /** The project's own core, started and unlocked the first time it is wanted — windowless work uses it too. */
  projectCore(path: string): Promise<CoreGateway>;
  /** Starts the external servers a project declares, the way opening it in a window would. */
  syncMcpProject(path: string): Promise<void>;
  writeServer(input: { url: string; policyKey: string }): string | undefined;
  readServer(): { url: string; policyKey: string };
  keyFingerprint(hex: string): string;
  clientFor(
    profile: Pick<
      ModelProfile,
      "baseUrl" | "model" | "apiKey" | "effort" | "protocol" | "maxOutputTokens" | "vision"
    >,
  ): ModelClient;
  extensionDirs(kind: "skills" | "commands" | "agents"): { path: string; source: string }[];
  cores(): CoreGateway[];
  refreshGateway(): Promise<void>;
  refreshGit(): Promise<void>;
  syncPolicy(source: "cache" | "server"): Promise<void>;
  uploadAudit(): void;
  spreadRules(note: string): Promise<void>;
  spreadNetworkAllowance(): Promise<void>;
  giveLanguageServers(core: CoreGateway): Promise<void>;
  summaryModel(): ModelClient | undefined;
  model(): ModelClient | undefined;
  contextWindow(): number;
}
