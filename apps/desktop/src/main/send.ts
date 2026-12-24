import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

import {
  type ApprovalAnswer,
  type ApprovalRequest,
  type CoreGateway,
  classify,
  codeIndexPathFor,
  createVerifier,
  type DelegateHost,
  type Embedder,
  environmentPrompt,
  expandCommand,
  frontMatter,
  guardEmbedder,
  guardModel,
  indexPathFor,
  type KnowledgeHit,
  limited,
  loadAgents,
  loadCommands,
  loadHooks,
  loadProjectVerify,
  loadSkills,
  type McpClient,
  MEMORY_FILE,
  memoryGate,
  runEventHooks,
  runsApart,
  type SubagentOptions,
  skillsPrompt,
  spansForNotice,
  systemPrompt,
  VisualChecker,
  withBrowser,
  withCodeSearch,
  withDeferredTools,
  withDelegate,
  withDemask,
  withHooks,
  withKnowledge,
  withLayeredConventions,
  withMcp,
  withMemory,
  withRepoIndex,
  withSearch,
  withSkills,
  withSubagent,
  withTodos,
  withVisual,
  withWeb,
} from "@kaelvik/agent-runtime";
import {
  emptyUsage,
  estimateTokens,
  type Message,
  type ModelClient,
  runAgent,
  Steering,
  type ToolGateway,
  type Usage,
  type UserMessage,
} from "@kaelvik/engine";
import { type MaskedSpan, Redactor } from "@kaelvik/protocol";
import { app } from "electron";

import type { Attachment, PolicyInfo, SessionEvent } from "../shared.js";
import type { Account } from "./account.js";
import { browserFor } from "./agent-browser.js";
import { budgetGate } from "./budget.js";
import { type Conversation, emit, ownerOf, type Queued, runForProject } from "./context.js";
import { hookDebug } from "./hook-debug.js";
import { enforceHoronRules, hasHoronGuard } from "./horon-sync-host.js";
import { t } from "./i18n.js";
import type { LinkedDirs } from "./linked.js";
import type { Market } from "./market.js";
import {
  marketGuard,
  marketMcpFilter,
  marketSpecialists,
  validMarketProcedure,
} from "./market-runtime.js";
import { hasMeetingPlan, type MeetingTurn, runMeetingChild } from "./meeting-turn.js";
import { readMentions, refusedNotice } from "./mentions.js";
import type { PolicySync } from "./policy-sync.js";
import { RunMeter } from "./run-meter.js";
import { type ModelPrices, RunSpend } from "./run-spend.js";
import { completeHistory } from "./session-history.js";
import type { StoredSession } from "./sessions.js";
import type { ModelProfile, SettingsStore } from "./settings.js";
import { DEFAULT_DLP, resolveDlp } from "./settings.js";
import { EXTENSION_NAME } from "./settings-ipc.js";
import { storeHeld } from "./store-queue.js";
import type { SubagentPrefsStore } from "./subagent-prefs.js";
import type { UsageLedger } from "./usage-ledger.js";
import type { VerifyStore } from "./verify-settings.js";

const PLATFORM =
  process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux";

/** Conversations whose session-start hooks already ran. */
const hookSessions = new WeakSet<Conversation>();
/** Conversations whose next run is a stop hook's one continuation. */
const hookContinuations = new WeakSet<Conversation>();

/** Tools that change nothing, so several may run at once. */
const LOOKING = new Set([
  "file_read",
  "file_list",
  "file_search",
  "file_find",
  "symbol_search",
  "repo_outline",
  "codebase_search",
  "explore",
  "web_fetch",
  "web_search",
  "kb_search",
  "skill",
  "tool_search",
]);

/** The organization's relayed model, as `syncPolicy` last described it. */
export interface OrgModel {
  model: string;
  contextTokens: number;
  /** The models the person may choose for this project. */
  models: {
    id: string;
    name: string;
    contextTokens: number;
    inputPrice: number;
    outputPrice: number;
    cacheReadPrice?: number;
    cacheWritePrice?: number;
  }[];
}

/**
 * What `send` needs from the main process around it. Values that module code
 * reassigns (`policy`, the organization's model, the usage total) arrive as
 * functions so the run always sees the current one; everything else is a
 * stable store or helper created at start-up.
 */
export interface SendDeps {
  policy: () => PolicyInfo;
  orgModel: () => OrgModel | undefined;
  orgRestricted: () => boolean;
  account: Account;
  policySync: PolicySync;
  settings: SettingsStore;
  /** `extras-ipc` fills this in when the IPC layer registers, after module load. */
  market: () => Market;
  subagentPrefs: SubagentPrefsStore;
  verifyStore: VerifyStore;
  linkedDirs: LinkedDirs;
  usageLedger: UsageLedger;
  /** Files a finished run's tokens into the app-wide total. */
  recordUsage: (added: Usage) => void;
  model: (effort?: "low" | "medium" | "high", modelId?: string) => ModelClient | undefined;
  clientFor: (
    profile: Pick<
      ModelProfile,
      "baseUrl" | "model" | "apiKey" | "effort" | "protocol" | "maxOutputTokens" | "vision" | "name"
    >,
  ) => ModelClient;
  gatewayModel: () =>
    | {
        id: string;
        name: string;
        contextTokens: number;
        inputPrice: number;
        outputPrice: number;
        cacheReadPrice?: number;
        cacheWritePrice?: number;
      }
    | undefined;
  contextWindow: () => number;
  summaryModel: () => ModelClient | undefined;
  fallbackModels: (
    effort?: "low" | "medium" | "high",
  ) => { client: ModelClient; profile: ModelProfile }[];
  extensionDirs: (
    kind: "skills" | "commands" | "agents",
    root?: string,
  ) => { path: string; source: string }[];
  conventions: (root: string) => { file: string; text: string } | undefined;
  userMemory: () => { file: string; text: string } | undefined;
  userMemoryPath: () => string;
  standardsPrompt: () => string;
  rolePrompt: () => string;
  flowPrompt: (c: Conversation) => string;
  tell: (c: Conversation, event: SessionEvent) => void;
  queuedLabel: (item: Queued) => { id: string; label: string; steer?: true };
  shownAttachments: (attachments: readonly Attachment[]) => {
    images?: string[];
    files?: string[];
  };
  wasPaused: (c: Conversation) => boolean;
  retire: (c: Conversation, keepBrowser?: boolean) => Promise<void>;
  applyFlow: (c: Conversation) => Promise<void>;
  delegateHost: (
    c: Conversation,
    wrap?: (gateway: ToolGateway, root: string) => ToolGateway,
  ) => DelegateHost;
  permittedClients: (project: string, start?: boolean) => McpClient[];
  askUser: (
    c: Conversation,
    request: ApprovalRequest,
    signal: AbortSignal,
  ) => Promise<ApprovalAnswer>;
  saveConversation: (
    c: Conversation,
    session: StoredSession,
    messages: readonly Message[],
    withdraw?: boolean,
  ) => Promise<boolean>;
  uploadAudit: () => void;
  readableFiles: (root: string) => Promise<{ files: string[]; truncated: boolean }>;
  readIndexedFile: (
    root: string,
    path: string,
    known: { size: number; mtimeMs: number } | undefined,
    maxBytes: number,
  ) => Promise<
    | { size: number; mtimeMs: number; text: string; unchanged?: false }
    | { size: number; mtimeMs: number; unchanged: true; text?: undefined }
    | undefined
  >;
  indexKey: () => Promise<Buffer | undefined>;
  embedder: (core: CoreGateway) => Embedder | undefined;
  /**
   * A call to the control plane as the signed-in person; the knowledge base
   * search goes through it. Throws when there is no server to reach.
   */
  controlPlane: <T>(method: "GET" | "POST", path: string, body?: unknown) => Promise<T>;
}

/** The conversation's main loop, created once with what it needs from the main process. */
export function createSend(
  deps: SendDeps,
): (
  c: Conversation,
  text: string,
  attachments?: Attachment[],
  meeting?: MeetingTurn,
) => Promise<void> {
  const {
    account,
    policySync,
    settings,
    subagentPrefs,
    verifyStore,
    linkedDirs,
    usageLedger,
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
    controlPlane,
    readableFiles,
    readIndexedFile,
    indexKey,
    embedder,
  } = deps;

  /**
   * What one message of the person's becomes for the model: its text, the
   * files attached or `@name`d in it, and its pictures. The first message of a
   * run and one taken in while the run is at work are built the same way.
   */
  const compose = async (
    c: Conversation,
    text: string,
    attachments: readonly Attachment[],
    signal: AbortSignal,
  ): Promise<UserMessage> => {
    const images = attachments.flatMap((item) =>
      item.kind === "image" ? [{ mediaType: item.mediaType, data: item.data }] : [],
    );
    // A file `@name`d in the message is read by the security core, under the same
    // rules, protections and approvals as the agent's own reads.
    const mentioned = await readMentions(text, c.root, c.core, signal);
    if (mentioned.refused.length > 0) {
      tell(c, { type: "notice", text: refusedNotice(mentioned.refused) });
    }
    // A text file travels inside the message, marked off from what the person typed; so does a file `@name`d in it.
    const content =
      text +
      [...attachments, ...mentioned.attachments]
        .flatMap((item) =>
          item.kind === "file"
            ? [`\n\n<attached-file name="${item.name}">\n${item.text}\n</attached-file>`]
            : [],
        )
        .join("") +
      // Pictures reach the model as bare bytes before the text, so the text
      // must say which ordinal each chip's name belongs to; without this the
      // person cannot point the model at one of several pictures.
      (() => {
        const legend: string[] = [];
        for (const item of attachments) {
          if (item.kind === "image") legend.push(`image ${legend.length + 1}: ${item.name}`);
        }
        return legend.length === 0
          ? ""
          : `\n\n<attached-images>\n${legend.join("\n")}\n</attached-images>`;
      })();
    return { role: "user", content, ...(images.length === 0 ? {} : { images }) };
  };

  const turn = async (
    c: Conversation,
    text: string,
    attachments: Attachment[],
    meeting?: MeetingTurn,
  ): Promise<void> => {
    const tell: SendDeps["tell"] = (current, event) => {
      if (meeting && event.type === "run_end") meeting.end = event;
      deps.tell(current, event);
    };
    const child = meeting?.mode === "read" || meeting?.mode === "write" ? meeting.mode : undefined;
    const market = deps.market();
    if (c.runtimeChanging) throw new Error(t("main.market.runtimeBusy"));
    if (c.marketProcedure && !(await validMarketProcedure(market, c, deps.policy()))) {
      await applyFlow(c);
      throw new Error(t("main.market.runtimeRevoked"));
    }
    if (settings.magpie) await market.magpie?.reconcile();
    // Read once: the snapshot stands for the whole run.
    const policy = deps.policy();
    const orgModel = deps.orgModel();
    const orgRestricted = deps.orgRestricted();
    // Outbound checking (FR-SE-02): every client this run uses is wrapped so
    // credentials, personal details, private addresses and the organization's
    // own names are masked before anything leaves for a model — the run's
    // policy snapshot names those destinations.
    // A signed policy's masking rule outranks or joins the person's own
    // setting (resolveDlp); the redactor is the conversation's — its
    // placeholders are put back where a file tool's arguments quote them
    // (withDemask below).
    const maskMode = resolveDlp(policy.dlp, settings.dlp ?? DEFAULT_DLP);
    const maskKey = JSON.stringify(maskMode);
    if (c.dlpMode !== maskKey || c.redactor === undefined) {
      c.dlpMode = maskKey;
      c.redactor = new Redactor(maskMode);
    }
    const guard = {
      internalDomains: () => maskMode.domains ?? [],
      redactor: c.redactor,
      onRedaction: (_count: number, spans: MaskedSpan[]) =>
        tell(c, { type: "masked", ...spansForNotice(spans) }),
    };
    const spend = new RunSpend();
    const guarded = (inner: ModelClient, rates: (ModelPrices & { name: string }) | undefined) => {
      const client = spend.track(guardModel(inner, guard), rates);
      if (!c.marketProcedure && meeting?.tokenLimit === undefined) return client;
      return {
        ...(client.vision === undefined ? {} : { vision: client.vision }),
        ...(client.name === undefined ? {} : { name: client.name }),
        async *stream(request: Parameters<ModelClient["stream"]>[0], signal: AbortSignal) {
          if (meeting?.tokenLimit !== undefined) {
            const used = spend.usage.inputTokens + spend.usage.outputTokens;
            const estimate = estimateTokens(request.messages, request.system);
            if (used + estimate + 64 > meeting.tokenLimit || usageLedger.incomplete)
              throw new Error(t("main.budget.over"));
          }
          if (c.marketProcedure && !(await validMarketProcedure(market, c, deps.policy()))) {
            throw new Error(t("main.market.runtimeRevoked"));
          }
          yield* client.stream(request, signal);
        },
      };
    };
    // Anything the person sends carries on: a paused conversation is resumed.
    c.paused = false;
    if (c.missing > 0 && !(await completeHistory(c))) {
      throw new Error(t("main.session.readFail"));
    }
    const images = attachments.flatMap((item) =>
      item.kind === "image" ? [{ mediaType: item.mediaType, data: item.data }] : [],
    );
    const selected = meeting?.modelId;
    const raw = model(c.effort, selected);
    if (c.running !== undefined) {
      // What was attached waits with the message and goes out with it.
      c.queue.push({ id: randomUUID(), text, attachments });
      tell(c, { type: "queue", items: c.queue.map(queuedLabel) });
      return;
    }
    const started = { type: "dequeued" as const, text, ...shownAttachments(attachments) };
    tell(c, started);
    // This run answers a stop hook's report rather than the person: one
    // continuation, never a hook talking to itself forever. Consumed as early
    // as a run can start, so an erroring-out attempt never leaves the mark on
    // a later message of the person's.
    const hookContinuation = hookContinuations.delete(c);
    if (policy.project?.role === "none") {
      tell(c, {
        type: "run_end",
        reason: "error",
        messages: c.history,
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
        error: t("main.policy.notMember", { name: policy.project.name }),
      });
      return;
    }
    if (raw === undefined) {
      const reason =
        orgRestricted && account.token !== undefined
          ? t("main.policy.confidential", {
              name: policy.project?.name ?? policy.project?.key ?? "",
            })
          : policySync.configured && account.token === undefined
            ? t("main.policy.signinOrAdd")
            : t("main.policy.noModel");
      tell(c, {
        type: "run_end",
        reason: "error",
        messages: c.history,
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
        error: reason,
      });
      return;
    }
    const relayed = orgModel !== undefined && account.token !== undefined;
    const main = relayed
      ? (orgModel.models.find((item) => item.id === selected) ??
        gatewayModel() ?? { name: orgModel.model, contextTokens: orgModel.contextTokens })
      : selected
        ? settings.byId(selected)
        : settings.profile("main");
    if (images.length > 0 && !relayed && settings.profile("main")?.vision !== true) {
      tell(c, {
        type: "run_end",
        reason: "error",
        messages: c.history,
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
        error: t("main.vision.notMarked", { name: settings.profile("main")?.name ?? "" }),
      });
      return;
    }
    // Running from here on: the hooks below await, and while they do a second
    // message must queue behind this run and the stop control must exist.
    const controller = new AbortController();
    c.running = controller;
    const steering = new Steering();
    c.steering = steering;
    /** How the run ended, when it ended: the queue only flushes on a real finish or a steer. */
    let endReason: string | undefined;
    /** What a stop hook asked the run to go back and finish, if anything. */
    let hookFollowUp: string | undefined;
    let ending: Extract<SessionEvent, { type: "run_end" }> | undefined;
    const meter = new RunMeter();
    let stopTracking: (() => void) | undefined;
    const debug = hookDebug.begin(
      { project: c.project, sessionId: c.id },
      async () => {
        const current = deps.policy();
        if (account.state.available || current.signed || current.managed || current.degraded)
          return false;
        const rules = await market.state();
        return !rules.disabled && !rules.managed && rules.types === undefined;
      },
      () => controller.abort(),
    );
    // From here on the conversation counts as running, including prompt and stop hooks.
    try {
      c.base = c.history.length;
      c.replay = [started];
      const ruleRoots = () => [c.project, ...c.core.workspaceRoots, ...linkedDirs.of(c.project)];
      const horonGuard = (tool: string) => enforceHoronRules(c, { name: tool }, deps.policy);
      const hookOptions = {
        debug,
        marketGuard: marketGuard(market, c, deps.policy, debug, horonGuard),
        marketGuardRecheck: marketGuard(market, c, deps.policy, undefined, horonGuard),
        recheckGuard: async (name: string) => (hasHoronGuard(c) ? horonGuard(name) : undefined),
        beforeInvoke: async (name: string) =>
          (await c.core.list()).some((tool) => tool.name === name) ||
          (await c.core.hostTools([name], true)).includes(name),
        recordMemoryVeto: (id: string | undefined) => c.core.recordMemoryVeto(id),
        memoryGuard: memoryGate(app.getPath("userData"), ruleRoots, c.redactor),
        hooks: policy.signed ? (policy.hooks ?? []) : await loadHooks(app.getPath("userData")),
        cwd: c.root,
        sessionId: c.id,
        record: (what: string, detail: string) =>
          void c.core.recordFetch(what, detail).catch(() => undefined),
      };
      const preCancelled = () => {
        if (!controller.signal.aborted) return false;
        tell(c, { type: "run_end", reason: "aborted", messages: c.history, usage: emptyUsage() });
        return true;
      };
      // A session starts once per conversation, before its first run; what its
      // hooks print joins the first message as context.
      if (!hookSessions.has(c)) {
        const outcomes = await runEventHooks("session_start", {}, hookOptions, controller.signal);
        if (preCancelled()) return;
        hookSessions.add(c);
        const context = outcomes
          .filter((outcome) => outcome.code === 0 && outcome.stdout !== "")
          .map((outcome) => outcome.stdout);
        if (context.length > 0) {
          text = `${text}

<session-context>
${context.join("\n\n")}
</session-context>`;
        }
      }
      // A prompt hook may refuse the submission outright; what the rest print
      // joins it as context, marked off from what the person typed.
      {
        const outcomes = await runEventHooks(
          "prompt",
          { prompt: text },
          hookOptions,
          controller.signal,
        );
        if (preCancelled()) return;
        const refusal = outcomes.find((outcome) => outcome.code !== 0);
        if (refusal !== undefined) {
          tell(c, {
            type: "run_end",
            reason: "error",
            messages: c.history,
            usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
            error: t("main.hooks.refused", {
              reason: refusal.stderr || refusal.hook.command,
            }),
          });
          return;
        }
        const context = outcomes
          .filter((outcome) => outcome.code === 0 && outcome.stdout !== "")
          .map((outcome) => outcome.stdout);
        if (context.length > 0) {
          text = `${text}

<hook-context>
${context.join("\n\n")}
</hook-context>`;
        }
      }
      if (preCancelled()) return;
      c.title ||= text.replace(/\s+/g, " ").slice(0, 40);
      emit({ type: "sessions" });
      await c.boot;
      stopTracking = usageLedger.track(spend, c.project, c.id, () => ({
        ...meter.timing(),
        modelCalls: spend.calls,
      }));
      const budget = budgetGate(
        c,
        settings.budgets,
        usageLedger,
        controller.signal,
        (question, options) =>
          askUser(
            c,
            {
              tool: "ask_question",
              target: question,
              reason: question,
              confined: false,
              network: policy.network.state,
              options,
            },
            controller.signal,
          ),
      );
      const client = guarded(raw, main);
      let chosen = client;
      let ran = main;
      let window = main?.contextTokens ?? contextWindow();
      const quick = settings.profile("quick");
      if (
        !meeting &&
        settings.auto &&
        quick !== undefined &&
        // Pictures go to the main model, which is the one marked as able to see.
        images.length === 0 &&
        !(orgModel !== undefined && account.token !== undefined)
      ) {
        // The request is judged with the last few exchanges as context, so a terse
        // follow-up like "go ahead" inherits the difficulty of what it answers.
        const recent = c.history.slice(-6).flatMap((message) => {
          if (message.role === "user") return [`person: ${message.content}`];
          if (message.role === "assistant") {
            const said = message.content
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join(" ");
            return said === "" ? [] : [`agent: ${said}`];
          }
          return [];
        });
        // Routing also spends tokens; an exhausted cap must stop it before the first request.
        const blocked = await budget?.();
        if (blocked !== undefined) {
          tell(c, {
            type: "run_end",
            reason: "budget",
            messages: c.history,
            usage: emptyUsage(),
            error: blocked,
          });
          return;
        }
        const route = await classify(
          guarded(clientFor(quick), quick),
          text,
          controller.signal,
          recent,
        );
        const profile = route.level === "simple" ? quick : settings.profile("main");
        if (profile !== undefined) {
          chosen = guarded(clientFor(profile), profile);
          ran = profile;
          window = profile.contextTokens;
          tell(c, { type: "routed", model: profile.name, reason: route.reason });
        }
      }
      const commands = await loadCommands(extensionDirs("commands", c.project));
      if (!meeting) text = expandCommand(text, commands);
      const first: UserMessage & { meetingPlan?: true; meetingTask?: string } = meeting
        ? { role: "user", content: text, meetingTask: meeting.taskId }
        : await compose(c, text, attachments, controller.signal);
      if (meeting?.mode === "plan" || (c.flow.mode === "plan" && hasMeetingPlan(c.history)))
        first.meetingPlan = true;
      const messages: Message[] = [
        ...c.history,
        // A stop hook's continuation is the machine talking, not the person:
        // marked so it never burns the window in which outside content asks.
        ...(hookContinuation === true ? [{ ...first, continuation: true }] : [first]),
      ];
      // Pictures go only to a model marked as able to see: the test the first message passed.
      const sees = relayed || settings.profile("main")?.vision === true;
      /**
       * Queued messages the person asked to have delivered at once: taken in
       * at the run's next step, in the order they wait, and shown in the
       * thread as they go. One the model could not read stays queued, where
       * its own turn says why.
       */
      const incoming = async (): Promise<UserMessage[]> => {
        const taken = c.queue.filter(
          (item) =>
            item.steer === true &&
            (sees || item.attachments.every((held) => held.kind !== "image")),
        );
        if (taken.length === 0) return [];
        for (const item of taken) c.queue.splice(c.queue.indexOf(item), 1);
        tell(c, { type: "queue", items: c.queue.map(queuedLabel) });
        const delivered: UserMessage[] = [];
        for (const item of taken) {
          // A message steered in mid-run is a submission like any other: the
          // prompt hooks see it, and what they print joins it as context. One
          // they refuse goes back to the queue, where its own turn says why.
          const outcomes = await runEventHooks(
            "prompt",
            { prompt: item.text },
            hookOptions,
            controller.signal,
          );
          const refusal = outcomes.find((outcome) => outcome.code !== 0);
          if (refusal !== undefined) {
            delete item.steer;
            c.queue.unshift(item);
            tell(c, { type: "queue", items: c.queue.map(queuedLabel) });
            tell(c, {
              type: "notice",
              text: t("main.hooks.refused", {
                reason: refusal.stderr || refusal.hook.command,
              }),
            });
            continue;
          }
          const context = outcomes
            .filter((outcome) => outcome.code === 0 && outcome.stdout !== "")
            .map((outcome) => outcome.stdout);
          tell(c, { type: "steer_delivered", id: item.id });
          const steered =
            context.length === 0
              ? item.text
              : `${item.text}\n\n<hook-context>\n${context.join("\n\n")}\n</hook-context>`;
          delivered.push(
            await compose(c, expandCommand(steered, commands), item.attachments, controller.signal),
          );
        }
        return delivered;
      };
      const now = Date.now();
      const title = text.replace(/\s+/g, " ").slice(0, 40);
      c.session ??= {
        id: c.id,
        title,
        // The conversation's own project, not whichever workspace the calling
        // window shows: a timed task can fire for a project no window has open.
        workspace: c.project,
        createdAt: now,
        updatedAt: now,
        messages: [],
      };
      const session = c.session;
      // The person's message is part of the conversation the moment it is
      // sent, so it is stored before the run starts: a force-quit or a crash
      // before the first turn ends must not lose what was already sent. An
      // abort before any answer still hands it back to the composer — the
      // withdrawal below rewrites the store then, as it always has.
      c.history = messages;
      void saveConversation(c, session, messages);
      // The task list is the conversation's own; everything else goes to the security core.
      const core = c.core;
      // What the submission stamps on the commit it pushes for review (FR-CR-05).
      void core.setSubmitContext({ session: c.id, model: ran?.name ?? "" }).catch(() => undefined);
      const skills = await loadSkills(extensionDirs("skills", c.project));
      // Skill extensions are the market's declarative kind: signed, hash-verified
      // markdown and nothing else — installing one never runs market code. They join
      // the person's own skills; project and personal skills of the same name win,
      // so a person can always override what the market brought.
      for (const extension of await market.activeSkills()) {
        const { fields, body } = frontMatter(extension.content);
        const name = EXTENSION_NAME.test(fields.name ?? "")
          ? (fields.name as string)
          : extension.id.replace(/[^a-z0-9_-]/gi, "-").slice(0, 64);
        if (skills.some((skill) => skill.name === name)) continue;
        skills.push({
          name,
          description: (fields.description ?? body.trim().split("\n")[0] ?? "").slice(0, 400),
          body: body.trim().slice(0, 40_000),
          source: `extension ${extension.id}`,
        });
      }
      for (const skill of market.magpie?.skills ?? []) {
        if (!skills.some((known) => known.name === skill.name)) skills.push(skill);
      }
      skills.sort((a, b) => a.name.localeCompare(b.name));
      const agents = await loadAgents(extensionDirs("agents", c.project));
      const marketAgentOptions = await marketSpecialists(market, c, deps.policy, agents);
      const initialMcp = await market.runtimeSelection(c.project, c.id, "mcp");
      const browser = browserFor(c, settings.browserPersist);
      // Made per run: it remembers the baselines as they were when the run began, so one changed
      // behind its back during the run fails its check. Accepting a new baseline is always asked.
      const visual = browser.available
        ? new VisualChecker({
            root: c.root,
            browser,
            record: (what, detail) => void core.recordFetch(what, detail).catch(() => undefined),
            approve: async (request, signal) => {
              const answer = await askUser(
                c,
                {
                  tool: "visual_baseline",
                  target: request.files.join(", ").slice(0, 300),
                  reason: t("main.visual.reason", {
                    n: request.files.length,
                    note: request.reason,
                  }),
                  confined: true,
                  network: policy.network.state,
                  // Even in automatic mode: a baseline decides what later checks call correct.
                  forced: true,
                },
                signal,
              );
              return typeof answer === "object" ? answer.approved !== false : answer !== false;
            },
            // The project's development server, when its pages do not answer: judged and confined like any command.
            runner: core,
            images: () => chosen.vision !== false,
          })
        : undefined;
      const withVisualChecks = (inner: ToolGateway): ToolGateway =>
        visual === undefined ? inner : withVisual(inner, visual, browser);
      const subagentOptions: SubagentOptions = {
        ...marketAgentOptions,
        ...(child && budget ? { budget } : {}),
        // Investigations go to the model given that job; under the organization's gateway there is only the one.
        model: () => {
          if (meeting?.group && selected) return { client, name: main?.name ?? selected };
          const profile = settings.profile("explore");
          return orgModel !== undefined && account.token !== undefined
            ? { client, name: gatewayModel()?.name ?? orgModel.model }
            : profile === undefined
              ? { client, name: "" }
              : { client: guarded(clientFor(profile), profile), name: profile.name };
        },
        platform: PLATFORM,
        maxInputTokens: settings.profile("explore")?.contextTokens ?? contextWindow(),
        onProgress: (id, text) => tell(c, { type: "subagent_progress", id, text }),
        // A subagent's own calls face the same step permissions and mark the
        // same untrusted-content window: what it reads outside flows back here.
        limits: core,
        onStop: async ({ task, result, isError }) => {
          await runEventHooks(
            "subagent_stop",
            { task: task.slice(0, 2000), result: result.slice(0, 20_000), isError },
            hookOptions,
            controller.signal,
          ).catch(() => undefined);
        },
      };
      // Instruction layers are injected once per conversation across the main chain and every subagent.
      if (c.conventionLayers === undefined) c.conventionLayers = new Set<string>();
      const conventionLayers = c.conventionLayers;
      // Writable subagents, when offered, sit outside the read-only ones so named specialists never see them.
      const delegating = (inner: ToolGateway): ToolGateway =>
        subagentPrefs.value.writable
          ? withDelegate(
              inner,
              subagentOptions,
              // The person's or organization's hooks see a subagent's calls as they see the conversation's.
              {
                ...delegateHost(c, (gateway, root) =>
                  withHooks(
                    withDemask(
                      withLayeredConventions(gateway, root, undefined, conventionLayers),
                      c.redactor,
                    ),
                    { ...hookOptions, cwd: root, beforeInvoke: async () => true },
                  ),
                ),
                manualReview: child === "write",
              },
              agents,
            )
          : inner;
      // The tool chain, assembled inside out: each wrapper sees every call the
      // ones inside it see, in the order written. `limited` stays outermost so
      // nothing reaches a tool the core has not cleared, and `withHooks` just
      // inside it so a hook never runs for a call that will not happen.
      let assembled: ToolGateway = withLayeredConventions(
        core,
        c.root,
        undefined,
        conventionLayers,
      );
      assembled = withTodos(assembled);
      assembled = withKnowledge(assembled, {
        // The organization's knowledge base answers only while someone is signed in.
        search:
          account.token === undefined
            ? undefined
            : async (query) => {
                const answer = await controlPlane<{
                  results: KnowledgeHit[];
                }>("GET", `/v1/knowledge/search?q=${encodeURIComponent(query)}`);
                return answer.results;
              },
        record: (query, detail) =>
          void core.recordFetch(`kb: ${query}`, detail).catch(() => undefined),
      });
      assembled = withRepoIndex(assembled, {
        root: c.root,
        store: indexPathFor(app.getPath("userData"), c.root),
        listFiles: () => readableFiles(c.root),
        readFile: (path, known, maxBytes) => readIndexedFile(c.root, path, known, maxBytes),
      });
      assembled = withCodeSearch(assembled, {
        root: c.root,
        store: codeIndexPathFor(app.getPath("userData"), c.root),
        key: await indexKey(),
        listFiles: () => readableFiles(c.root),
        readFile: (path, known, maxBytes) => readIndexedFile(c.root, path, known, maxBytes),
        embedder: () => {
          const inner = embedder(core);
          return inner === undefined ? undefined : guardEmbedder(inner, guard);
        },
        record: (what, detail) => void core.recordFetch(what, detail).catch(() => undefined),
      });
      assembled = withMemory(assembled, MEMORY_FILE, userMemoryPath());
      assembled = withSkills(assembled, skills);
      assembled = withWeb(assembled, {
        allowed: (host, url) => core.networkAllows(host, url),
        record: (url, detail) => void core.recordFetch(url, detail).catch(() => undefined),
        fetch,
      });
      assembled = withSearch(assembled, {
        config: () => settings.search,
        // The service is the person's own choice; under an organization's policy it must also be on its list.
        allowed: async (endpoint) =>
          !policy.signed || core.networkAllows(new URL(endpoint).hostname, endpoint),
        record: (query, detail) =>
          void core.recordFetch(`search: ${query}`, detail).catch(() => undefined),
        fetch,
      });
      assembled = withBrowser(assembled, browser);
      assembled = withVisualChecks(assembled);
      assembled = withMcp(assembled, {
        // Personal servers are off under a signed policy; the policy's own servers are offered instead.
        clients: async () =>
          permittedClients(
            c.project,
            initialMcp === null && (await market.runtimeSelection(c.project, c.id, "mcp")) === null,
          ),
        filter: () => marketMcpFilter(market, c, deps.policy(), initialMcp),
        approve: async (request, signal) =>
          await askUser(
            c,
            {
              ...request,
              confined: request.confined === true,
              network: request.confined === true ? policy.network.state : "open",
              // Confinement makes the process safer, not the outside content trustworthy:
              // even in automatic mode every MCP call is still put to the person.
              forced: true,
            },
            signal,
          ),
        record: (tool, target, decision, detail) =>
          void core.recordExternal(tool, target, decision, detail).catch(() => undefined),
      });
      // A read-only subagent's own calls run over the hooked chain, so the
      // person's before_tool hooks see them the way they see the conversation's.
      if (!meeting?.group || child === "read")
        assembled = withSubagent(assembled, subagentOptions, agents, (inner) =>
          withHooks(inner, {
            ...hookOptions,
            memoryGuard: memoryGate(app.getPath("userData"), ruleRoots),
          }),
        );
      // File-tool arguments quoting a masked span get the original put back
      // here — before any host tool or the core sees them.
      assembled = withDemask(assembled, c.redactor);
      if (!meeting?.group || child === "write") assembled = delegating(assembled);
      assembled = withDeferredTools(assembled, { active: c.deferredTools });
      assembled = withHooks(assembled, hookOptions);
      const tools = limited(assembled, core);
      const found = conventions(c.root);
      const personal = userMemory();
      // The project file is read once per run; the agent's own edits to it apply from the next one.
      const verifying = await verifyStore.get();
      const projectVerify = loadProjectVerify(c.root);
      const verify = verifying.enabled
        ? createVerifier({
            root: c.root,
            // The conversation's own core: the checks are confined, judged and audited like the agent's commands.
            runner: core,
            settings: verifying,
            ...(projectVerify === undefined ? {} : { project: projectVerify }),
            record: (command, decision, detail) =>
              void core.recordVerification(command, decision, detail).catch(() => undefined),
            ...(visual === undefined ? {} : { visual }),
          })
        : undefined;
      const base =
        systemPrompt({
          platform: PLATFORM,
          tools: (await tools.list())
            .filter((tool) => tool.deferred !== true)
            .map((tool) => tool.name),
          ...(found === undefined ? {} : { conventions: found }),
          ...(personal === undefined ? {} : { userMemory: personal }),
          linkedDirs: linkedDirs.of(c.project).filter((dir) => existsSync(dir)),
        }) +
        (market.magpie?.instructions ? `\n\n[Magpie]\n${market.magpie.instructions}` : "") +
        skillsPrompt(skills);
      const summary = meeting?.group ? undefined : summaryModel();
      const fallbacks = (selected ? [] : fallbackModels(c.effort)).map(({ client, profile }) =>
        guarded(client, profile),
      );
      const events = child
        ? runMeetingChild(
            child,
            text,
            messages,
            tools,
            controller.signal,
            (value) => guard.redactor.mask(value, guard.internalDomains()).text,
          )
        : runAgent({
            model: chosen,
            tools,
            // What holds for this run only goes last, after everything requests share.
            system:
              base +
              standardsPrompt() +
              rolePrompt() +
              flowPrompt(c) +
              environmentPrompt({ root: c.root }),
            messages,
            signal: controller.signal,
            interrupt: steering,
            // One task may need many exchanges before it is done; still bounded so a
            // runaway loop ends rather than spending forever.
            maxTurns: 100,
            context: { maxInputTokens: window },
            // Looking does not interfere with looking: reads, searches and investigations may overlap.
            // So do writable subagents: each works in a worktree of its own.
            parallel: (call) => LOOKING.has(call.name) || runsApart(call, agents),
            ...(summary === undefined
              ? {}
              : { summaryModel: guarded(summary, settings.profile("summary")) }),
            fallbacks,
            ...(session.checkpoint === undefined ? {} : { checkpoint: session.checkpoint }),
            ...(verify === undefined
              ? {}
              : {
                  verify: c.marketProcedure
                    ? {
                        maxRounds: verify.maxRounds,
                        async *check(request: Parameters<typeof verify.check>[0]) {
                          if (
                            c.marketProcedure &&
                            !(await validMarketProcedure(market, c, deps.policy()))
                          ) {
                            throw new Error(t("main.market.runtimeRevoked"));
                          }
                          return yield* verify.check(request);
                        },
                      }
                    : verify,
                }),
            ...(budget === undefined ? {} : { budget }),
            beforeCompaction: async (hookSignal) => {
              // Compaction can squeeze the injected layers out of what the model
              // sees: forgotten here, they re-enter with the next file they govern.
              c.conventionLayers?.clear();
              await runEventHooks("pre_compact", {}, hookOptions, hookSignal);
            },
            incoming,
          });
      for await (const event of events) {
        meter.observe(event);
        if (event.type === "run_end") endReason = event.reason;
        // Stored after every turn as well as at the end, so closing the window
        // or a crash mid-run loses at most the turn in progress.
        if (event.type === "turn_end" || event.type === "run_end") {
          c.history = [...event.messages];
          // Stopped before the model answered anything: the message is handed back to the composer, not kept.
          if (
            event.type === "run_end" &&
            event.reason === "aborted" &&
            c.history.at(-1)?.role === "user"
          ) {
            c.history = c.history.slice(0, -1);
          }
          // A message with pictures that the model refused must not stay: it would be sent again
          // with every later request and fail each one.
          const refused = c.history.at(-1);
          if (
            event.type === "run_end" &&
            event.reason === "error" &&
            refused?.role === "user" &&
            (refused.images?.length ?? 0) > 0
          ) {
            c.history = c.history.slice(0, -1);
            event.error = `${event.error ?? t("main.model.requestFailed")}\n${t("main.vision.notKept")}`;
          }
          if (event.checkpoint !== undefined) session.checkpoint = event.checkpoint;
          const saved = saveConversation(
            c,
            session,
            c.history,
            c.history.length < event.messages.length,
          );
          // While the store waits for its key to be kept (the first seconds of a
          // first start) the save lands later; the run does not stay busy for it.
          // One that then fails says so itself, as a notice.
          if (event.type === "run_end" && !storeHeld() && !(await saved)) endReason = "error";
        }
        if (event.type === "run_end" && event.reason === "aborted" && wasPaused(c)) {
          event.paused = true;
        }
        if (event.type === "run_end") {
          const detail = spend.detail();
          ending = {
            ...event,
            usage: spend.usage,
            cost: detail.partial ? null : (detail.cost ?? null),
          };
        } else {
          tell(c, event);
        }
      }
      // A stop hook that fails with something to say is reporting unfinished
      // work: its stderr goes back once, as a message of its own, so the run
      // can finish what it was made to watch. Never when the run was stopped
      // or failed on its own, and never twice in a row.
      const stopOutcomes = await runEventHooks("stop", {}, hookOptions, controller.signal).catch(
        () => [],
      );
      if (
        !meeting &&
        !controller.signal.aborted &&
        endReason === "completed" &&
        !hookContinuation &&
        c.retryWrite === undefined &&
        !wasPaused(c)
      ) {
        const report = stopOutcomes.find((outcome) => outcome.code !== 0 && outcome.stderr !== "");
        if (report !== undefined) {
          hookContinuations.add(c);
          hookFollowUp = `[A stop hook reports: ${report.stderr}
If it points out something unfinished, finish that now; if the work is done, say so and stop.]`;
        }
      }
      if (controller.signal.aborted) {
        endReason = "aborted";
        hookFollowUp = undefined;
        if (ending) ending = { ...ending, reason: "aborted" };
      }
      if (ending) tell(c, ending);
    } finally {
      debug.finish();
      c.browser?.finishPaneHandoff();
      c.running = undefined;
      c.steering = undefined;
      stopTracking?.();
      if (spend.calls > 0) {
        if (usageLedger.incomplete) tell(c, { type: "notice", text: t("main.budget.incomplete") });
        deps.recordUsage(spend.usage);
      }
      uploadAudit();
      emit({ type: "sessions" });
    }
    if (c.pendingFlow !== undefined) {
      if (c.marketProcedure) {
        await market.saveRuntimeSelection(c.project, c.id, "sop", null);
        delete c.marketProcedure;
      }
      c.flow = c.pendingFlow;
      c.pendingFlow = undefined;
      await applyFlow(c).catch(() => undefined);
    }
    // A message that was to go in at the next step and never did — the run was
    // stopped, paused or failed first — is an ordinary queued message again.
    if (c.queue.some((item) => item.steer === true)) {
      for (const item of c.queue) delete item.steer;
      tell(c, { type: "queue", items: c.queue.map(queuedLabel) });
    }
    // Only a run that finished sends the next queued message. Paused, manually
    // stopped or failed runs keep the queue: the person decides what happens next.
    const next =
      hookFollowUp === undefined &&
      endReason === "completed" &&
      c.retryWrite === undefined &&
      !wasPaused(c)
        ? c.queue.shift()
        : undefined;
    if (hookFollowUp !== undefined) {
      void send(c, hookFollowUp);
    } else if (next !== undefined) {
      tell(c, { type: "queue", items: c.queue.map(queuedLabel) });
      void send(c, next.text, next.attachments);
    } else if (ownerOf(c) === undefined) {
      // Finished in the background: nothing more to do until someone opens it again.
      void retire(c, true);
    }
  };

  /**
   * Callers do not wait for a turn (`void send(...)`), so a failure nobody
   * catches here would leave the person looking at a conversation that never
   * answers. Whatever goes wrong ends the turn with the reason on screen.
   */
  const send = async (
    c: Conversation,
    text: string,
    attachments: Attachment[] = [],
    meeting?: MeetingTurn,
  ): Promise<void> => {
    try {
      // The run answers to its conversation's project wherever the window has
      // moved since: policy buckets, the gateway's project header and the
      // standards in the system prompt all key off this scope.
      await runForProject(c.project, () => turn(c, text, attachments, meeting));
    } catch (error) {
      console.error("send failed:", error);
      const failure: NonNullable<MeetingTurn["end"]> = {
        type: "run_end",
        reason: "error",
        messages: c.history,
        usage: emptyUsage(),
        error: error instanceof Error ? error.message : String(error),
      };
      if (meeting) meeting.end = failure;
      tell(c, failure);
    }
  };

  return send;
}
