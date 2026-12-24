import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { stat as fsStat, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as setTimeoutPromise } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  type ApprovalAnswer,
  type ApprovalRequest,
  CoreGateway,
  closeCodeIndexes,
  coreConfig,
  createSubagentVerifier,
  type DelegateHost,
  indexKeyFrom,
  loadConventions,
  loadLanguageServers,
  MAX_CONVENTIONS,
  replayedTools,
  SubagentTrees,
  type SubagentView,
} from "@kaelvik/agent-runtime";
import { addUsage, emptyUsage, type Message, type ToolGateway } from "@kaelvik/engine";
import {
  app,
  BrowserWindow,
  crashReporter,
  globalShortcut,
  Notification,
  safeStorage,
  shell,
} from "electron";
import type {
  AppInfo,
  Attachment,
  FlowState,
  McpStatus,
  PolicyInfo,
  SessionEvent,
  SettingsView,
  Stats,
} from "../shared.js";
import { Account } from "./account.js";
import {
  forgetBrowsers,
  releaseBrowser,
  resetAgentBrowser,
  restoreBrowser,
} from "./agent-browser.js";
import { registerAppIpc } from "./app-ipc.js";
import { extractSpreadsheet } from "./attachments.js";
import { AuditStats } from "./audit-stats.js";
import { registerCollabIpc, startScheduleTicker } from "./collab-ipc.js";
import {
  type Conversation,
  contexts,
  ctx,
  emit,
  FREE,
  handle,
  hold,
  newContext,
  ownerOf,
  type Queued,
  runIn,
  scopeProject,
  sendTo,
  type WindowContext,
  windowWith,
} from "./context.js";
import { type ConversationKey, conversationKey, type KeySealer } from "./conversation-key.js";
import { market, registerExtrasIpc } from "./extras-ipc.js";
import { registerGroupIpc } from "./group-ipc.js";
import type { Host } from "./host.js";
import { t } from "./i18n.js";
import { installLegacyEnvAliases } from "./legacy-env.js";
import { LinkedDirs } from "./linked.js";
import { Magpie } from "./magpie.js";
import {
  mcpAvailable,
  referenceMetadata,
  selectedMcp,
  validMarketProcedure,
} from "./market-runtime.js";
import { createMcpServers } from "./mcp-servers.js";
import { registerMeetingIpc } from "./meeting-ipc.js";
import { hasMeetingPlan } from "./meeting-turn.js";
import { createOrgGateway } from "./org-gateway.js";
import { registerOrgIpc } from "./org-ipc.js";
import { createOrgSync } from "./org-sync.js";
import { registerPanelIpc } from "./panel-ipc.js";
import { auditLog } from "./paths.js";
import { PermissionStore } from "./permissions.js";
import { PolicySync } from "./policy-sync.js";
import { mayReopen, readMemory, updateMemory, withRecent } from "./recent.js";
import { Schedules } from "./schedules.js";
import { sealDurable, sealPlaintext } from "./sealing.js";
import { createSend } from "./send.js";
import { applyServerConfig, keyFingerprint } from "./server-config.js";
import { contiguousPage, queueHistory } from "./session-history.js";
import {
  closedRecently,
  forgetCached,
  newConversation,
  openConversation,
  registerSessionIpc,
  restoreConversation,
  retiring,
} from "./session-ipc.js";
import { SessionMarks } from "./session-marks.js";
import { SessionStore, type StoredSession } from "./sessions.js";
import { SettingsStore } from "./settings.js";
import { registerSettingsIpc } from "./settings-ipc.js";
import { holdStore, inStore, storeHeld } from "./store-queue.js";
import { SubagentPrefsStore, subagentLimit } from "./subagent-prefs.js";
import { watchUpdates } from "./updates.js";
import { UsageLedger } from "./usage-ledger.js";
import { VerifyStore } from "./verify-settings.js";
import { registerWorkspaceIpc } from "./workspace-ipc.js";
import { type Worktree, Worktrees } from "./worktrees.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
// Tests run the app against a data directory of their own, so they never touch the person's settings or conversations.
if (process.env.KAELVIK_USER_DATA) {
  app.setPath("userData", process.env.KAELVIK_USER_DATA);
} else {
  const userData = app.getPath("userData");
  if (!existsSync(userData)) {
    for (const legacy of ["Cirqua", "cirqua"].map((name) => join(dirname(userData), name))) {
      if (!existsSync(legacy)) continue;
      try {
        renameSync(legacy, userData);
      } catch {
        app.setPath("userData", legacy);
      }
      break;
    }
  }
}
// Development convenience: read settings from the repo's .env. Done before anything reads the environment.
const envFile = join(repoRoot, ".env");
if (!app.isPackaged && existsSync(envFile) && process.env.KAELVIK_NO_ENV_FILE !== "1") {
  process.loadEnvFile(envFile);
  installLegacyEnvAliases();
}

const {
  read: readServer,
  write: writeServer,
  atStart: serverAtStart,
  presetPolicyKey,
} = applyServerConfig(app.getPath("userData"));

/** Where skills and `/commands` are looked for: the project first, then the person's own. */
function extensionDirs(
  kind: "skills" | "commands" | "agents",
  // A conversation reads its own project's; the ambient workspace is only the
  // fallback for window-level uses, which have no conversation at hand.
  root: string = ctx().workspace ?? "",
): { path: string; source: string }[] {
  return [
    ...(root === ""
      ? []
      : [".kaelvik", ".devin", ".codex", ".workbuddy", ".zcode", ".claude", ".agents"].map(
          (folder) => ({
            path: join(root, folder, kind),
            source: "project",
          }),
        )),
    { path: join(app.getPath("userData"), kind), source: "personal" },
  ];
}

/** The project's conventions and what `remember` wrote down. Read by the host: it is input to the agent, not something the agent fetched. */
function conventions(root: string): { file: string; text: string } | undefined {
  const found = loadConventions(root);
  return found === undefined
    ? undefined
    : { ...found, text: found.text.slice(0, MAX_CONVENTIONS + 1) };
}

/** The person's memory file, outside every workspace; the one absolute path the cores' file tools accept. */
function userMemoryPath(): string {
  return join(app.getPath("userData"), "AGENTS.md");
}

/** What the person's memory file says, for the prompt; nothing when it does not exist yet. */
function userMemory(): { file: string; text: string } | undefined {
  const file = userMemoryPath();
  try {
    if (!existsSync(file)) return undefined;
    return { file, text: readFileSync(file, "utf8").slice(0, MAX_CONVENTIONS + 1) };
  } catch {
    return undefined;
  }
}

/** The security core that keeps the store and answers for the project as a whole. Conversations have cores of their own. */
let nextApproval = 1;

/**
 * One conversation. It has a security core of its own, so its mode, its
 * pending confirmations and its running commands never mix with another's,
 * and several can work at the same time.
 */
/** A message waiting for the run in progress to end. Its attachments wait with it. */
/** How a waiting message is listed: its text, and how many things are attached. */
function queuedLabel(item: Queued): { id: string; label: string; steer?: true } {
  const label =
    item.attachments.length === 0
      ? item.text
      : t("main.msg.attachments", { text: item.text, n: item.attachments.length });
  return { id: item.id, label, ...(item.steer === true ? { steer: true as const } : {}) };
}

/** What a message carries, as the transcript shows it: pictures as data URLs, files by name. */
function shownAttachments(attachments: readonly Attachment[]): {
  images?: string[];
  files?: string[];
} {
  const images = attachments.flatMap((item) =>
    item.kind === "image" ? [`data:${item.mediaType};base64,${item.data}`] : [],
  );
  const files = attachments.flatMap((item) => (item.kind === "file" ? [item.name] : []));
  return {
    ...(images.length === 0 ? {} : { images }),
    ...(files.length === 0 ? {} : { files }),
  };
}

/** The conversation the window shows. */
/** Every conversation with a core: the one shown, and those still working in the background. */
const live = new Map<string, Conversation>();

/** Every security core that is running. */
function cores(): CoreGateway[] {
  return [
    ...contexts.flatMap((each) => (each.gateway === undefined ? [] : [each.gateway])),
    ...[...live.values()].flatMap((c) => [c.core, ...(c.subCores ?? [])]),
  ];
}

function flowState(c: Conversation | undefined = ctx().active): FlowState {
  if (c === undefined) return { mode: "agent" };
  // A mode picked during a run is what the next message will use; show that
  // choice rather than pretending the click did nothing.
  if (c.pendingFlow !== undefined) {
    return c.pendingFlow.mode === "sop"
      ? { mode: "sop", procedure: c.pendingFlow.procedure }
      : { mode: c.pendingFlow.mode };
  }
  return c.flow.mode === "sop" && c.step !== undefined
    ? {
        mode: "sop",
        procedure: c.flow.procedure,
        step: { index: c.step.index + 1, total: c.step.total, title: c.step.title },
      }
    : { mode: c.flow.mode };
}

/** The organization's coding standards, as part of what the agent is told. Kept before the mode-specific part so the start of every request stays the same. */
function standardsPrompt(): string {
  return policy().standards.trim() === ""
    ? ""
    : `\n\nThis organization's coding standards. Follow them in everything you write; where they conflict with the surrounding code's style, say so rather than choosing silently.\n<standards>\n${policy().standards.trim()}\n</standards>\n`;
}

/** Tells the agent why it has only the reading tools, so it can say so instead of guessing. */
function rolePrompt(): string {
  return policy().project?.role === "reader"
    ? ` The user's role in this project (${policy().project?.name}) is reader: you can read files here, and nothing else. If they ask for a change, explain that their project role does not allow it and that a project maintainer or an administrator can change the role.`
    : "";
}

function flowPrompt(c: Conversation): string {
  if (c.flow.mode === "plan") return PLAN_PROMPT;
  if (c.flow.mode !== "sop" || c.step === undefined) return "";
  return ` You are following the procedure "${c.step.procedure}", step ${c.step.index + 1} of ${c.step.total}: ${c.step.title}. ${c.step.prompt} Do only this step, then stop and report its result; the user approves it before the next step.`;
}

/** Puts the conversation's security core into the mode its flow describes. A step's tools are the core's decision. */
async function applyFlow(c: Conversation): Promise<void> {
  c.step = undefined;
  if (c.marketProcedure && !(await validMarketProcedure(market, c, policy()))) {
    c.flow = { ...FREE, mode: "plan" };
    await c.core.setMode("plan");
    return;
  }
  if (c.flow.mode === "sop") {
    try {
      c.step = await c.core.enterStep(c.flow.procedure, c.flow.step);
      return;
    } catch {
      // The procedure is not in the policy in force (any more): fall back to acting freely.
      c.flow = c.marketProcedure ? { ...FREE, mode: "plan" } : { ...FREE };
    }
  }
  await c.core.setMode(c.flow.mode === "plan" ? "plan" : "agent");
}

const account = new Account(
  join(app.getPath("userData"), "account.bin"),
  process.env.KAELVIK_SERVER_URL,
  (state) => {
    emit({ type: "auth", state });
    for (const core of cores()) void core.setActor(state.user?.login ?? "").catch(() => undefined);
  },
);
const policySync = new PolicySync(join(app.getPath("userData"), "policy.json"), {
  url: process.env.KAELVIK_SERVER_URL,
  token: () => account.token,
});
const BUILTIN_POLICY: PolicyInfo = {
  version: 0,
  signed: false,
  procedures: [],
  network: { mode: "allowlist", allow: [], state: "advisory" },
  gates: [],
  standards: "",
  repository: "",
  managed: false,
};
/**
 * The policy in force, one bucket per project: a bundle is signed for one
 * repository, so the summary of it — standards, role prompt, DLP, the project
 * header the gateway meters against — can never be shared across windows.
 * The bucket is read through `ctx()`: nearly every consumer asks inside a
 * window's IPC or run scope, which already answers the right window; the
 * process-wide fallback of `ctx()` only ever governs genuinely process-wide
 * consumers. The empty key is the project-less default.
 */
const policies = new Map<string, PolicyInfo>();
function policy(): PolicyInfo {
  return policies.get(scopeProject() ?? ctx().workspace ?? "") ?? BUILTIN_POLICY;
}
function writePolicy(next: PolicyInfo): void {
  policies.set(ctx().workspace ?? "", next);
}

/** The extension market; its actions go on the record through the project's core. */

const { uploadAudit, uploadReplay, syncPolicy } = createOrgSync({
  account,
  policySync,
  policy,
  policyAt: (project) => policies.get(project) ?? BUILTIN_POLICY,
  setPolicy: writePolicy,
  live,
  projectCores: () => projectCores,
  applyFlow,
  syncMcp: () => syncMcp(),
});
setInterval(uploadAudit, 60_000).unref();
setInterval(() => void refreshGateway(), 10 * 60_000).unref();
setInterval(uploadReplay, 60_000).unref();
setInterval(() => void syncPolicy("server"), 10 * 60_000).unref();

const PLAN_PROMPT =
  " You are in planning mode: you can only read. Investigate, then reply with a concrete plan as a numbered list of the changes " +
  "you would make, naming the files, and any commands you would run. Do not claim to have changed anything. The user will approve the plan before you act.";
let usage = emptyUsage();
const sessions = new SessionStore(join(app.getPath("userData"), "sessions"));
const approvals = new Map<
  number,
  (
    approved: boolean | "session" | "always",
    detail?: {
      reason?: string | undefined;
      command?: string | undefined;
      answer?: string | undefined;
    },
  ) => void
>();

function coreBinary(): string {
  const name = process.platform === "win32" ? "kaelvik-core.exe" : "kaelvik-core";
  const legacy = process.platform === "win32" ? "cirqua-core.exe" : "cirqua-core";
  if (process.env.KAELVIK_CORE_BIN !== undefined) return process.env.KAELVIK_CORE_BIN;
  if (app.isPackaged) return join(process.resourcesPath, "bin", name);
  const current = join(repoRoot, "target/debug", name);
  return existsSync(current) ? current : join(repoRoot, "target/debug", legacy);
}

/** The code index's key: derived from the conversation key, so it is kept and unavailable exactly when that one is. */
let codeIndexKey: Promise<Buffer | undefined> | undefined;
function indexKey(): Promise<Buffer | undefined> {
  codeIndexKey ??= storedConversationKey()
    // The index is derived data: one written under a key that was then lost is rebuilt.
    .then((found) => (found === undefined ? undefined : indexKeyFrom(found.key)))
    .catch(() => undefined);
  return codeIndexKey;
}

/**
 * The files the reading tools could reach in `root`, asked of whichever of
 * the project's cores is open: the index outlives the conversation that
 * started it.
 */
async function readableFiles(root: string): Promise<{ files: string[]; truncated: boolean }> {
  const candidates = [
    ...contexts.flatMap((each) =>
      each.workspace === root && each.gateway !== undefined ? [each.gateway] : [],
    ),
    ...[...live.values()].filter((c) => c.root === root).map((c) => c.core),
  ];
  let failure: unknown = new Error("no security core is open for this project");
  for (const core of candidates) {
    try {
      return await core.indexFiles();
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

/** One index file through a core open on the project; like readableFiles, any open core answers the same boundary. */
async function readIndexedFile(
  root: string,
  path: string,
  known: { size: number; mtimeMs: number } | undefined,
  maxBytes: number,
) {
  const candidates = [
    ...contexts.flatMap((each) =>
      each.workspace === root && each.gateway !== undefined ? [each.gateway] : [],
    ),
    ...[...live.values()].filter((c) => c.root === root).map((c) => c.core),
  ];
  let failure: unknown = new Error("no security core is open for this project");
  for (const core of candidates) {
    try {
      return await core.readIndexFile(path, known, maxBytes);
    } catch (error) {
      // A stopped core is simply not the one that answers; another open core may be.
      failure = error;
    }
  }
  throw failure;
}

/** The person's models and which does what; holds their API keys, so it is sealed by the credential store. */
const settings = new SettingsStore(join(app.getPath("userData"), "settings.bin"), {
  available: () => safeStorage.isEncryptionAvailable(),
  seal: (text) => safeStorage.encryptString(text),
  open: (data) => safeStorage.decryptString(data),
});

/** The control plane's relayed model and git host, and the model clients built on them or the person's profiles. */
const org = createOrgGateway({
  account,
  settings,
  policySync,
  policy,
  cores,
  emit,
});
const {
  mintConnectorToken,
  refreshGateway,
  refreshGit,
  gatewayModel,
  model,
  fallbackModels,
  clientFor,
  embedder,
  summaryModel,
  contextWindow,
} = org;

function info(): AppInfo {
  const relayed = org.state.orgModel !== undefined && account.token !== undefined;
  return {
    version: app.getVersion(),
    policy: policy(),
    workspace: ctx().workspace ?? null,
    model: relayed ? (org.gatewayModel()?.name ?? null) : (settings.profile("main")?.model ?? null),
    models: relayed
      ? (org.state.orgModel?.models ?? []).map(
          ({ id, name, inputPrice, outputPrice, cacheReadPrice, cacheWritePrice }) => ({
            id,
            name,
            inputPrice,
            outputPrice,
            cacheReadPrice,
            cacheWritePrice,
          }),
        )
      : [...(settings.agentModelOnly ? [] : settings.view().models), ...settings.integrated].map(
          ({ id, name, inputPrice, outputPrice, cacheReadPrice, cacheWritePrice }) => ({
            id,
            name,
            inputPrice,
            outputPrice,
            cacheReadPrice,
            cacheWritePrice,
          }),
        ),
    modelId: relayed
      ? (org.gatewayModel()?.id ?? "")
      : settings.auto
        ? "auto"
        : (settings.profile("main")?.id ?? ""),
    canAuto: !relayed && settings.canAuto,
    viaGateway: relayed,
    ...(org.state.orgRestricted && account.token !== undefined ? { restricted: true } : {}),
    contextTokens: contextWindow(),
    ...(updateReady === undefined ? {} : { updateReady }),
  };
}

/** The version waiting to install on quit, once the update feed has fetched one. */
let updateReady: string | undefined;
/** The crash endpoint read at start; a changed one asks for a restart like the server's. */
let crashUrlAtStart = "";

// Kept outside any workspace so the agent cannot read or alter it.

const auditStats = new AuditStats(auditLog());
const usageLedger = new UsageLedger(join(app.getPath("userData"), "usage-ledger.jsonl"));
const scheduleStore = new Schedules(join(app.getPath("userData"), "schedules.json"));

async function stats(): Promise<Stats> {
  return {
    usage,
    history: {
      today: usageLedger.totals("today"),
      month: usageLedger.totals("month"),
      year: usageLedger.totals("year"),
      all: usageLedger.totals("all"),
    },
    decisions: await auditStats.today(),
    pending: approvals.size,
  };
}

/** A desktop notification for what needs the person's attention while the window is behind others. */
function notify(c: Conversation, event: SessionEvent): void {
  const shown = (ownerOf(c) ?? c.home).window ?? ctx().window;
  if (shown === undefined || shown.isDestroyed() || shown.isFocused()) return;
  let title = "";
  let body = "";
  if (event.type === "approval") {
    title = t("main.notify.approve");
    body = `${c.title || t("main.session.untitled")}：${event.request.tool === "shell_run" || event.request.tool === "shell_exec" ? t("main.notify.shell") : event.request.tool} ${event.request.target.slice(0, 80)}`;
  } else if (event.type === "run_end") {
    title =
      event.reason === "error"
        ? t("main.notify.error")
        : event.reason === "stalled"
          ? t("main.notify.stalled")
          : t("main.notify.done");
    body = (c.title || t("main.session.untitled")).slice(0, 100);
  } else {
    return;
  }
  const notice = new Notification({ title, body });
  notice.on("click", () => {
    shown.show();
    // A conversation of another project opens where the window can find it.
    sendTo(c.home, { type: "reveal", project: c.project, session: c.id });
  });
  notice.show();
}

/** Events kept back while the window is switching conversations, until it says it is ready for them. */

/** Something happened in a conversation: remembered while it is working, shown if it is the one on screen. */
function tell(c: Conversation, event: SessionEvent): void {
  if (c.running !== undefined && event.type !== "queue") c.replay.push(event);
  notify(c, event);
  const owner = ownerOf(c);
  if (owner === undefined) {
    // Working in the background: the project trees show it waiting on the person, or done.
    if (event.type === "approval" || event.type === "run_end") emit({ type: "sessions" });
    return;
  }
  if (owner.held !== undefined) owner.held.push(event);
  else sendTo(owner, event);
}

/**
 * On a first start the store's writes wait for the key to be kept. Leaving
 * before then waits with them, for a bounded while, so what was said in those
 * first seconds is written rather than dropped with the cores.
 */
async function writesDone(): Promise<void> {
  if (!storeHeld()) return;
  await Promise.race([
    (async () => {
      await inStore(async () => undefined).catch(() => undefined);
      await Promise.allSettled([...live.values()].map((c) => c.writes));
      await inStore(async () => undefined).catch(() => undefined);
    })(),
    setTimeoutPromise(20_000, undefined, { ref: false }),
  ]);
}

let leaving = false;
app.on("before-quit", (event) => {
  if (!leaving && storeHeld()) {
    leaving = true;
    event.preventDefault();
    // The person asked to leave: the windows go now, the process once the writes have.
    for (const window of BrowserWindow.getAllWindows()) window.hide();
    void writesDone().finally(() => app.quit());
    return;
  }
  leaving = true;
  mcpServers.stopAll();
  // Only the instance that registered may unregister; a second start quitting before
  // ready must not touch globalShortcut at all — the native call can block.
  if (firstInstance) globalShortcut.unregisterAll();
  // Writes what the code index learned since its last save.
  closeCodeIndexes();
});

/** The settings as the interface sees them, with whether each external server is running. */
function settingsView(): SettingsView {
  const view = settings.view();
  const server = readServer();
  return {
    ...view,
    server: {
      url: server.url || serverAtStart.url,
      policyKey: server.policyKey || serverAtStart.policyKey,
    },
    mcp: view.mcp.map((server) => ({
      ...server,
      ...(policy().signed || personalMcpEntry(server.id)?.client.running !== true
        ? {}
        : {
            tools: (personalMcpEntry(server.id)?.client.tools ?? []).map((tool) => ({
              name: tool.name,
              description: tool.description.slice(0, 200),
            })),
          }),
      status: policy().signed
        ? ({ state: "policy" } as McpStatus)
        : !server.enabled
          ? { state: "off" }
          : (personalMcpEntry(server.id)?.status ?? { state: "idle" }),
    })),
  };
}

/** Whether confined commands run without asking. Submissions and unconfined commands always ask. */
let approval: "ask" | "auto" = "auto";

/**
 * The project's and the person's permission rules and protected paths, kept in
 * the data directory. "Always allow" on a card adds a narrow allow rule here.
 */
const permissions = new PermissionStore(
  join(app.getPath("userData"), "permissions.json"),
  join(app.getPath("userData"), "approvals.json"),
);

/** Hands a core the rules of the open project and the person. */
async function giveRules(
  core: CoreGateway,
  change?: string,
  project: string = ctx().workspace ?? "",
): Promise<void> {
  await permissions.load();
  await core
    .setRules(permissions.layers(project), change === undefined ? { quiet: true } : { change })
    .catch(() => undefined);
}

/** Hands one core the person's network allowlist and browser-network choice; a core that cannot take them keeps its own. */
async function giveNetworkAllowance(core: CoreGateway): Promise<void> {
  await core.setNetworkAllowance(settings.networkAllow).catch(() => undefined);
  await core.setBrowserNetworkOpen(settings.browserOpen).catch(() => undefined);
}

/** After the person saves the list: every running core's personal layer is replaced. */
async function spreadNetworkAllowance(): Promise<void> {
  await Promise.allSettled(cores().map((core) => giveNetworkAllowance(core)));
}

/** After a change: every core gets the new rules; the project's core records it once. */
async function spreadRules(change: string): Promise<void> {
  for (const each of contexts) {
    if (each.gateway !== undefined) await giveRules(each.gateway, change, each.workspace ?? "");
  }
  for (const c of live.values()) {
    await giveRules(c.core, undefined, c.project);
    for (const sub of c.subCores ?? []) await giveRules(sub, undefined, c.project);
  }
}

function askUser(
  c: Conversation,
  request: ApprovalRequest,
  signal: AbortSignal,
): Promise<ApprovalAnswer> {
  // A subagent merge the person (or the approval mode) already approved writes its files through the
  // conversation's core; those writes, and only those, go through. An ask rule still asks.
  if (
    request.agent === undefined &&
    c.merging?.has(request.target) === true &&
    request.forced !== true &&
    (request.tool === "file_write" ||
      request.tool === "file_delete" ||
      request.tool === "file_read")
  ) {
    return Promise.resolve(true);
  }
  // Only where the call cannot write outside the project; the core still records each one as approved.
  // A submission always asks: it pushes to the organization.
  // An allow rule stands in for asking only where the call is confined; an ask rule always asks.
  // A question is the person's to answer: approving it for them would hand the model a default nobody chose.
  if (
    request.confined &&
    request.tool !== "git_submit" &&
    request.tool !== "ask_question" &&
    request.forced !== true &&
    // Outside content that just entered the conversation asks for the person,
    // whatever the approval mode: auto never covers what it tainted.
    request.untrusted === undefined &&
    (approval === "auto" || request.preapproved !== undefined)
  ) {
    return Promise.resolve(true);
  }
  const id = nextApproval++;
  const asked: SessionEvent = { type: "approval", id, request };
  c.waiting += 1;
  tell(c, asked);
  // A conversation in the background shows in the list that it is waiting.
  emit({ type: "sessions" });
  return new Promise((resolveAnswer) => {
    const settle = (
      approved: boolean | "session" | "always",
      detail: {
        reason?: string | undefined;
        command?: string | undefined;
        answer?: string | undefined;
        answers?: string[] | undefined;
      } = {},
    ) => {
      if (!approvals.delete(id)) return;
      c.waiting -= 1;
      // Answered: it is not asked again when the window comes back to this conversation.
      c.replay = c.replay.filter((event) => event !== asked);
      emit({ type: "sessions" });
      // "Always" is remembered per workspace for every later conversation and restart.
      if (approved === "always" && request.suggestedRule !== undefined) {
        const rule = request.suggestedRule;
        void permissions
          .remember(c.project, rule)
          .then(() => spreadRules(`remembered allow ${rule.kind} "${rule.pattern}"`));
      }
      const verdict = approved === "always" ? true : approved;
      if (verdict === false) {
        resolveAnswer(
          detail.reason === undefined ? false : { approved: false, reason: detail.reason },
        );
      } else if (detail.command !== undefined && request.tool === "shell_run") {
        resolveAnswer({ approved: verdict, command: detail.command });
      } else if (request.tool === "ask_question") {
        resolveAnswer({
          approved: verdict,
          answer: detail.answer ?? "",
          ...(detail.answers === undefined ? {} : { answers: detail.answers }),
        });
      } else {
        resolveAnswer(verdict);
      }
    };
    approvals.set(id, settle);
    signal.addEventListener("abort", () => settle(false), { once: true });
  });
}

const keySealer: KeySealer = {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptString(text),
  decrypt: (sealed) => safeStorage.decryptString(sealed),
  durable: sealDurable,
};
/**
 * One key for the whole run, asked for once: a new one is in use from the
 * moment it is made, while its wrapped file follows as soon as the credential
 * store can be trusted with it. Until then the store's writes wait (reads and
 * the window do not), so a kill in between leaves nothing no key opens.
 */
let keyInUse: Promise<ConversationKey | undefined> | undefined;
function storedConversationKey(): Promise<ConversationKey | undefined> {
  keyInUse ??= conversationKey(join(app.getPath("userData"), "conversations.key"), keySealer).then(
    (found) => {
      // Nothing to keep is asked again next time: the person may have sorted it out.
      if (found === undefined) keyInUse = undefined;
      else holdStore(found.persisted);
      return found;
    },
  );
  return keyInUse;
}

/** Whether conversations are being kept. False where the operating system offers no credential store. */
let storing = false;

/** Unlocks the core's conversation store and moves conversations saved by earlier versions into it. */
async function unlockConversations(core: CoreGateway, path: string): Promise<void> {
  storing = false;
  const found = await storedConversationKey();
  if (found === undefined) return;
  try {
    await core.unlockSessions(found.key);
    storing = true;
  } catch (error) {
    console.error(
      "Conversations cannot be stored:",
      error instanceof Error ? error.message : error,
    );
    return;
  }
  const earlier = await sessions.list(path);
  // Moving them is a write like any other: not under a key that is not kept yet.
  if (earlier.length > 0 && !(await found.persisted)) return;
  for (const summary of earlier) {
    const old = await sessions.load(summary.id);
    if (old === undefined) continue;
    try {
      await core.appendSession(old.id, old.title, 0, old.messages, old.checkpoint);
      // The old copy goes only once the new one is known to hold every message.
      const moved = await core.readSession(old.id, undefined, 1);
      if (moved.total === old.messages.length) await sessions.remove(old.id);
    } catch (error) {
      // Left where it is; it will be tried again next time.
      console.error(
        "A conversation could not be moved:",
        error instanceof Error ? error.message : error,
      );
    }
  }
}

/**
 * Stores what the current conversation has gained since the last save. Only
 * the new messages are sent. Saves are queued so they land in order.
 */
function saveConversation(
  c: Conversation,
  session: StoredSession,
  messages: readonly Message[],
  withdraw = false,
): Promise<boolean> {
  // The project's core keeps its conversations; every write to the store, whichever
  // window or project it comes from, goes through one queue so its index has a single writer.
  if (live.get(c.id) !== c || c.missing !== 0) return Promise.resolve(false);
  if (!storing) return Promise.resolve(true);
  const core = projectCores.get(c.project)?.core;
  if (core === undefined) return Promise.resolve(false);
  return queueHistory(
    c,
    session,
    messages,
    (...args) => inStore(() => core.appendSession(...args)),
    (error) => {
      console.error(
        "Saving the conversation failed:",
        error instanceof Error ? error.message : error,
      );
      tell(c, { type: "notice", text: t("main.session.writeFail") });
    },
    withdraw,
  );
}

/** Reads a whole stored conversation, a bounded piece at a time. */
async function readConversation(
  core: CoreGateway,
  id: string,
  until?: number,
  wanted: () => boolean = () => true,
  piece = 500,
  expected?: { total: number; revision: number },
): Promise<StoredSession | undefined> {
  let before: number | undefined = until;
  let title = "";
  let checkpoint: unknown;
  let parent: string | undefined;
  let fork: number | undefined;
  const pages: Message[][] = [];
  do {
    const page = await core.readSession(id, before, piece).catch(() => undefined);
    if (page === undefined || !contiguousPage(page, before, expected)) return undefined;
    expected ??= page;
    pages.unshift(page.messages as Message[]);
    ({ title, checkpoint, parent, fork } = page);
    before = page.start;
    // Checked between pieces, never before the first: one still being set up is wanted.
    if (before > 0 && !wanted()) return undefined;
  } while (before > 0);
  const messages = pages.flat();
  return {
    id,
    revision: expected.revision,
    title,
    workspace: ctx().workspace ?? "",
    createdAt: 0,
    updatedAt: 0,
    messages,
    ...(checkpoint === null || checkpoint === undefined
      ? {}
      : { checkpoint: checkpoint as NonNullable<StoredSession["checkpoint"]> }),
    ...(parent !== undefined && fork !== undefined ? { parent, fork } : {}),
  };
}

/** The person's language-server settings: in the app's data directory, so a project cannot choose what runs. */
const languageServersFile = join(app.getPath("userData"), "language-servers.json");
let languageServers = loadLanguageServers(languageServersFile);

/** Hands a core the language-server settings; the defaults stay if it cannot take them. */
async function giveLanguageServers(core: CoreGateway): Promise<void> {
  await core.configureLsp(coreConfig(await languageServers)).catch(() => undefined);
}

/** The directories the person linked so their file tools reach further than the project root (ADR 0091). */
const linkedDirs = new LinkedDirs(join(app.getPath("userData"), "linked-dirs.json"));

function startCore(
  path: string,
  approve: ConstructorParameters<typeof CoreGateway>[0]["approve"],
  // Links belong to the project; a conversation in a worktree of its own still has them.
  linkedTo: string = path,
): CoreGateway {
  return new CoreGateway({
    binary: coreBinary(),
    workspace: path,
    // Stored links are kept for the settings list even after their directory
    // disappears; the core would refuse to start on one, so only live ones pass.
    extraRoots: linkedDirs.of(linkedTo).filter((dir) => existsSync(dir)),
    // Kept outside the workspace so the agent cannot read or alter it.
    auditLog: auditLog(),
    snapshots: join(app.getPath("userData"), "snapshots"),
    sessions: join(app.getPath("userData"), "conversations"),
    userMemory: userMemoryPath(),
    approve,
    ...(process.env.KAELVIK_POLICY_KEY ? { policyKey: process.env.KAELVIK_POLICY_KEY } : {}),
    networkAllow: (process.env.KAELVIK_NETWORK_ALLOW ?? "")
      .split(",")
      .map((host) => host.trim())
      .filter((host) => host !== ""),
  });
}

/** Names, pins and the archive the person gives conversations. */
const marks = new SessionMarks(join(app.getPath("userData"), "session-marks.json"));

// Every edit's before-content is plaintext evidence for rollback, kept a week
// and no longer: swept here rather than accreting forever. Approval records
// are the person's own minutes and stay.
{
  const SNAPSHOT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
  const sweep = join(app.getPath("userData"), "snapshots");
  readdir(sweep)
    .then(async (names) => {
      const cutoff = Date.now() - SNAPSHOT_KEEP_MS;
      for (const name of names) {
        if (name.startsWith("approval-")) continue;
        const file = join(sweep, name);
        const stat = await fsStat(file).catch(() => undefined);
        if (stat !== undefined && stat.mtimeMs < cutoff)
          await rm(file, { force: true }).catch(() => undefined);
      }
    })
    .catch(() => undefined);
}

/** How the agent's edits are checked once it says it is done; the person's, beside hooks.json. */
const verifyStore = new VerifyStore(join(app.getPath("userData"), "verify.json"));

/** Conversations that work in a git worktree of their own, kept outside the project. */
const worktrees = new Worktrees(join(app.getPath("userData"), "worktrees"));

/** The worktrees writable subagents work in, kept outside every project. */
const subagentTrees = new SubagentTrees(join(app.getPath("userData"), "worktrees", "subagents"));
/** Whether writable subagents are offered, and how many may work at once. */
const subagentPrefs = new SubagentPrefsStore(join(app.getPath("userData"), "subagents.json"));

/** Tells the conversation's window how one of its writable subagents is doing. */
function reportSubagent(c: Conversation, view: SubagentView): void {
  c.subagents ??= new Map();
  const known = c.subagents.get(view.id);
  // A state report without files keeps the files already known.
  const merged = {
    ...view,
    files: view.files.length > 0 ? view.files : (known?.files ?? []),
    // A later state (merged, discarded) keeps how its own checks came out.
    ...(view.verification === undefined && known?.verification !== undefined
      ? { verification: known.verification }
      : {}),
  };
  c.subagents.set(view.id, merged);
  tell(c, { type: "subagent_state", view: merged });
}

/**
 * What writable subagents need from the desktop. A subagent's core is started
 * on its worktree and handed what the conversation's own core has — the
 * approval mode, the person's and project's rules, the organization's policy,
 * the mode or step, who is signed in — and the subagent's id, which every one
 * of its audit records carries. Its confirmations come to this conversation,
 * labelled with the subagent.
 */
function delegateHost(
  c: Conversation,
  /** Puts the subagent's calls under what the conversation's own calls answer to beyond the core, such as hooks. */
  wrap: (gateway: ToolGateway, root: string) => ToolGateway = (gateway) => gateway,
): DelegateHost {
  return {
    trees: subagentTrees,
    session: c.id,
    workspace: c.root,
    max: () => subagentLimit(process.env.KAELVIK_SUBAGENTS_MAX, subagentPrefs.value.max),
    async fork(tree) {
      const label = { id: tree.id, title: tree.title };
      const sub = startCore(tree.root, (request, signal) =>
        askUser(c, { ...request, agent: label }, signal),
      );
      c.subCores ??= new Set();
      c.subCores.add(sub);
      const close = async () => {
        c.subCores?.delete(sub);
        await sub.close().catch(() => undefined);
      };
      try {
        await sub.setAgent(tree.id);
        await sub.setAskWrites(approval === "ask");
        await giveRules(sub, undefined, c.project);
        await sub.setActor(account.user?.login ?? "");
        await giveNetworkAllowance(sub);
        const cached = process.env.KAELVIK_POLICY_KEY ? await policySync.cached() : undefined;
        if (cached !== undefined) await sub.loadPolicy(cached);
        if (c.flow.mode === "sop") await sub.enterStep(c.flow.procedure, c.flow.step);
        else await sub.setMode(c.flow.mode === "plan" ? "plan" : "agent");
      } catch (error) {
        await close();
        throw error;
      }
      // Its own checks run in its worktree through its own core, labelled with its id, under the person's settings.
      const verify = createSubagentVerifier({
        tree,
        runner: sub,
        settings: await verifyStore.get(),
        record: (command, decision, detail) =>
          void sub.recordVerification(command, decision, detail).catch(() => undefined),
      });
      return { gateway: wrap(sub, tree.root), close, ...(verify === undefined ? {} : { verify }) };
    },
    parent: c.core,
    approveMerge: async (request, signal) =>
      (await askUser(
        c,
        {
          tool: "subagent_merge",
          target: request.files.join(", ").slice(0, 300),
          reason: t("main.merge.reason", {
            id: request.id,
            title: request.title,
            n: request.files.length,
          }),
          confined: true,
          network: policy().network.state,
          preview: {
            diff: request.patch.slice(0, 200_000),
            added: request.added,
            removed: request.removed,
          },
        },
        signal,
      )) !== false,
    allowMerging: (paths) => {
      c.merging = paths === undefined ? undefined : new Set(paths);
    },
    // Auto mode already answers every confined write; a passed subagent merges without asking again.
    autoMerge: () => approval === "auto",
    record: (id, decision, detail) =>
      void c.core.recordSubagent(id, decision, detail).catch(() => undefined),
    allows: async (tool) => (await c.core.hostTools([tool], true)).includes(tool),
    onState: (view) => reportSubagent(c, view),
  };
}

/**
 * Starts a conversation, new or continuing a stored one, with a security core
 * of its own. `project` names the project outright when it is not the calling
 * window's workspace — a timed task firing for a project no window has open.
 */
async function createConversation(
  from?: StoredSession,
  own?: Worktree,
  older?: { count: number; read: (c: Conversation) => Promise<Message[]> },
  project?: string,
): Promise<Conversation> {
  const id = own?.session ?? from?.id ?? randomUUID();
  // A stored conversation that had a worktree goes back to it while it exists.
  const tree = own ?? (from === undefined ? undefined : await worktrees.of(from.id));
  const c: Conversation = {
    id,
    root: tree?.path ?? project ?? ctx().workspace ?? "",
    project: project ?? ctx().workspace ?? "",
    home: ctx(),
    ...(tree === undefined ? {} : { worktree: tree }),
    core: undefined as unknown as CoreGateway,
    history: from?.messages ?? [],
    missing: older?.count ?? 0,
    full: Promise.resolve(),
    running: undefined,
    queue: [],
    flow: { ...FREE, mode: from && hasMeetingPlan(from.messages) ? "plan" : "agent" },
    step: undefined,
    session: from,
    stored: (from?.messages.length ?? 0) + (older?.count ?? 0),
    savedCheckpoint: from?.checkpoint,
    boot: Promise.resolve(),
    writes: Promise.resolve(),
    base: 0,
    replay: [],
    waiting: 0,
    // Activated tools come back with the conversation: the transcript still says
    // the model has them, so the request must offer them too.
    deferredTools: replayedTools(from?.messages ?? []),
    title: from?.title ?? "",
  };
  const selectedProcedure = await market.runtimeSelection(c.project, id, "sop");
  if (selectedProcedure) {
    c.marketProcedure = selectedProcedure;
    // Existing conversation flows do not persist their approved step.
    // Reopening a market workflow requires the person to choose it again.
    c.flow = { ...FREE, mode: "plan" };
  }
  // Working again: what was kept of it while closed would only go stale.
  forgetCached(id);
  c.core = startCore(c.root, (request, signal) => askUser(c, request, signal), c.project);
  if (older !== undefined) {
    // The older part is read when it is first wanted — a message sent, scrolling
    // up, an export — or once the conversation has stayed open a moment. Opening
    // costs the tail only, and glancing through several conversations reads none.
    const start = () => {
      if (c.startRest === undefined) return;
      c.startRest = undefined;
      c.full = older.read(c).then((earlier) => {
        if (earlier.length !== older.count) throw new Error(t("main.session.readFail"));
        c.history = [...earlier, ...c.history];
        // Activations older than the tail join in once the whole transcript is in;
        // anything activated live that has not reached the transcript yet stays.
        const replayed = replayedTools(c.history);
        for (const name of c.deferredTools) if (!replayed.includes(name)) replayed.push(name);
        c.deferredTools.splice(0, c.deferredTools.length, ...replayed);
        c.missing = 0;
      });
      void c.full.catch(() => {
        if (live.get(c.id) === c && c.missing > 0) c.startRest = start;
      });
    };
    c.startRest = start;
    setTimeout(() => {
      if (ctx().active === c && live.get(c.id) === c) c.startRest?.();
    }, 3_000);
  }
  // The core's setup runs in the background so opening a stored conversation is
  // instant; whatever uses the core awaits `c.boot` first.
  c.boot = (async () => {
    await c.core.setAskWrites(approval === "ask").catch(() => undefined);
    await giveLanguageServers(c.core);
    await giveRules(c.core, undefined, c.project);
    await c.core.setActor(account.user?.login ?? "");
    await giveNetworkAllowance(c.core);
    await c.core.setGitHost(org.state.gitHost).catch(() => undefined);
    // The bundle kept for this conversation's own repository, asked of the core
    // itself: a timed task can fire for a project no window has open, so which
    // repository a window last synced must not decide what this core is handed.
    const repository = process.env.KAELVIK_POLICY_KEY
      ? ((await c.core.policy().catch(() => undefined))?.repository ?? "")
      : "";
    const cached = process.env.KAELVIK_POLICY_KEY ? await policySync.cached(repository) : undefined;
    if (cached !== undefined) await c.core.loadPolicy(cached).catch(() => undefined);
    await applyFlow(c);
  })();
  // A core that dies while it warms up rejects `boot`; handled here so it never
  // trips the process's unhandled-rejection guard between uses.
  void c.boot.catch(() => undefined);
  restoreBrowser(c);
  live.set(c.id, c);
  return c;
}

/** Ends a conversation's core once it has nothing left to do. What was said stays in the store. */
async function retire(c: Conversation, keepBrowser = false): Promise<void> {
  if (live.get(c.id) !== c) return;
  if (keepBrowser) {
    await c.writes;
    if (
      live.get(c.id) !== c ||
      ownerOf(c) !== undefined ||
      c.running !== undefined ||
      c.queue.length > 0 ||
      c.retryWrite !== undefined ||
      c.rewinding
    )
      return;
  }
  live.delete(c.id);
  releaseBrowser(c, keepBrowser);
  const done = (async () => {
    await c.writes;
    // Kept a while in memory, so going back to it is instant; the store already holds it.
    if (
      c.missing === 0 &&
      c.retryWrite === undefined &&
      c.session !== undefined &&
      c.stored === c.history.length
    ) {
      closedRecently.put(c.id, {
        project: c.project,
        session: { ...c.session, messages: c.history, title: c.title || c.session.title },
      });
    }
  })();
  retiring.set(c.id, done);
  await done.finally(() => {
    if (retiring.get(c.id) === done) retiring.delete(c.id);
  });
  // The core answers its start-up calls first; one that never does is closed anyway.
  await Promise.race([c.boot.catch(() => undefined), setTimeoutPromise(5_000)]);
  await c.core.close().catch(() => undefined);
  await releaseProjectCore(c.project);
}

/** Takes the window off the conversation it shows. One that is still working carries on in the background. */
async function leave(): Promise<void> {
  const c = ctx().active;
  c?.browser?.paneHide();
  ctx().active = undefined;
  if (c === undefined || c.running !== undefined) return;
  // A command it left running (a development server, say) keeps it alive in the background.
  const jobs = await c.core.listJobs().catch(() => []);
  if (jobs.some((job) => job.running)) return;
  await retire(c, true);
}

const memoryFile = () => join(app.getPath("userData"), "workspace.json");

/** Remembers which conversation is on screen so a restart returns to it. */
function rememberSession(id: string | undefined): void {
  void updateMemory(memoryFile(), ({ session: _session, ...memory }) => ({
    ...memory,
    ...(id === undefined ? {} : { session: id }),
  })).catch(() => undefined);
}

/**
 * Runs changes to which project and conversation are open one at a time. Two of them
 * at once (a double click, 新会话 pressed twice) would each start cores, and the one
 * overwritten would be left running with nothing to close it.
 */
function serially<T>(task: () => Promise<T>): Promise<T> {
  const run = ctx().lifecycle.then(task);
  ctx().lifecycle = run.catch(() => undefined);
  return run;
}

/** How a switch treats the conversations still at work in the project being left. */
interface SwitchOptions {
  /** Stop them instead of leaving them working in the background. */
  stop?: boolean;
  /** The conversation to show in the project opened, instead of the one last on screen there. */
  session?: string;
  /** Show a new conversation there; `session` still wins when both are given. */
  fresh?: boolean;
}

function openWorkspace(path: string, options: SwitchOptions = {}): Promise<void> {
  return serially(() => switchWorkspace(path, options));
}

/** Each open project's own core, shared by the windows on it and its conversations in the background. */
const projectCores = new Map<string, { core: CoreGateway; ready: Promise<void> }>();
const mcpServers = createMcpServers({
  projectCores,
  policy,
  mcpSpecs: () => {
    const personal = settings.mcpServers();
    return [
      ...personal,
      ...(market.magpie?.servers ?? []).filter(
        (item) => !personal.some((server) => server.name.toLowerCase() === item.name.toLowerCase()),
      ),
    ];
  },
  mintConnectorToken,
  currentWorkspace: () => ctx().workspace,
  reportMcp: () => emit({ type: "info", info: info() }),
});
const { syncMcp, syncMcpProject, permittedClients, forgetMcpProject, personalMcpEntry } =
  mcpServers;

/** The project's core, started and unlocked the first time it is wanted. */
async function projectCore(path: string): Promise<CoreGateway> {
  const known = projectCores.get(path);
  if (known !== undefined) {
    await known.ready;
    return known.core;
  }
  // The project's own core never runs tools, so it never has anything to ask.
  const core = startCore(path, async () => false);
  const ready = (async () => {
    await giveLanguageServers(core);
    await giveRules(core, undefined, path);
    await unlockConversations(core, path);
    await core.setActor(account.user?.login ?? "");
    await giveNetworkAllowance(core);
    void market.flushAudit(core).catch(() => undefined);
  })();
  projectCores.set(path, { core, ready });
  try {
    await ready;
  } catch (error) {
    projectCores.delete(path);
    await core.close().catch(() => undefined);
    throw error;
  }
  return core;
}

/** Closes a project's core once no window shows the project and none of its conversations works. */
async function releaseProjectCore(path: string): Promise<void> {
  const known = projectCores.get(path);
  if (known === undefined) return;
  if (contexts.some((each) => each.workspace === path)) return;
  if ([...live.values()].some((c) => c.project === path)) return;
  projectCores.delete(path);
  forgetMcpProject(path);
  await known.core.close().catch(() => undefined);
}

/**
 * What a switch away from this window's project concerns: its conversations of the project it
 * shows. Ones already left in the background for another project were decided on before.
 */
function atStake(here: WindowContext): Conversation[] {
  return [...live.values()].filter((c) => c.home === here && c.project === here.workspace);
}

/** Whether a conversation still has work going: a turn in progress or a command left running. */
async function busy(c: Conversation): Promise<boolean> {
  if (c.running !== undefined || c.queue.length > 0 || c.retryWrite !== undefined) return true;
  const jobs = await c.core.listJobs().catch(() => []);
  return jobs.some((job) => job.running);
}

async function switchWorkspace(path: string, options: SwitchOptions = {}): Promise<void> {
  const here = ctx();
  if (path === here.workspace) {
    if (options.session !== undefined) await openConversation(options.session);
    else if (options.fresh === true) await newConversation(undefined);
    return;
  }
  const previous = here.workspace;
  here.active?.browser?.paneHide();
  forgetBrowsers(here);
  const memory = readMemory(memoryFile());
  // The conversation to show there: the one asked for, or the one on screen when it was last open.
  const wanted =
    options.session ??
    (options.fresh === true || memory.path !== path ? undefined : memory.session);
  // This window's conversations that are done go (all but the one about to be shown); the ones at
  // work carry on in the background unless the person asked to stop them. All together: one at a
  // time, each could keep the window waiting.
  const stake = new Set(atStake(here));
  await Promise.all(
    [...live.values()]
      .filter((c) => c.home === here && !(c.id === wanted && c.project === path))
      .map(async (c) => {
        if (!(options.stop === true && stake.has(c)) && (await busy(c))) return;
        clearQueue(c);
        c.running?.abort();
        await retire(c);
      }),
  );
  here.active = undefined;
  here.gateway = undefined;
  here.workspace = path;
  if (previous !== undefined) await releaseProjectCore(previous);
  // Opened again next start, so the list of past conversations stays in reach.
  // Awaited: the sidebar reads this file for its project list right after.
  await updateMemory(memoryFile(), (now) => ({
    ...now,
    path,
    recent: withRecent(now.recent, path),
    seen: { ...now.seen, [path]: Date.now() },
  })).catch(() => undefined);
  try {
    here.gateway = await projectCore(path);
  } catch (error) {
    // The window stays where it was; the person is told why.
    here.workspace = previous;
    here.gateway =
      previous === undefined ? undefined : await projectCore(previous).catch(() => undefined);
    if (previous !== undefined) here.active = await createConversation();
    throw new Error(
      t("main.openProject.fail", {
        detail: error instanceof Error ? error.message : String(error),
      }).slice(0, 300),
    );
  }
  await refreshGit();
  await syncPolicy("cache");
  void syncMcpProject(path);
  // A conversation of this project still at work in the background is picked up as it is.
  const running = wanted === undefined ? undefined : live.get(wanted);
  if (running !== undefined && running.project === path && ownerOf(running) === undefined) {
    here.active = running;
  } else {
    // Back to the conversation that was on screen when this project was last open.
    const restored =
      wanted !== undefined && storing
        ? await restoreConversation(here.gateway, path, wanted)
        : undefined;
    here.active = restored ?? (await createConversation());
  }
  rememberSession(here.active.id);
  hold();
  emit({ type: "sessions" });
  void syncPolicy("server").then(() => refreshGateway());
}

/** Whether the conversation was paused; a function so control flow inside `send` does not narrow the flag away. */
function wasPaused(c: Conversation): boolean {
  return c.paused === true;
}

const send = createSend({
  // Module state the run must see as it changes arrives as a getter (send.ts).
  policy,
  orgModel: () => org.state.orgModel,
  orgRestricted: () => org.state.orgRestricted,
  account,
  policySync,
  settings,
  market: () => market,
  subagentPrefs,
  verifyStore,
  linkedDirs,
  usageLedger,
  recordUsage: (added) => {
    usage = addUsage(usage, added);
  },
  model,
  clientFor,
  gatewayModel,
  contextWindow,
  summaryModel,
  fallbackModels,
  extensionDirs,
  conventions,
  userMemory,
  userMemoryPath,
  standardsPrompt,
  rolePrompt,
  flowPrompt,
  tell,
  queuedLabel,
  shownAttachments,
  wasPaused,
  retire,
  applyFlow,
  delegateHost,
  permittedClients,
  askUser,
  saveConversation,
  uploadAudit,
  controlPlane: org.controlPlane,
  readableFiles,
  readIndexedFile,
  indexKey,
  embedder,
});

function clearQueue(c: Conversation): void {
  if (c.queue.length === 0) return;
  c.queue = [];
  tell(c, { type: "queue", items: [] });
}

const host: Host = {
  account,
  settings,
  marks,
  live,
  worktrees,
  subagentTrees,
  subagentPrefs,
  scheduleStore,
  verifyStore,
  permissions,
  linked: linkedDirs,
  usageLedger,
  policySync,
  presetPolicyKey,
  languageServersFile,
  serverAtStart,
  crashUrlAtStart: () => crashUrlAtStart,
  applyCrashUploads: () => crashReporter.setUploadToServer(settings.crashUploads),
  applyHotkey,
  resetAgentBrowser,
  memoryFile,
  userMemoryPath,
  storing: () => storing,
  policy,
  approval: () => approval,
  setApproval: (mode) => {
    approval = mode;
  },
  orgModel: () => org.state.orgModel,
  approvals,
  gatewayChoice: () => org.state.gatewayChoice,
  setGatewayChoice: (id) => {
    org.state.gatewayChoice = id;
  },
  languageServers: () => languageServers,
  setLanguageServers: (next) => {
    languageServers = next;
  },
  info,
  stats,
  settingsView,
  openWorkspace,
  focus,
  openWindow,
  serially,
  atStake,
  busy,
  send,
  tell,
  applyFlow,
  flowState,
  queuedLabel,
  shownAttachments,
  clearQueue,
  leave,
  createConversation,
  saveConversation,
  readConversation,
  deleteConversation,
  rememberSession,
  retire,
  delegateHost,
  syncMcp,
  writeServer,
  readServer,
  keyFingerprint,
  clientFor,
  extensionDirs,
  cores,
  refreshGateway,
  refreshGit,
  syncPolicy,
  projectCore,
  syncMcpProject: async (path) => {
    await syncMcpProject(path);
  },
  uploadAudit,
  spreadRules,
  spreadNetworkAllowance,
  giveLanguageServers,
  summaryModel,
  model,
  contextWindow,
};
registerAppIpc(host);
registerSessionIpc(host);
registerCollabIpc(host);
startScheduleTicker(host);
registerOrgIpc(host);
const groupMeetings = registerGroupIpc(host, model);
registerMeetingIpc(host, model, groupMeetings);
registerSettingsIpc(host);
registerWorkspaceIpc(host);
registerPanelIpc(settings);
registerExtrasIpc(
  () => !account.state.available && !policy().signed && !policy().managed,
  () => {
    const current = policy();
    return account.state.available && !current.signed ? undefined : current;
  },
);
handle("market:mcpReferences", async () => {
  const here = ctx();
  const core = here.gateway;
  const project = here.workspace;
  const rules = policy();
  if (!core || !project || rules.degraded || rules.project?.role === "none") return [];
  if (rules.managed && !rules.signed) return [];
  if (
    rules.signed &&
    (rules.extensions?.disabled ||
      !rules.extensions?.sources ||
      !rules.extensions.types?.includes("mcp"))
  )
    return [];
  // Only clients already known to the current project. Never lazily start a
  // signed-policy connector for this read-only authoring view.
  const clients = permittedClients(project, false);
  const configured = rules.signed
    ? (rules.mcpServers ?? []).map(({ name }) => ({ name, id: `org-${name}` }))
    : [
        ...settings
          .mcpServers()
          .filter((server) => server.enabled)
          .map(({ id, name }) => ({ id, name })),
        ...(market.magpie?.servers ?? []).map(({ id, name }) => ({ id, name })),
      ];
  const unique = [...new Map(configured.map((entry) => [entry.id, entry])).values()];
  const result = await referenceMetadata(unique, clients, (names) => core.hostTools(names)).catch(
    () => [],
  );
  if (here.gateway !== core || here.workspace !== project || policy() !== rules) return [];
  return result;
});
handle("market:runtimeSelection", async (session: unknown) => {
  const c = ctx().active;
  if (!c || c.id !== session) return null;
  const { selected, entry } = await selectedMcp(market, c, policy());
  return selected === null
    ? null
    : {
        id: selected.id,
        active:
          entry !== undefined && mcpAvailable(entry.content, permittedClients(c.project, false)),
      };
});
handle("market:useRuntime", async (id: unknown, session: unknown) => {
  const c = ctx().active;
  if (!c || c.id !== session) return { ok: false, code: "no-session" };
  if (c.running || c.runtimeChanging || c.rewinding) return { ok: false, code: "busy" };
  c.runtimeChanging = true;
  try {
    await c.boot;
    const still = () => ctx().active === c && !c.running && !c.rewinding;
    if (!still()) return { ok: false, code: "busy" };
    if (id === null) {
      await market.saveRuntimeSelection(c.project, c.id, "mcp", null);
      await c.core.recordExtension("mcp-selection", "runtimeCleared", "").catch(() => undefined);
      return { ok: true };
    }
    if (typeof id !== "string") return { ok: false, code: "inactive" };
    const mcp = (await market.activeRuntime("mcp", policy())).find((item) => item.id === id);
    if (mcp) {
      if (!still()) return { ok: false, code: "busy" };
      if (!mcpAvailable(mcp.content, permittedClients(c.project, false))) {
        return { ok: false, code: "unavailable" };
      }
      await market.saveRuntimeSelection(c.project, c.id, "mcp", { id: mcp.id, digest: mcp.digest });
      await market.runtimeEvent(mcp, "runtimeSelected", "mcp", c.core).catch(() => undefined);
      return { ok: true };
    }
    const sop = (await market.activeRuntime("sop", policy())).find((item) => item.id === id);
    if (!sop) return { ok: false, code: "inactive" };
    const corePolicy = await c.core.policy();
    if (!still()) return { ok: false, code: "busy" };
    if (!corePolicy.procedures.some((item) => item.id === sop.content.procedureId)) {
      return { ok: false, code: "unavailable" };
    }
    const identity = { id: sop.id, digest: sop.digest };
    await market.saveRuntimeSelection(c.project, c.id, "sop", identity);
    c.marketProcedure = identity;
    c.pendingFlow = undefined;
    c.flow = { mode: "sop", procedure: sop.content.procedureId, step: 0 };
    await applyFlow(c);
    if (!c.step) return { ok: false, code: "unavailable" };
    await market.runtimeEvent(sop, "runtimeSelected", "sop", c.core).catch(() => undefined);
    return { ok: true };
  } finally {
    delete c.runtimeChanging;
  }
});
const magpie = new Magpie({
  settings,
  pluginFile: join(
    app.isPackaged ? process.resourcesPath : app.getAppPath(),
    "magpie",
    "kaelvik.agent.js",
  ),
  market,
  signed: () => policy().signed,
  status: () => personalMcpEntry("kaelvik.magpie")?.status,
  changed: async () => {
    await syncMcp();
    emit({ type: "info", info: info() });
  },
});
market.magpie = magpie;
handle("market:magpie", (action: unknown, input: unknown) => magpie.run(action, input));
handle("attachments:spreadsheet", (bytes: unknown) => extractSpreadsheet(coreBinary(), bytes));

async function deleteConversation(id: unknown): Promise<void> {
  if (typeof id !== "string") return;
  forgetBrowsers(ctx(), id);
  const c = live.get(id);
  forgetCached(id);
  if (c !== undefined) {
    clearQueue(c);
    c.running?.abort();
    if (c === ctx().active) ctx().active = undefined;
    await retire(c);
  }
  const store = ctx().gateway;
  if (store !== undefined) await inStore(() => store.removeSession(id)).catch(() => undefined);
  // Its leftover writable-subagent worktrees go with it: nothing may merge them once it is gone.
  for (const tree of await subagentTrees.list(id)) {
    await subagentTrees.remove(tree).catch(() => undefined);
  }
  await marks.forget(id);
  if (ctx().active === undefined && ctx().workspace !== undefined)
    ctx().active = await createConversation();
  rememberSession(ctx().active?.id);
}

function createWindow(owner: WindowContext = ctx()): BrowserWindow {
  const shown = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 560,
    minHeight: 480,
    backgroundColor: "#17171a",
    autoHideMenuBar: true,
    ...(process.platform === "win32"
      ? {
          titleBarStyle: "hidden" as const,
          titleBarOverlay: {
            color: "#17171a",
            symbolColor: "#f2f2f3",
            height: 42,
          },
        }
      : process.platform === "darwin"
        ? {
            titleBarStyle: "hiddenInset" as const,
            trafficLightPosition: { x: 14, y: 13 },
          }
        : {}),
    webPreferences: {
      preload: join(here, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  owner.window = shown;
  const { webContents } = shown;
  // The window shows only the application's own page; links open in the system browser.
  webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  webContents.on("will-navigate", (event) => event.preventDefault());
  webContents.session.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );

  const devServer = process.env.ELECTRON_RENDERER_URL;
  const load = () => {
    if (!app.isPackaged && devServer !== undefined) {
      void shown.loadURL(devServer);
    } else {
      void shown.loadFile(join(here, "../renderer/index.html"));
    }
  };
  load();
  // A crashed or killed renderer takes nothing with it — every conversation's
  // state lives in this process — so the window reloads itself. Twice in quick
  // succession is a crash loop, and looping is worse than a window left still.
  let crashedAt = 0;
  webContents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit" || details.reason === "killed") return;
    const now = Date.now();
    if (now - crashedAt < 60_000) return;
    crashedAt = now;
    if (!shown.isDestroyed()) load();
  });
  shown.on("focus", () => {
    lastFocused = owner;
  });
  shown.on("closed", () => {
    owner.window = undefined;
    void closeContext(owner);
  });
  return shown;
}

/** The window the summoning key brings forward: the last one focused, else the first alive. */
let lastFocused: WindowContext | undefined;

function focus(here: WindowContext): void {
  const shown = here.window;
  if (shown === undefined || shown.isDestroyed()) return;
  if (shown.isMinimized()) shown.restore();
  shown.show();
  shown.focus();
}

/** (Re)registers the system-wide summoning key from the saved settings (FR-WS-06). */
function applyHotkey(): void {
  globalShortcut.unregisterAll();
  const hotkey = settings.hotkey;
  if (hotkey === undefined) return;
  const registered = globalShortcut.register(hotkey.accelerator, () => {
    const alive = (each: WindowContext) => each.window !== undefined && !each.window.isDestroyed();
    const here =
      lastFocused !== undefined && alive(lastFocused)
        ? lastFocused
        : contexts.find((each) => alive(each));
    if (here !== undefined) focus(here);
  });
  if (!registered)
    console.error(`The summoning key "${hotkey.accelerator}" could not be registered.`);
}

/** A new window on a project, in this process; one already showing it is brought forward instead. */
async function openWindow(path: string, fresh = false): Promise<void> {
  const already = windowWith(path);
  if (already !== undefined) {
    focus(already);
    if (fresh) sendTo(already, { type: "reveal", project: path, fresh: true });
    return;
  }
  const here = newContext();
  contexts.push(here);
  await runIn(here, async () => {
    await openWorkspace(path, fresh ? { fresh: true } : {}).catch((error: unknown) => {
      console.error("A window could not open its project:", error);
    });
    createWindow(here);
  });
}

/** A window has closed: what it had open stops, unless it was the last (quitting takes care of that). */
async function closeContext(here: WindowContext): Promise<void> {
  forgetBrowsers(here);
  if (contexts.every((each) => each.window === undefined)) {
    resetAgentBrowser();
    return;
  }
  const index = contexts.indexOf(here);
  if (index >= 0) contexts.splice(index, 1);
  const project = here.workspace;
  here.workspace = undefined;
  here.active = undefined;
  here.gateway = undefined;
  await Promise.all(
    [...live.values()]
      .filter((c) => c.home === here)
      .map(async (c) => {
        clearQueue(c);
        c.running?.abort();
        await retire(c);
      }),
  );
  if (project !== undefined) await releaseProjectCore(project);
}

/** `kaelvik <dir>` opens that project straight away. */
/** The directory the window was working in when it was last open. */
function rememberedWorkspace(): string | undefined {
  const memory = readMemory(join(app.getPath("userData"), "workspace.json"));
  return mayReopen(memory, memory.path) ? memory.path : undefined;
}

function startupWorkspace(argv: readonly string[] = process.argv): string | undefined {
  const positional = argv.slice(1).filter((arg) => !arg.startsWith("-"));
  // Unpackaged, the first positional argument is the application's own path.
  return positional
    .slice(app.isPackaged ? 0 : 1)
    .find((arg) => existsSync(arg) && statSync(arg).isDirectory());
}

// WebRTC's connectivity checks and peer traffic are UDP: they never pass
// through the session's request adjudication, so a page script could otherwise
// reach arbitrary hosts around the network policy. The handling policy is
// per-WebContents — the command-line switch full Chromium ignores — so it is
// pinned on every contents the moment it is created: with no UDP-capable
// proxy in play a peer connection never connects at all.
app.on("web-contents-created", (_event, contents) => {
  contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
});

// One process for every window: a second start hands its project to this one and exits.
const firstInstance = app.requestSingleInstanceLock();
if (!firstInstance) app.quit();
app.on("second-instance", (_event, argv, cwd) => {
  const given = startupWorkspace(
    argv.map((arg) => (arg.startsWith("-") ? arg : resolve(cwd, arg))),
  );
  if (given !== undefined) {
    void openWindow(resolve(given));
    return;
  }
  const last = contexts.findLast((each) => each.window !== undefined);
  if (last !== undefined) focus(last);
});

app.whenReady().then(async () => {
  if (!firstInstance) return;
  // Tests on a Linux machine without a keyring: an unpackaged build may be told to wrap the
  // conversation key with Chromium's fixed key, so storing can be tested at all. Never in a release.
  if (
    !app.isPackaged &&
    process.platform === "linux" &&
    process.env.KAELVIK_E2E_PLAIN_KEY === "1"
  ) {
    safeStorage.setUsePlainTextEncryption(true);
    sealPlaintext();
  }
  // Chromium's wrapping key reaches "Local State" asynchronously after the first
  // encryptString; start that wait now so the first sealed write does not stall on it.
  void sealDurable();
  // The first time, the model in .env becomes the first configured model; after that the settings page is the place.
  const { KAELVIK_MODEL_BASE_URL, KAELVIK_MODEL_NAME, KAELVIK_MODEL_API_KEY } = process.env;
  await settings.load(
    KAELVIK_MODEL_BASE_URL && KAELVIK_MODEL_NAME && KAELVIK_MODEL_API_KEY
      ? {
          name: KAELVIK_MODEL_NAME,
          baseUrl: KAELVIK_MODEL_BASE_URL,
          model: KAELVIK_MODEL_NAME,
          apiKey: KAELVIK_MODEL_API_KEY,
          contextTokens: Number(process.env.KAELVIK_MODEL_CONTEXT_TOKENS) || 128_000,
          ...(process.env.KAELVIK_MODEL_VISION === "1" ? { vision: true } : {}),
        }
      : undefined,
  );
  // Crash dumps are always collected locally (ADR 0089); whether they upload
  // is a settings toggle applied at runtime, the endpoint read once here.
  crashReporter.start({ submitURL: settings.crash?.url ?? "about:blank", compress: true });
  crashReporter.setUploadToServer(settings.crashUploads);
  crashUrlAtStart = settings.crash?.url ?? "";
  applyHotkey();
  void syncMcp();
  await subagentPrefs.load();
  await account.restore();
  await refreshGateway();
  await magpie.reconcile();
  setInterval(() => void magpie.tick().catch(() => undefined), 15 * 60_000).unref();
  const initial = startupWorkspace() ?? rememberedWorkspace();
  if (initial !== undefined) {
    await openWorkspace(resolve(initial));
  }
  createWindow();
  watchUpdates((version) => {
    updateReady = version;
    emit({ type: "update" });
  });
});
app.on("window-all-closed", () => {
  for (const c of live.values()) c.running?.abort();
  // Every core is asked to stop before the application goes.
  void writesDone()
    .then(() => {
      leaving = true;
      return Promise.allSettled(cores().map((core) => core.close()));
    })
    .finally(() => app.quit());
});
