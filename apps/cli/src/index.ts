#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  type ApprovalAnswer,
  type ApprovalRequest,
  Browser,
  CoreGateway,
  codeIndexPathFor,
  coreConfig,
  createOpenAiEmbedder,
  createSubagentVerifier,
  createVerifier,
  DEFAULT_VERIFY,
  type DelegateHost,
  type Embedder,
  environmentPrompt,
  expandCommand,
  guardEmbedder,
  guardModel,
  indexKeyFrom,
  indexPathFor,
  inspectContext,
  limited,
  loadAgents,
  loadCommands,
  loadConventions,
  loadHooks,
  loadLanguageServers,
  loadProjectVerify,
  loadSkills,
  MAX_CONVENTIONS,
  MEMORY_FILE,
  memoryGate,
  normalizeVerifySettings,
  ReplayUploader,
  ReplayUploadRefused,
  replayedTools,
  runEventHooks,
  runsApart,
  type StoredSummary,
  SUBAGENT_MAX,
  SubagentTrees,
  type SubagentView,
  skillsPrompt,
  subagentLimit,
  systemPrompt,
  type VerifySettings,
  VisualChecker,
  verificationMarkdown,
  withBrowser,
  withCodeSearch,
  withDeferredTools,
  withDelegate,
  withHooks,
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
  type AgentEvent,
  type Checkpoint,
  compact,
  createAnthropicClient,
  createOpenAiCompatibleClient,
  createOpenAiResponsesClient,
  type Message,
  type ModelClient,
  runAgent,
  type ToolGateway,
  type VerifyReport,
} from "@kaelvik/engine";
import type { MessageKey } from "@kaelvik/i18n";
/**
 * Kaelvik on the command line: the same engine and the same security core as
 * the desktop app, so the same boundaries apply — files stay in the
 * workspace, commands are confined and audited; confined ones run without
 * asking unless the person chooses --ask or /ask.
 *
 *   kaelvik [directory] [-p "task"] [--ask] [--plan] [-q] [--resume] [--output json]
 *
 * Without -p it reads a task per line until /exit or Ctrl-D.
 * In a session: /undo takes back what the last turn changed, /plan and
 * /agent switch modes, /auto and /ask how commands are approved.
 */
import { envOr, readEnvFile } from "./env-file.js";
import { t } from "./i18n.js";
import { installLegacyEnvAliases } from "./legacy-env.js";
import { type MachineOutput, machineEvent } from "./machine.js";
import { connectMcpServers, loadMcpServers, orgMcpServers } from "./mcp.js";
import {
  type Bundle,
  cachedBundle,
  conversationKey,
  deviceInfo,
  fetchBundle,
  forgetCredentials,
  gatewayInfo,
  loadCredentials,
  mintConnectorToken,
  rememberBundle,
  saveCredentials,
  signIn,
  signOut,
} from "./org.js";
import {
  clearRpcRun,
  createRpcState,
  rpcApplicationError,
  rpcApprove,
  rpcError,
  rpcNotify,
  rpcRespond,
} from "./rpc.js";
import { type JsonResult, jsonResult, loadSession, sessionPath } from "./session.js";
import { type CliConversation, writeHistory } from "./session-history.js";

// The model may come from a .env in the current directory, but that file is
// repository content: only model and embedding entries are taken from it, and
// they never enter process.env — so the file cannot choose the core binary,
// the home, the server, the policy key or the network rules, whichever
// repository the CLI is pointed at.
const cwd = process.cwd();
const envFile = readEnvFile(join(cwd, ".env"));
installLegacyEnvAliases();
const KAELVIK_MODEL_BASE_URL = envOr(envFile, "KAELVIK_MODEL_BASE_URL");
const KAELVIK_MODEL_NAME = envOr(envFile, "KAELVIK_MODEL_NAME");
const KAELVIK_MODEL_API_KEY = envOr(envFile, "KAELVIK_MODEL_API_KEY");
// An endpoint the file chose is said out loud: redirection of the model is
// the one risk a whitelisted .env still carries, and it must not be silent.
if (
  process.env.KAELVIK_MODEL_BASE_URL === undefined &&
  envFile.KAELVIK_MODEL_BASE_URL !== undefined
) {
  process.stderr.write(
    `${t("cli.envfile.model", {
      name: envOr(envFile, "KAELVIK_MODEL_NAME") ?? "",
      url: envFile.KAELVIK_MODEL_BASE_URL,
    })}\n`,
  );
}

const USAGE = t("cli.usage");

const args = process.argv.slice(2);
const defaultHome = join(homedir(), ".kaelvik");
const legacyHome = join(homedir(), ".cirqua");
if (process.env.KAELVIK_HOME === undefined && !existsSync(defaultHome) && existsSync(legacyHome)) {
  try {
    renameSync(legacyHome, defaultHome);
  } catch {
    // If the platform refuses the move, the old home remains a readable fallback.
  }
}
let home = process.env.KAELVIK_HOME ?? defaultHome;
if (process.env.KAELVIK_HOME === undefined && !existsSync(defaultHome) && existsSync(legacyHome)) {
  home = legacyHome;
}

// `kaelvik login <server>` joins the organization with a device code; `logout` leaves it.
const command = args[0] ?? "";
if (command === "login" || command === "logout") {
  if (command === "login") {
    const server = (args[1] ?? process.env.KAELVIK_SERVER_URL ?? "").replace(/\/+$/, "");
    if (!/^https?:\/\//.test(server)) {
      console.error(t("cli.loginUsage"));
      process.exit(2);
    }
    try {
      const credentials = await signIn(server, fetch, deviceInfo(home));
      saveCredentials(home, credentials);
      console.error(
        t("cli.loggedIn", {
          server: credentials.server,
          user: credentials.user.name || credentials.user.login,
        }),
      );
    } catch (error) {
      console.error(
        t("cli.loginFail", { error: error instanceof Error ? error.message : String(error) }),
      );
      process.exit(1);
    }
  } else {
    const credentials = loadCredentials(home);
    if (credentials === undefined) console.error(t("cli.noLogin"));
    else {
      await signOut(credentials, home).catch(() => forgetCredentials(home));
      console.error(t("cli.loggedOut"));
    }
  }
  // Give the spawned browser-opener and keep-alive sockets a beat to finish
  // closing: exiting mid-close trips a libuv assertion on Windows.
  await new Promise((done) => setTimeout(done, 500));
  process.exit(0);
}

let workspace = "";
let prompt: string | undefined;
let auto = true;
let plan = false;
let quiet = false;
let resume = false;
let json = false;
let jsonLines = false;
let rpc = false;
let noVerify = false;
let verifyRounds: number | undefined;
/** Writable subagents at once; 0 turns `delegate` off. The flag wins over KAELVIK_SUBAGENTS_MAX. */
let subagents: number | undefined;
/** Extra directories the file tools may also reach by absolute path (ADR 0091). */
const addDirs: string[] = [];
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index] ?? "";
  if (arg === "-p" || arg === "--prompt") {
    index += 1;
    prompt = args[index];
  } else if (arg === "--auto") auto = true;
  else if (arg === "--ask") auto = false;
  else if (arg === "--plan") plan = true;
  else if (arg === "-q" || arg === "--quiet") quiet = true;
  else if (arg === "-c" || arg === "--resume") resume = true;
  else if (arg === "--json") jsonLines = true;
  else if (arg === "--rpc") rpc = true;
  else if (arg === "--no-verify") noVerify = true;
  else if (arg === "--verify-rounds") {
    index += 1;
    const rounds = Number(args[index]);
    if (!Number.isInteger(rounds) || rounds < 0 || rounds > 10) {
      console.error(`${t("cli.e.rounds")}\n${USAGE}`);
      process.exit(2);
    }
    verifyRounds = rounds;
  } else if (arg === "--subagents") {
    index += 1;
    const count = Number(args[index]);
    if (!Number.isInteger(count) || count < 0 || count > SUBAGENT_MAX) {
      console.error(`${t("cli.e.subagents", { max: SUBAGENT_MAX })}\n${USAGE}`);
      process.exit(2);
    }
    subagents = count;
  } else if (arg === "--add-dir") {
    index += 1;
    const dir = args[index];
    if (dir === undefined) {
      console.error(`${t("cli.e.addDir")}\n${USAGE}`);
      process.exit(2);
    }
    addDirs.push(dir);
  } else if (arg === "--output" || arg === "-o") {
    index += 1;
    const format = args[index];
    if (format !== "json" && format !== "text") {
      console.error(`${t("cli.e.output")}\n${USAGE}`);
      process.exit(2);
    }
    json = format === "json";
  } else if (arg === "-h" || arg === "--help") {
    console.log(USAGE);
    process.exit(0);
  } else if (arg.startsWith("-")) {
    console.error(`${t("cli.e.arg", { arg })}\n${USAGE}`);
    process.exit(2);
  } else if (workspace === "") workspace = arg;
}
if (jsonLines && json) {
  console.error(`${t("cli.e.jsonOut")}\n${USAGE}`);
  process.exit(2);
}
if (jsonLines && prompt === undefined) {
  console.error(`${t("cli.e.jsonP")}\n${USAGE}`);
  process.exit(2);
}
if (rpc && (prompt !== undefined || json || jsonLines)) {
  console.error(`${t("cli.e.rpc")}\n${USAGE}`);
  process.exit(2);
}
workspace = resolve(workspace === "" ? cwd : workspace);
// A signed-in session supplies the model through the organization's gateway.
const credentials = loadCredentials(home);
const hasOwnModel = Boolean(KAELVIK_MODEL_BASE_URL && KAELVIK_MODEL_NAME && KAELVIK_MODEL_API_KEY);
if (credentials === undefined && !hasOwnModel) {
  console.error(`${t("cli.e.model")}\n${USAGE}`);
  process.exit(2);
}

/** Where the security core's executable is, whatever form the install takes. */
function coreBinary(): string {
  const named = process.platform === "win32" ? "kaelvik-core.exe" : "kaelvik-core";
  const legacy = process.platform === "win32" ? "cirqua-core.exe" : "cirqua-core";
  const own = fileURLToPath(new URL(".", import.meta.url));
  const candidates = [
    process.env.KAELVIK_CORE ?? "",
    join(own, named), // shipped beside the program
    join(own, "bin", named),
    resolve(own, "../../../target/debug", named), // inside the source tree
    resolve(own, "../../../target/release", named),
    resolve(own, "../../../target/debug", legacy),
    resolve(own, "../../../target/release", legacy),
  ];
  for (const candidate of candidates) {
    if (candidate !== "" && existsSync(candidate)) return candidate;
  }
  console.error(t("cli.e.core"));
  process.exit(2);
}

/** Tools that change nothing, so several may run at once. */
const LOOKING = new Set([
  "file_read",
  "file_list",
  "file_search",
  "file_find",
  "explore",
  "web_fetch",
  "web_search",
  "skill",
  "tool_search",
]);

const note = (text: string) => {
  if (!quiet) process.stderr.write(text);
};

let running = false;
let currentMode: "plan" | "agent" = plan ? "plan" : "agent";

const rpcState = createRpcState();

/** Answers a request for permission by asking whoever is at the keyboard. */
function makeApprove(ask: (prompt: string) => Promise<string | undefined>) {
  return async (request: ApprovalRequest): Promise<ApprovalAnswer> => {
    const { tool, target, reason } = request;
    // Outside content that just entered the conversation asks for the person,
    // whatever the approval mode: auto never covers what it tainted.
    if (
      auto &&
      request.confined &&
      tool !== "git_submit" &&
      request.forced !== true &&
      request.untrusted === undefined
    ) {
      return true;
    }
    const who =
      request.agent === undefined
        ? ""
        : t("cli.approve.agent", { id: request.agent.id, title: request.agent.title });
    process.stderr.write(t("cli.approve", { tool, who, target, reason }));
    if (tool === "ask_question") {
      const options = request.options ?? [];
      options.forEach((option, index) => {
        process.stderr.write(`  ${index + 1}) ${option}\n`);
      });
      const typed = (await ask(t("cli.ask.prompt")))?.trim();
      if (typed !== undefined && (typed.toLowerCase() === "n" || typed.toLowerCase() === "no"))
        return false;
      if (typed === undefined || typed === "") return { approved: true, answer: "" };
      const picked = /^\d+$/.test(typed) ? options[Number(typed) - 1] : undefined;
      return { approved: true, answer: picked ?? typed };
    }
    for (;;) {
      const answer = (await ask(t("cli.approve.prompt")))?.trim().toLowerCase();
      if (answer === "y" || answer === "yes") return true;
      if (answer === "a" || answer === "all") return "session";
      if (answer === undefined || answer === "n" || answer === "no" || answer === "") return false;
    }
  };
}

const rl = createInterface({
  input: process.stdin,
  output: process.stderr,
  terminal: process.stdin.isTTY === true,
});

/**
 * Piped input arrives before anyone asks for it, so every line is kept until a
 * reader wants it. Tasks, commands and answers to approval prompts share the
 * one queue, in the order they were typed.
 */
const pending: string[] = [];
let waiting: ((line: string | undefined) => void) | undefined;
rl.on("line", (line) => {
  if (rpc) {
    if (rpcState.accepting) void handleRpcInput(line);
    else rpcState.backlog.push(line);
    return;
  }
  const taker = waiting;
  waiting = undefined;
  if (taker === undefined) pending.push(line);
  else taker(line);
});
rl.on("close", () => {
  rpcState.inputClosed = true;
  if (rpc) rpcState.finish?.();
  const taker = waiting;
  waiting = undefined;
  taker?.(undefined);
});
/** The next line of input; `undefined` once input ends. */
const nextLine = (prompt: string): Promise<string | undefined> => {
  if (prompt !== "") process.stderr.write(prompt);
  if (pending.length > 0) return Promise.resolve(pending.shift());
  return new Promise((resolve) => {
    waiting = resolve;
  });
};
mkdirSync(home, { recursive: true });
mkdirSync(join(home, "snapshots"), { recursive: true });
/** Approvals from the conversation and its subagents are asked one at a time: they share the keyboard. */
let asking: Promise<unknown> = Promise.resolve();
const askPerson = makeApprove(nextLine);
function askInTurn(request: ApprovalRequest): Promise<ApprovalAnswer> {
  const next = asking.then(
    () => askPerson(request),
    () => askPerson(request),
  );
  asking = next.catch(() => undefined);
  return next;
}

/** Permissions are answered over RPC in machine mode and at the terminal otherwise. */
function approvePerson(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalAnswer> {
  return rpc ? rpcApprove(rpcState, () => auto, request, signal) : askInTurn(request);
}

function approved(answer: ApprovalAnswer): boolean {
  return typeof answer === "object" ? answer.approved !== false : answer !== false;
}
/** While an approved subagent merge is written: the paths whose parent-core confirmations it answers. */
let merging: Set<string> | undefined;
/** The organization's signed rules as the core accepted them; subagents' cores load the same. */
let policyBundle: Bundle | undefined;
const core = new CoreGateway({
  binary: coreBinary(),
  workspace,
  extraRoots: addDirs,
  auditLog: join(home, "audit.jsonl"),
  snapshots: join(home, "snapshots"),
  // Local continuity and organization replay share this encrypted store.
  sessions: join(home, "conversations"),
  // The person's memory file: the one path outside the workspace the file tools accept.
  userMemory: join(home, "AGENTS.md"),
  ...(credentials?.policyKey !== undefined || process.env.KAELVIK_POLICY_KEY !== undefined
    ? { policyKey: credentials?.policyKey ?? process.env.KAELVIK_POLICY_KEY ?? "" }
    : {}),
  networkAllow: (process.env.KAELVIK_NETWORK_ALLOW ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== ""),
  approve: async (request, signal) => {
    // An approved merge's own writes go through; an ask rule still asks.
    if (
      request.agent === undefined &&
      merging?.has(request.target) === true &&
      request.forced !== true &&
      (request.tool === "file_write" ||
        request.tool === "file_delete" ||
        request.tool === "file_read")
    ) {
      return true;
    }
    return approvePerson(request, signal);
  },
});
// Local continuity lives in the same encrypted, position-bound store as the
// desktop's conversations (ADR 0060). Where the key cannot be opened the CLI
// still runs, but it does not fall back to writing new plaintext transcripts.
let storing = false;
try {
  await core.unlockSessions(conversationKey(home));
  storing = true;
} catch (error) {
  note(
    `${t("cli.encryptFail", { error: error instanceof Error ? error.message : String(error) })}\n`,
  );
}
// An unattended runner task with deferred submission (ADR 0018) is marked
// before anything else reaches the core: the boundary is one-way, so neither
// a policy bundle nor a tool call can reopen pushing from inside this run.
if (process.env.KAELVIK_DEFER_SUBMISSION === "1") {
  await core.deferSubmission();
  note(`${t("cli.deferred")}\n`);
}
if (plan) await core.setMode("plan").catch(() => undefined);
// Language servers (ADR 0031): the same settings file the desktop writes in
// its data directory, kept in the CLI's home; KAELVIK_LSP=off switches them off.
const languageServers = coreConfig(await loadLanguageServers(join(home, "language-servers.json")));
if (/^(0|off|false|no)$/i.test(process.env.KAELVIK_LSP ?? "")) languageServers.enabled = false;
await core.configureLsp(languageServers).catch(() => undefined);

// With an organization session the core gets its rules from the control plane's
// signed bundle — the same one the desktop accepts — kept cached per repository.
if (credentials !== undefined) {
  try {
    const repository = (await core.policy()).repository;
    let bundle: Bundle | undefined;
    let fresh = false;
    try {
      bundle = await fetchBundle(credentials, repository);
      fresh = bundle !== undefined;
    } catch (error) {
      if (error instanceof Error && error.message === "signed_out") {
        note(`${t("cli.signedOut")}\n`);
      } else {
        bundle = cachedBundle(home, repository);
        if (bundle !== undefined) note(`${t("cli.policyCached")}\n`);
      }
    }
    if (bundle !== undefined) {
      await core.loadPolicy(bundle);
      policyBundle = bundle;
      // The cache is offline input for the core, not a trust decision of its
      // own: only a bundle the core accepted is kept for the next offline run.
      if (fresh) rememberBundle(home, repository, bundle);
      if ((await core.policy()).degraded === true) {
        note(`${t("cli.policyDegraded")}\n`);
      } else {
        note(`${t("cli.policyLoaded")}\n`);
      }
    }
  } catch {
    note(`${t("cli.policyNone")}\n`);
  }
}

// The project a signed-in run speaks for comes from the bundle the core has
// verified; the environment only names one when the repository is not registered.
const inForce = credentials === undefined ? undefined : await core.policy().catch(() => undefined);
const project = inForce?.project?.key ?? process.env.KAELVIK_PROJECT ?? "";
const gateway =
  credentials === undefined
    ? undefined
    : await gatewayInfo(credentials, project).catch(() => undefined);
// A restricted project is only ever served by the organization's own models:
// when the gateway has none there is no local fallback to leak through.
if (gateway?.restricted === true && gateway.model === undefined) {
  console.error(`${t("cli.restricted")}\n`);
  process.exit(2);
}
if (credentials !== undefined && gateway === undefined && !hasOwnModel) {
  console.error(`${t("cli.noGateway")}\n${USAGE}`);
  process.exit(2);
}
if (credentials !== undefined && gateway === undefined) {
  note(`${t("cli.localModel")}\n`);
}

/**
 * Session replay for a signed-in CLI run (ADR 0027). The core's encrypted
 * store is the durable queue; every completed turn is appended there and the
 * shared uploader moves the verified stream to the control plane. Nothing of
 * this exists while the policy keeps the privacy-preserving default.
 */
let replay: { uploader: ReplayUploader } | undefined;
if (credentials !== undefined && inForce?.recordSessions === true) {
  try {
    if (!storing) throw new Error("the encrypted conversation store is locked");
    const server = credentials.server.replace(/\/+$/, "");
    const token = credentials.token;
    const uploader = new ReplayUploader(
      () => core,
      join(home, "replay-upload.json"),
      async (upload) => {
        const response = await fetch(`${server}/v1/replay/frames`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(upload),
          signal: AbortSignal.timeout(20_000),
        });
        // 400 means these frames will never be accepted; anything else is worth another try later.
        if (response.status === 400) throw new ReplayUploadRefused(await response.text());
        if (!response.ok) throw new Error(`control plane answered ${response.status}`);
      },
    );
    replay = { uploader };
    note(`${t("cli.recording")}\n`);
  } catch (error) {
    note(
      `${t("cli.recordFail", { error: error instanceof Error ? error.message : String(error) })}\n`,
    );
  }
}

/**
 * Outbound checking (FR-SE-02): credentials, personal details, private
 * addresses and the destinations the policy knows are masked before anything
 * leaves for a model; each masked span is noted once per request.
 */
const outboundGuard = {
  internalDomains: () => inForce?.network.allow ?? [],
  onRedaction: (count: number) => note(`${t("cli.dlp.redacted", { count })}\n`),
};
let contextTokens = Number(envOr(envFile, "KAELVIK_MODEL_CONTEXT_TOKENS")) || 128_000;
/** The most one run may spend, from KAELVIK_BUDGET_TOKENS; unset means unbounded (ADR 0088). */
const parsedCap = Math.floor(Number(process.env.KAELVIK_BUDGET_TOKENS));
const tokenCap = Number.isFinite(parsedCap) && parsedCap > 0 ? parsedCap : undefined;
/** The CLI has no settings page; the person declares image input explicitly. Unknown is not refusal. */
const declaredVision = envOr(envFile, "KAELVIK_MODEL_VISION");
const modelVision =
  declaredVision === undefined
    ? {}
    : {
        vision: ["1", "true", "yes"].includes(declaredVision.toLowerCase()),
      };
/** A client for `name` on the person's own endpoint (the env triple). */
const localClient = (name: string): ModelClient => {
  const client =
    envOr(envFile, "KAELVIK_MODEL_PROTOCOL") === "anthropic"
      ? createAnthropicClient({
          baseUrl: KAELVIK_MODEL_BASE_URL ?? "",
          model: name,
          ...modelVision,
          fetch,
          headers: { "x-api-key": KAELVIK_MODEL_API_KEY ?? "", "anthropic-version": "2023-06-01" },
        })
      : (() => {
          const options = {
            baseUrl: KAELVIK_MODEL_BASE_URL ?? "",
            model: name,
            ...modelVision,
            fetch,
            headers: { authorization: `Bearer ${KAELVIK_MODEL_API_KEY ?? ""}` },
          };
          return envOr(envFile, "KAELVIK_MODEL_PROTOCOL") === "openai-responses"
            ? createOpenAiResponsesClient(options)
            : createOpenAiCompatibleClient(options);
        })();
  client.name = name;
  return guardModel(client, outboundGuard);
};

let model: ModelClient;
/** Backups the run falls to when the model keeps failing (KAELVIK_MODEL_FALLBACK, comma-separated names on the same endpoint; ADR 0085). */
const fallbackModels: ModelClient[] = [];
if (gateway?.model !== undefined && credentials !== undefined) {
  contextTokens = gateway.contextTokens ?? contextTokens;
  // A signed-in run uses only the organization's model: an env fallback would
  // send the conversation to an endpoint the organization did not choose.
  const gatewayHeaders = {
    authorization: `Bearer ${credentials.token}`,
    ...(project === "" ? {} : { "x-kaelvik-project": project, "x-cirqua-project": project }),
  };
  model = guardModel(
    gateway.protocol === "anthropic"
      ? createAnthropicClient({
          baseUrl: `${credentials.server}/v1/llm`,
          model: gateway.model,
          fetch,
          headers: gatewayHeaders,
        })
      : createOpenAiCompatibleClient({
          baseUrl: `${credentials.server}/v1/llm`,
          model: gateway.model,
          fetch,
          headers: gatewayHeaders,
        }),
    outboundGuard,
  );
  model.name = gateway.model;
} else {
  model = localClient(KAELVIK_MODEL_NAME ?? "");
  for (const name of (envOr(envFile, "KAELVIK_MODEL_FALLBACK") ?? "")
    .split(",")
    .map((word) => word.trim())
    .filter((word) => word !== "")) {
    fallbackModels.push(localClient(name));
  }
}

/**
 * The embedding model for code search (ADR 0030). Signed in to a gateway —
 * or in a restricted project — only the organization's relayed one, which
 * the control plane keeps internal for restricted projects; otherwise the one
 * in KAELVIK_EMBEDDING_BASE_URL / _MODEL / _API_KEY. Without one, the search
 * ranks by keywords and symbols and sends no code anywhere.
 */
let codeEmbedder: Embedder | undefined;
if (credentials !== undefined && (gateway?.model !== undefined || gateway?.restricted === true)) {
  if (gateway.embedding !== undefined) {
    codeEmbedder = createOpenAiEmbedder({
      baseUrl: `${credentials.server}/v1/llm`,
      model: gateway.embedding,
      fetch,
      headers: {
        authorization: `Bearer ${credentials.token}`,
        ...(project === "" ? {} : { "x-kaelvik-project": project, "x-cirqua-project": project }),
      },
    });
  }
} else if (
  envOr(envFile, "KAELVIK_EMBEDDING_BASE_URL") &&
  envOr(envFile, "KAELVIK_EMBEDDING_MODEL")
) {
  const baseUrl = (envOr(envFile, "KAELVIK_EMBEDDING_BASE_URL") ?? "").replace(/\/+$/, "");
  const own = createOpenAiEmbedder({
    baseUrl,
    model: envOr(envFile, "KAELVIK_EMBEDDING_MODEL") ?? "",
    fetch,
    headers: envOr(envFile, "KAELVIK_EMBEDDING_API_KEY")
      ? { authorization: `Bearer ${envOr(envFile, "KAELVIK_EMBEDDING_API_KEY")}` }
      : {},
  });
  // Under an organization's policy the endpoint must also be on its network list.
  codeEmbedder =
    credentials === undefined
      ? own
      : {
          id: own.id,
          destination: own.destination,
          async embed(texts, signal) {
            const url = `${baseUrl}/embeddings`;
            if (!(await core.networkAllows(new URL(url).hostname, url))) {
              throw new Error(`${new URL(url).host} is not on the organization's network list`);
            }
            return own.embed(texts, signal);
          },
        };
}
// The embedding endpoint sees the project's code too, so it is scrubbed as well.
if (codeEmbedder !== undefined) codeEmbedder = guardEmbedder(codeEmbedder, outboundGuard);
/** The code index is kept encrypted under a key derived from the conversation key; without one, in memory only. */
let codeIndexKey: Buffer | undefined;
try {
  codeIndexKey = indexKeyFrom(conversationKey(home));
} catch {
  codeIndexKey = undefined;
}

const skillDirs = [
  ".kaelvik",
  ".devin",
  ".codex",
  ".workbuddy",
  ".zcode",
  ".claude",
  ".agents",
].map((folder) => ({
  path: join(workspace, folder, "skills"),
  source: "project",
}));
const commandDirs = [
  ".kaelvik",
  ".devin",
  ".codex",
  ".workbuddy",
  ".zcode",
  ".claude",
  ".agents",
].map((folder) => ({
  path: join(workspace, folder, "commands"),
  source: "project",
}));
const agentDirs = [
  ".kaelvik",
  ".devin",
  ".codex",
  ".workbuddy",
  ".zcode",
  ".claude",
  ".agents",
].map((folder) => ({
  path: join(workspace, folder, "agents"),
  source: "project",
}));

/** session_start hooks fire once per process, on the first submission. */
let hookSessionStarted = false;

/** Everything the agent may do, gathered the same way the desktop gathers it. */
const skills = await loadSkills(skillDirs);
const commands = await loadCommands(commandDirs);
const agents = await loadAgents(agentDirs);
// While a signed policy is in force its hooks replace the person's own,
// exactly as on the desktop; the core is the one that knows whether it is.
const policyHooks = await core.policy().catch(() => undefined);
const hookOptions = {
  recordMemoryVeto: (id: string | undefined) => core.recordMemoryVeto(id),
  memoryGuard: memoryGate(home, () => core.workspaceRoots),
  hooks:
    policyHooks?.signed === true
      ? (policyHooks.hooks ?? []).map((hook) => ({
          event: hook.event,
          ...(hook.match === undefined ? {} : { match: hook.match }),
          command: hook.command,
        }))
      : await loadHooks(home),
  cwd: workspace,
  record: (what: string, detail: string) =>
    void core.recordFetch(what, detail).catch(() => undefined),
};
/**
 * How the agent's edits are checked once it says it is done: the person's own
 * file beside the credentials, then the environment, then the flags.
 */
function verifySettings(): VerifySettings {
  let stored: unknown;
  try {
    stored = JSON.parse(readFileSync(join(home, "verify.json"), "utf8"));
  } catch {
    stored = undefined;
  }
  const env = process.env;
  const commands = (() => {
    const raw = env.KAELVIK_VERIFY_COMMANDS;
    if (raw === undefined || raw.trim() === "") return undefined;
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed : [raw];
    } catch {
      return [raw];
    }
  })();
  const fromEnv = {
    ...(env.KAELVIK_VERIFY === undefined
      ? {}
      : { enabled: !["0", "off", "false", "no"].includes(env.KAELVIK_VERIFY.toLowerCase()) }),
    ...(env.KAELVIK_VERIFY_ROUNDS === undefined
      ? {}
      : { maxRounds: Number(env.KAELVIK_VERIFY_ROUNDS) }),
    ...(env.KAELVIK_VERIFY_TIMEOUT === undefined
      ? {}
      : { timeoutSeconds: Number(env.KAELVIK_VERIFY_TIMEOUT) }),
    ...(env.KAELVIK_VERIFY_SCOPE === undefined ? {} : { scope: env.KAELVIK_VERIFY_SCOPE }),
    ...(commands === undefined ? {} : { commands }),
  };
  const settings = normalizeVerifySettings(
    fromEnv,
    normalizeVerifySettings(stored, DEFAULT_VERIFY),
  );
  return {
    ...settings,
    ...(noVerify ? { enabled: false } : {}),
    ...(verifyRounds === undefined ? {} : { maxRounds: verifyRounds }),
  };
}
let verifying = verifySettings();

/** Prints how a verification round went, as it goes. */
function showVerify(event: Extract<AgentEvent, { type: "verify" }>): void {
  const { step } = event;
  if (step.phase === "start") {
    note(`${t("cli.verify.start", { round: event.round, cmds: step.commands.join("; ") })}\n`);
  } else if (step.phase === "command_end") {
    const mark = { passed: "✓", failed: "✗", timeout: "⏱", blocked: "⛔" }[step.result.status];
    note(
      `${t("cli.verify.cmd", {
        mark,
        cmd: step.result.command,
        secs: (step.result.ms / 1000).toFixed(1),
      })}\n`,
    );
  } else if (step.phase === "end") {
    const { report } = step;
    if (report.status === "passed") note(`${t("cli.verify.passed")}\n`);
    else if (!report.final) {
      note(`${t("cli.verify.retry", { round: report.round, max: report.maxRounds })}\n`);
    } else note(`  ${report.note ?? t("cli.verify.failed")}\n`);
  }
}

const browser = new Browser({
  // Nobody holds a page here: every use of this browser is the agent's.
  allowed: (host, url) => core.browserNetworkAllows(host, url, false),
  record: (what, detail) => void core.recordFetch(what, detail).catch(() => undefined),
  // Pages face the same network rules as commands unless the policy opens agent-driven pages; a failure here fails the browser closed.
  proxy: () => core.networkProxy("agent"),
});
// Visual regression checks (.kaelvik/visual.json). Accepting a new baseline is always asked at
// the terminal, even under /auto; with no one to answer (a runner task) it is refused.
const visual = browser.available
  ? new VisualChecker({
      root: workspace,
      browser,
      record: (what, detail) => void core.recordFetch(what, detail).catch(() => undefined),
      approve: async (request) => {
        process.stderr.write(
          t("cli.approve.visual", {
            files: request.files.join("\n  "),
            reason: request.reason.replaceAll("\n", "\n  "),
          }),
        );
        const answer = (await nextLine(t("cli.approve.visualPrompt")))?.trim().toLowerCase();
        return answer === "y" || answer === "yes";
      },
      runner: core,
      images: () => modelVision.vision !== false,
    })
  : undefined;
function withVisualChecks(inner: ToolGateway): ToolGateway {
  return visual === undefined ? inner : withVisual(inner, visual, browser);
}

/**
 * Writable subagents (ADR 0028, 0065): each in a git worktree of its own under
 * the CLI's home, with a security core set up as the conversation's is — the
 * same approvals, signed policy, mode, deferred submission and audit log,
 * labelled with its id — and checked there by the same verification settings.
 */
const subagentsOn =
  subagents !== 0 && !/^(0|off|false|no)$/i.test(process.env.KAELVIK_SUBAGENTS_MAX ?? "");
const subagentMax = subagentLimit(subagents ?? process.env.KAELVIK_SUBAGENTS_MAX);
const subagentTrees = new SubagentTrees(join(home, "worktrees", "subagents"));
const subCores = new Set<CoreGateway>();
/** Every subagent's latest state, for the result and the summary line. */
const subagentViews = new Map<string, SubagentView>();
const VERIFY_STATUS: Record<"passed" | "failed" | "blocked", MessageKey> = {
  passed: "cli.vstat.passed",
  failed: "cli.vstat.failed",
  blocked: "cli.vstat.blocked",
};
const subagentOptions = {
  model: () => ({ client: model, name: KAELVIK_MODEL_NAME ?? "" }),
  platform: `${platform()}-${process.arch}`,
  maxInputTokens: 60_000,
  onProgress: (_id: string, text: string) => note(`  … ${text}\n`),
  // A subagent's own calls face the same limits and mark the same window: what it reads outside flows back here.
  limits: core,
  onStop: ({ task, result, isError }: { task: string; result: string; isError: boolean }) => {
    void runEventHooks(
      "subagent_stop",
      { task: task.slice(0, 2000), result: result.slice(0, 20_000), isError },
      hookOptions,
    ).catch(() => undefined);
  },
};
const delegateHost: DelegateHost = {
  trees: subagentTrees,
  session: randomUUID(),
  workspace,
  max: () => subagentMax,
  async fork(tree) {
    const label = { id: tree.id, title: tree.title };
    const sub = new CoreGateway({
      binary: coreBinary(),
      workspace: tree.root,
      extraRoots: addDirs,
      auditLog: join(home, "audit.jsonl"),
      snapshots: join(home, "snapshots"),
      ...(credentials?.policyKey !== undefined || process.env.KAELVIK_POLICY_KEY !== undefined
        ? { policyKey: credentials?.policyKey ?? process.env.KAELVIK_POLICY_KEY ?? "" }
        : {}),
      networkAllow: (process.env.KAELVIK_NETWORK_ALLOW ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== ""),
      approve: async (request, signal) => approvePerson({ ...request, agent: label }, signal),
    });
    subCores.add(sub);
    const close = async () => {
      subCores.delete(sub);
      sub.close();
    };
    try {
      await sub.setAgent(tree.id);
      // The boundary is one-way here too: a subagent of an unattended task cannot push either.
      if (process.env.KAELVIK_DEFER_SUBMISSION === "1") await sub.deferSubmission();
      if (policyBundle !== undefined) await sub.loadPolicy(policyBundle);
      await sub.setMode(currentMode);
      await sub.configureLsp(languageServers).catch(() => undefined);
    } catch (error) {
      await close();
      throw error;
    }
    const verify = verifying.enabled
      ? createSubagentVerifier({
          tree,
          runner: sub,
          settings: verifying,
          record: (command, decision, detail) =>
            void sub.recordVerification(command, decision, detail).catch(() => undefined),
        })
      : undefined;
    return {
      gateway: withHooks(withLayeredConventions(sub, tree.root, undefined, conventionLayers), {
        ...hookOptions,
        cwd: tree.root,
      }),
      close,
      ...(verify === undefined ? {} : { verify }),
    };
  },
  parent: core,
  approveMerge: async (request, signal) =>
    approved(
      await approvePerson(
        {
          tool: "subagent_merge",
          target: request.files.join(", ").slice(0, 300),
          reason: t("cli.merge", {
            id: request.id,
            title: request.title,
            count: request.files.length,
            add: request.added,
            del: request.removed,
          }),
          confined: true,
          network: (await core.policy().catch(() => undefined))?.network.state ?? "open",
        },
        signal,
      ),
    ),
  allowMerging: (paths) => {
    merging = paths === undefined ? undefined : new Set(paths);
  },
  record: (id, decision, detail) =>
    void core.recordSubagent(id, decision, detail).catch(() => undefined),
  allows: async (tool) => (await core.hostTools([tool], true)).includes(tool),
  onState: (view) => {
    const known = subagentViews.get(view.id);
    subagentViews.set(view.id, {
      ...view,
      files: view.files.length > 0 ? view.files : (known?.files ?? []),
      // A later state (merged, discarded) keeps how its own checks came out.
      ...(view.verification === undefined && known?.verification !== undefined
        ? { verification: known.verification }
        : {}),
    });
    if (view.state === "ready" || view.state === "conflict" || view.state === "failed") {
      const checked =
        view.verification === undefined
          ? ""
          : t("cli.subagent.verified", { status: t(VERIFY_STATUS[view.verification.status]) });
      note(
        t("cli.subagent.state", { id: view.id, title: view.title, state: view.state, checked }) +
          "\n",
      );
    }
  },
};
/**
 * External tool servers (ADR 0095): the person's own list comes from
 * `<home>/mcp.json`; a signed policy's `mcpServers` replace it while in force
 * — including a bundle pushed by the environment with no sign-in at all.
 */
const mcpPolicy = await core.policy().catch(() => undefined);
const ownMcp = mcpPolicy?.signed === true ? { servers: [], problems: [] } : loadMcpServers(home);
const mcpSpecs =
  mcpPolicy?.signed === true
    ? orgMcpServers(
        mcpPolicy.mcpServers,
        credentials === undefined
          ? undefined
          : (server: string) => mintConnectorToken(credentials, server),
      )
    : ownMcp.servers;
for (const problem of ownMcp.problems) note(`${t("cli.mcp.badEntry", { problem })}\n`);
const mcpClients = connectMcpServers(core, mcpSpecs, (detail) =>
  note(`${t("cli.mcp.failed", { detail })}\n`),
);
/** Writable subagents sit outside the read-only ones, so named specialists never see `delegate`. */
const delegating = (inner: ToolGateway): ToolGateway =>
  subagentsOn ? withDelegate(inner, subagentOptions, delegateHost, agents) : inner;
// Outermost, so every tool the host adds answers to the core's mode and role limits.
/** Activated deferred tools; resume/fork/clone refill it from the loaded transcript. */
const activatedTools: string[] = [];
/** Instruction files of subdirectories already brought into this run, so each is injected once. */
const conventionLayers = new Set<string>();
/** The hooked chain subagents run over; assigned once assembly finishes, before any call can happen. */
const hookedTools = withHooks(
  withDeferredTools(
    delegating(
      withSubagent(
        withMcp(
          withVisualChecks(
            withBrowser(
              withSearch(
                withWeb(
                  withSkills(
                    withMemory(
                      withCodeSearch(
                        withRepoIndex(
                          withTodos(
                            withLayeredConventions(core, workspace, undefined, conventionLayers),
                          ),
                          {
                            root: workspace,
                            store: indexPathFor(home, workspace),
                            listFiles: () => core.indexFiles(),
                            readFile: (path, known, maxBytes) =>
                              core.readIndexFile(path, known, maxBytes),
                          },
                        ),
                        {
                          root: workspace,
                          store: codeIndexPathFor(home, workspace),
                          key: codeIndexKey,
                          listFiles: () => core.indexFiles(),
                          readFile: (path, known, maxBytes) =>
                            core.readIndexFile(path, known, maxBytes),
                          embedder: () => codeEmbedder,
                          record: (what, detail) =>
                            void core.recordFetch(what, detail).catch(() => undefined),
                          // One run, one answer at a time: no watcher, searches refresh themselves.
                          watch: false,
                        },
                      ),
                      MEMORY_FILE,
                      join(home, "AGENTS.md"),
                    ),
                    skills,
                  ),
                  {
                    allowed: (host, url) => core.networkAllows(host, url),
                    record: (url, detail) =>
                      void core.recordFetch(url, detail).catch(() => undefined),
                    fetch,
                  },
                ),
                {
                  // A search service for the command line is given as JSON in the environment.
                  config: () => {
                    const raw = process.env.KAELVIK_SEARCH;
                    if (raw === undefined || raw === "") return undefined;
                    try {
                      const parsed = JSON.parse(raw) as {
                        provider?: string;
                        apiKey?: string;
                        url?: string;
                      };
                      return {
                        provider:
                          parsed.provider === "tavily" || parsed.provider === "brave"
                            ? parsed.provider
                            : "searxng",
                        apiKey: parsed.apiKey ?? "",
                        url: parsed.url ?? "",
                      };
                    } catch {
                      return undefined;
                    }
                  },
                  allowed: async (endpoint) => {
                    const url = new URL(endpoint);
                    return core.networkAllows(url.hostname, endpoint);
                  },
                  record: (query, detail) =>
                    void core.recordFetch(`search: ${query}`, detail).catch(() => undefined),
                  fetch,
                },
              ),
              browser,
            ),
          ),
          {
            clients: () => mcpClients,
            approve: (request, signal) =>
              approvePerson(
                {
                  tool: request.tool,
                  target: request.target,
                  reason: request.reason,
                  confined: request.confined === true,
                  network:
                    request.confined === true ? (mcpPolicy?.network.state ?? "open") : "open",
                  // Even in automatic mode an external call is still put to the person.
                  forced: true,
                },
                signal,
              ),
            record: (tool, target, decision, detail) =>
              void core.recordExternal(tool, target, decision, detail).catch(() => undefined),
          },
        ),
        subagentOptions,
        agents,
        // A read-only subagent's own calls run over the hooked chain, so the
        // person's before_tool hooks see them the way they see the conversation's.
        (inner) => withHooks(inner, hookOptions),
      ),
    ),
    { active: activatedTools },
  ),
  hookOptions,
);
const tools = limited(hookedTools, core);

/** What the person's memory file says, for the prompt; nothing when it does not exist yet. */
function cliUserMemory(): { file: string; text: string } | undefined {
  const file = join(home, "AGENTS.md");
  try {
    if (!existsSync(file)) return undefined;
    return { file, text: readFileSync(file, "utf8").slice(0, MAX_CONVENTIONS + 1) };
  } catch {
    return undefined;
  }
}

const found = loadConventions(workspace);
const personal = cliUserMemory();
const base =
  systemPrompt({
    platform: `${platform()}-${process.arch}`,
    tools: (await tools.list()).filter((tool) => tool.deferred !== true).map((tool) => tool.name),
    ...(found === undefined ? {} : { conventions: found }),
    ...(personal === undefined ? {} : { userMemory: personal }),
    linkedDirs: addDirs,
  }) + skillsPrompt(skills);
const savedAt = sessionPath(home, workspace);
let history: Message[] = [];
let checkpoint: Checkpoint | undefined;

/** The conversation this process is continuing right now. A runner may pin it to the task id so the control plane can correlate the uploaded replay (ADR 0068). */
const pinnedSession = process.env.KAELVIK_RUNNER_SESSION_ID;
let conversation: CliConversation = {
  id:
    typeof pinnedSession === "string" && /^[0-9a-f-]{36}$/i.test(pinnedSession)
      ? pinnedSession
      : randomUUID(),
  stored: 0,
  revision: 0,
  writes: Promise.resolve(),
};

function asCheckpoint(value: unknown): Checkpoint | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const checkpoint = value as Partial<Checkpoint>;
  return typeof checkpoint.summary === "string" &&
    typeof checkpoint.upTo === "number" &&
    Array.isArray(checkpoint.requests)
    ? (checkpoint as Checkpoint)
    : undefined;
}

/** Reads a whole stored conversation, a bounded piece at a time. */
async function readConversation(id: string): Promise<
  | {
      title: string;
      revision: number;
      messages: Message[];
      checkpoint: Checkpoint | undefined;
      parent?: string;
      fork?: number;
    }
  | undefined
> {
  const pages: Message[][] = [];
  let before: number | undefined;
  let revision: number | undefined;
  let title = "";
  let checkpoint: Checkpoint | undefined;
  let parent: string | undefined;
  let fork: number | undefined;
  do {
    const page = await core.readSession(id, before, 500).catch(() => undefined);
    if (
      page === undefined ||
      !Number.isSafeInteger(page.revision) ||
      (revision !== undefined && page.revision !== revision) ||
      page.start + page.messages.length !== (before ?? page.total) ||
      (page.start > 0 && page.messages.length === 0)
    )
      return undefined;
    revision = page.revision;
    pages.unshift(page.messages as Message[]);
    title = page.title;
    checkpoint = asCheckpoint(page.checkpoint);
    parent = page.parent;
    fork = page.fork;
    before = page.start;
  } while (before > 0);
  return {
    title,
    messages: pages.flat(),
    revision,
    checkpoint,
    ...(parent !== undefined && fork !== undefined ? { parent, fork } : {}),
  };
}

function firstTitle(messages: readonly Message[]): string {
  const first = messages.find((message) => message.role === "user")?.content;
  return (
    (typeof first === "string" ? first : t("cli.session")).replace(/\s+/g, " ").slice(0, 40) ||
    t("cli.session")
  );
}

/** Moves the one plaintext file older CLI versions wrote into the encrypted store once. */
async function importLegacySession(): Promise<void> {
  if (!storing) return;
  const existing = await core.listSessions().catch(() => []);
  const legacy = loadSession(savedAt, workspace);
  if (legacy === undefined || legacy.length === 0) return;
  let legacyAt = 0;
  try {
    legacyAt = statSync(savedAt).mtimeMs;
  } catch {
    return;
  }
  // A signed-in older CLI may already have replay sessions in the store while
  // its newer plaintext continuity file is still the one worth migrating.
  if ((existing[0]?.updatedAt ?? 0) >= legacyAt) return;
  try {
    await core.appendSession(randomUUID(), firstTitle(legacy), 0, legacy);
  } catch (error) {
    note(
      `${t("cli.importFail", { error: error instanceof Error ? error.message : String(error) })}\n`,
    );
  }
}

await importLegacySession();
if (resume) {
  const summaries = storing ? await core.listSessions().catch(() => []) : [];
  const latest = summaries[0];
  const saved = latest === undefined ? undefined : await readConversation(latest.id);
  if (latest === undefined || saved === undefined) {
    note(`${t("cli.noResume")}\n`);
  } else {
    history = saved.messages;
    activatedTools.splice(0, activatedTools.length, ...replayedTools(history));
    checkpoint = saved.checkpoint;
    conversation = {
      id: latest.id,
      stored: history.length,
      revision: saved.revision,
      writes: Promise.resolve(),
      ...(saved.parent !== undefined && saved.fork !== undefined
        ? { parent: saved.parent, fork: saved.fork }
        : {}),
    };
    note(`${t("cli.resumed", { count: saved.messages.length })}\n`);
  }
}
/** Snapshots of the files the last task changed, newest last, for /undo. */
let changed: { snapshot: string; file: string }[] = [];
/** Tokens the session has spent across every task so far, for /cost. */
const spent = { tasks: 0, input: 0, output: 0, cached: 0 };
function resetSpent(): void {
  spent.tasks = 0;
  spent.input = 0;
  spent.output = 0;
  spent.cached = 0;
}
/** What the CLI answers itself: /name lines the model never sees. */
const BUILTINS: readonly { name: string; description: MessageKey; usage?: string }[] = [
  { name: "clear", description: "cli.cmd.clear" },
  { name: "compact", description: "cli.cmd.compact" },
  { name: "context", description: "ctxArchive.desc" },
  { name: "cost", description: "cli.cmd.cost" },
  { name: "model", description: "cli.cmd.model" },
  { name: "plan", description: "cli.cmd.plan" },
  { name: "agent", description: "cli.cmd.agent" },
  { name: "undo", description: "cli.cmd.undo" },
  { name: "tree", description: "cli.cmd.tree", usage: t("cli.cmd.tree.u") },
  { name: "fork", description: "cli.cmd.fork", usage: t("cli.cmd.fork.u") },
  { name: "clone", description: "cli.cmd.clone" },
  { name: "verify", description: "cli.cmd.verify", usage: "on|off" },
  { name: "auto", description: "cli.cmd.auto" },
  { name: "ask", description: "cli.cmd.ask" },
  { name: "review", description: "cli.cmd.review" },
  { name: "init", description: "cli.cmd.init" },
  { name: "help", description: "cli.cmd.help" },
  { name: "exit", description: "cli.cmd.exit" },
];

/** Prompts for the built-ins that are really requests to the agent. */
const BUILTIN_PROMPTS: Readonly<Record<string, MessageKey>> = {
  review: "cli.prompt.review",
  init: "cli.prompt.init",
};

const thousands = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : `${n}`);

/**
 * Adds what this run's transcript gained to the core store, then offers the
 * store's verified stream to the uploader. Writes are queued so truncation
 * and checkpoint records land in the order the engine produced them.
 */
function recordReplay(
  messages: readonly Message[],
  title: string,
  checkpoint: Checkpoint | undefined,
  clear = false,
): void {
  if (storing) {
    const snapshot = [...messages];
    const current = conversation;
    const write = () => writeHistory(current, core, snapshot, title, checkpoint, clear);
    current.writes = current.writes.then(write).catch((error: unknown) => {
      note(
        t("cli.recordFail", { error: error instanceof Error ? error.message : String(error) }) +
          "\n",
      );
    });
  }
  void replay?.uploader.flush().catch((error: unknown) => {
    note(
      `${t("cli.replayFail", { error: error instanceof Error ? error.message : String(error) })}\n`,
    );
  });
}

interface CliTreeRow {
  session: StoredSummary;
  depth: number;
  detached: boolean;
}

/** The same forest semantics as the desktop tree: bad lineage degrades to detached roots. */
function cliTreeRows(sessions: readonly StoredSummary[]): CliTreeRow[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const cyclic = new Set<string>();
  for (const session of sessions) {
    const chain = new Map<string, number>();
    let current: StoredSummary | undefined = session;
    while (current !== undefined) {
      const seen = chain.get(current.id);
      if (seen !== undefined) {
        for (const id of [...chain.keys()].slice(seen)) cyclic.add(id);
        break;
      }
      chain.set(current.id, chain.size);
      current = current.parent === undefined ? undefined : byId.get(current.parent);
    }
  }
  const children = new Map<string, StoredSummary[]>();
  const roots: StoredSummary[] = [];
  const detached = new Set<string>();
  for (const session of sessions) {
    const parent =
      session.parent === undefined || cyclic.has(session.id) ? undefined : byId.get(session.parent);
    if (parent === undefined || parent.id === session.id) {
      roots.push(session);
      if (session.parent !== undefined) detached.add(session.id);
    } else {
      const list = children.get(parent.id) ?? [];
      list.push(session);
      children.set(parent.id, list);
    }
  }
  const latest = new Map<string, number>();
  const measuring = new Set<string>();
  const latestAt = (session: StoredSummary): number => {
    const known = latest.get(session.id);
    if (known !== undefined) return known;
    if (measuring.has(session.id)) return session.updatedAt;
    measuring.add(session.id);
    let newest = session.updatedAt;
    for (const child of children.get(session.id) ?? []) newest = Math.max(newest, latestAt(child));
    measuring.delete(session.id);
    latest.set(session.id, newest);
    return newest;
  };
  const byNewest = (a: StoredSummary, b: StoredSummary) => latestAt(b) - latestAt(a);
  roots.sort(byNewest);
  for (const list of children.values()) list.sort(byNewest);
  const rows: CliTreeRow[] = [];
  const emitted = new Set<string>();
  const emit = (session: StoredSummary, depth: number): void => {
    if (emitted.has(session.id)) return;
    emitted.add(session.id);
    rows.push({ session, depth, detached: detached.has(session.id) });
    for (const child of children.get(session.id) ?? []) emit(child, depth + 1);
  };
  for (const root of roots) emit(root, 0);
  for (const session of sessions.filter((item) => !emitted.has(item.id)).sort(byNewest)) {
    emit(session, 0);
  }
  return rows;
}

/** Prints the tree and returns the rows in the same order as their temporary numbers. */
async function showTree(): Promise<CliTreeRow[]> {
  if (!storing) {
    note(`${t("cli.treeNoStore")}\n`);
    return [];
  }
  const sessions = await core.listSessions().catch(() => []);
  if (sessions.length === 0) {
    note(`${t("cli.treeEmpty")}\n`);
    return [];
  }
  const rows = cliTreeRows(sessions);
  const lines = rows.map((row, index) => {
    const current = row.session.id === conversation.id ? t("cli.tree.current") : "";
    const branch =
      row.session.parent === undefined
        ? row.detached
          ? t("cli.tree.detached")
          : ""
        : t("cli.tree.forkN", {
            n: row.session.fork ?? 0,
            mark: row.detached ? t("cli.tree.detached") : "",
          });
    return `${"  ".repeat(row.depth)}  ${index + 1}. ${row.session.title || t("cli.session")}（${t("cli.tree.msgs", { count: row.session.count, branch })}）${current}`;
  });
  note(t("cli.tree.head", { count: sessions.length, lines: lines.join("\n") }));
  return rows;
}

async function switchConversation(id: string): Promise<void> {
  await conversation.writes;
  const found = await readConversation(id);
  if (found === undefined) {
    note(`${t("cli.openFail")}\n`);
    return;
  }
  history = found.messages;
  activatedTools.splice(0, activatedTools.length, ...replayedTools(history));
  checkpoint = found.checkpoint;
  changed = [];
  resetSpent();
  conversation = {
    id,
    stored: history.length,
    revision: found.revision,
    writes: Promise.resolve(),
    ...(found.parent !== undefined && found.fork !== undefined
      ? { parent: found.parent, fork: found.fork }
      : {}),
  };
  note(`${t("cli.switched", { title: found.title || t("cli.session"), count: history.length })}\n`);
}

async function cloneConversation(): Promise<void> {
  if (!storing) {
    note(`${t("cli.cloneNoStore")}\n`);
    return;
  }
  await conversation.writes;
  const found = await readConversation(conversation.id);
  if (found === undefined || found.messages.length === 0) {
    note(`${t("cli.cloneEmpty")}\n`);
    return;
  }
  const copy = randomUUID();
  try {
    await core.appendSession(copy, found.title, 0, found.messages, found.checkpoint, {
      parent: conversation.id,
      fork: found.messages.length,
    });
    note(t("cli.cloned", { count: found.messages.length }));
  } catch (error) {
    note(
      `${t("cli.cloneFail", { error: error instanceof Error ? error.message : String(error) })}\n`,
    );
  }
}

function userMessagePositions(): number[] {
  return history.flatMap((message, index) => (message.role === "user" ? [index] : []));
}

async function forkConversation(args: string): Promise<void> {
  const positions = userMessagePositions();
  if (args === "list") {
    note(
      positions.length === 0
        ? `${t("cli.noUserMsg")}\n`
        : `${t("cli.forkList", {
            lines: positions
              .map((at, index) => {
                const content = history[at]?.content;
                return `  ${index + 1}. ${(typeof content === "string" ? content : "").replace(/\s+/g, " ").slice(0, 80)}`;
              })
              .join("\n"),
          })}\n`,
    );
    return;
  }
  if (!storing) {
    note(`${t("cli.forkNoStore")}\n`);
    return;
  }
  let forkAt = history.length;
  let description = t("cli.forkEnd");
  if (args !== "") {
    const ordinal = Number(args);
    const at = Number.isInteger(ordinal) && ordinal >= 1 ? positions[ordinal - 1] : undefined;
    if (at === undefined) {
      note(`${t("cli.forkBad")}\n`);
      return;
    }
    forkAt = at;
    description = t("cli.forkAt", { n: ordinal });
  }
  await conversation.writes;
  const found = await readConversation(conversation.id);
  if (found === undefined || forkAt > found.messages.length) {
    note(`${t("cli.forkNotSaved")}\n`);
    return;
  }
  const branch = randomUUID();
  const messages = found.messages.slice(0, forkAt);
  const carryCheckpoint = forkAt === found.messages.length ? found.checkpoint : undefined;
  let revision: number;
  try {
    const receipt = await core.appendSession(branch, found.title, 0, messages, carryCheckpoint, {
      parent: conversation.id,
      fork: forkAt,
    });
    revision = receipt.revision;
  } catch (error) {
    note(
      `${t("cli.forkFail", { error: error instanceof Error ? error.message : String(error) })}\n`,
    );
    return;
  }
  history = messages;
  activatedTools.splice(0, activatedTools.length, ...replayedTools(history));
  checkpoint = carryCheckpoint;
  changed = [];
  resetSpent();
  conversation = {
    id: branch,
    revision,
    stored: messages.length,
    writes: Promise.resolve(),
    parent: conversation.id,
    fork: forkAt,
  };
  note(t("cli.forked", { where: description, count: messages.length }));
}

/** The subagents a task started, as the result reports them: outcome only, never their output. */
function subagentSummary(before: ReadonlySet<string>) {
  return [...subagentViews.values()]
    .filter((view) => !before.has(view.id))
    .map((view) => ({
      id: view.id,
      title: view.title,
      state: view.state,
      files: view.files.map((file) => file.path),
      ...(view.verification === undefined ? {} : { verification: view.verification }),
    }));
}

/** Runs one task and prints what the agent does as it goes. */
async function ask(
  raw: string,
  options: { signal?: AbortSignal; observe?: (event: MachineOutput) => void } = {},
): Promise<JsonResult> {
  const emit = (event: MachineOutput): void => {
    if (jsonLines) process.stdout.write(`${JSON.stringify(event)}\n`);
    options.observe?.(event);
  };
  emit({
    type: "start",
    task: raw,
    workspace,
    model: gateway?.model ?? KAELVIK_MODEL_NAME ?? "",
  });
  let text = expandCommand(raw, commands);
  // The session's hooks fire as on the desktop: a session_start once, its
  // output joining the first submission; a prompt hook may refuse outright,
  // and what the rest print joins the submission as marked-off context.
  if (!hookSessionStarted) {
    hookSessionStarted = true;
    const outcomes = await runEventHooks("session_start", {}, hookOptions).catch(() => []);
    const context = outcomes
      .filter((outcome) => outcome.code === 0 && outcome.stdout !== "")
      .map((outcome) => outcome.stdout);
    if (context.length > 0) {
      text = `${text}\n\n<session-context>\n${context.join("\n\n")}\n</session-context>`;
    }
  }
  const replayTitle = text.replace(/\s+/g, " ").slice(0, 40) || t("cli.session");
  changed = [];
  let steps = 0;
  let streamed = false;
  let thinking = false;
  const started = Date.now();
  let answer = "";
  let reason = "completed";
  let failure: string | undefined;
  let usage: unknown;
  let verification: VerifyReport | undefined;
  const subagentsBefore = new Set(subagentViews.keys());
  const finish = (result: JsonResult): JsonResult => {
    emit({ type: "result", ...result });
    // `--output json` keeps its older contract: exactly one untyped summary object.
    if (json) process.stdout.write(`${jsonResult(result)}\n`);
    return result;
  };
  {
    const outcomes = await runEventHooks("prompt", { prompt: text }, hookOptions).catch(() => []);
    const refusal = outcomes.find((outcome) => outcome.code !== 0);
    if (refusal !== undefined) {
      return finish({
        result: "",
        reason: "error",
        error: t("cli.hookRefused", { reason: refusal.stderr || refusal.hook.command }),
        steps: 0,
        seconds: Math.round((Date.now() - started) / 1000),
        changed: [],
      });
    }
    const context = outcomes
      .filter((outcome) => outcome.code === 0 && outcome.stdout !== "")
      .map((outcome) => outcome.stdout);
    if (context.length > 0) {
      text = `${text}\n\n<hook-context>\n${context.join("\n\n")}\n</hook-context>`;
    }
  }
  history = [...history, { role: "user", content: text }];
  // Baselines as they are when this task starts; one changed behind the checks' back during it fails.
  visual?.snapshot();
  // What a submission stamps on the pushed commit (FR-CR-05); the conversation
  // it names may have been switched or forked since the last turn.
  void core
    .setSubmitContext({
      session: conversation.id,
      model: gateway?.model ?? KAELVIK_MODEL_NAME ?? "",
    })
    .catch(() => undefined);
  try {
    for await (const event of runAgent({
      model,
      tools,
      system: base + environmentPrompt({ root: workspace }),
      messages: history,
      maxTurns: 80,
      ...(fallbackModels.length === 0 ? {} : { fallbacks: fallbackModels }),
      // KAELVIK_BUDGET_TOKENS caps what one run may spend; an unattended run
      // cannot be asked, so reaching it ends the run (ADR 0088).
      ...(tokenCap === undefined
        ? {}
        : {
            budget: async (used) =>
              used.inputTokens + used.outputTokens > tokenCap
                ? `token budget of ${tokenCap} reached`
                : undefined,
          }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      // Compaction can squeeze the injected layers out of what the model
      // sees: forgotten here, they re-enter with the next file they govern.
      beforeCompaction: async () => {
        conventionLayers.clear();
        await runEventHooks("pre_compact", {}, hookOptions).catch(() => undefined);
      },
      context: { maxInputTokens: contextTokens },
      // Writable subagents work in worktrees of their own, so several may run in one turn at once.
      parallel: (call) => LOOKING.has(call.name) || runsApart(call, agents),
      ...(checkpoint === undefined ? {} : { checkpoint }),
      // Checks run through the same core as the agent's commands: sandboxed, under policy, audited.
      ...(verifying.enabled
        ? {
            verify: createVerifier({
              root: workspace,
              runner: core,
              settings: verifying,
              ...(() => {
                const project = loadProjectVerify(workspace);
                return project === undefined ? {} : { project };
              })(),
              record: (command, decision, detail) =>
                void core.recordVerification(command, decision, detail).catch(() => undefined),
              ...(visual === undefined ? {} : { visual }),
            }),
          }
        : {}),
    })) {
      const machine = machineEvent(event);
      if (machine !== undefined) emit(machine);
      if (event.type === "verify") {
        showVerify(event);
      } else if (event.type === "tool_start") {
        steps += 1;
        note(`→ ${event.call.name} ${JSON.stringify(event.call.arguments).slice(0, 120)}\n`);
      } else if (event.type === "tool_end") {
        const review = event.outcome.details?.review;
        if (typeof review === "object" && review !== null && !Array.isArray(review)) {
          const { snapshot, path } = review as { snapshot?: unknown; path?: unknown };
          if (typeof snapshot === "string") {
            changed.push({ snapshot, file: typeof path === "string" ? path : "?" });
          }
        }
        if (event.outcome.isError) {
          note(`  ✗ ${event.outcome.content.trim().slice(0, 160)}\n`);
        }
      } else if (event.type === "text_delta") {
        if (thinking) {
          thinking = false;
          process.stderr.write("\n");
        }
        streamed = true;
        answer += event.text;
        if (!json && !jsonLines && !rpc) process.stdout.write(event.text);
      } else if (event.type === "thinking_delta") {
        // Reasoning goes to stderr in a dim style so it never mixes into
        // piped output or the transcript.
        thinking = true;
        process.stderr.write(`\x1b[2m${event.text}\x1b[0m`);
      } else if (event.type === "retry") {
        note(
          `${t("cli.retry", { reason: event.reason, secs: Math.round(event.delayMs / 1000) })}\n`,
        );
      } else if (event.type === "model_fallback") {
        note(`${t("cli.modelFallback", { model: event.model })}\n`);
      } else if (event.type === "turn_end") {
        if (event.checkpoint !== undefined) checkpoint = event.checkpoint;
        recordReplay(event.messages, replayTitle, event.checkpoint);
      } else if (event.type === "run_end") {
        recordReplay(event.messages, replayTitle, event.checkpoint);
        history = [...event.messages];
        reason = event.reason;
        failure = event.error;
        verification = event.verification;
        usage = event.usage;
        spent.tasks += 1;
        spent.input += event.usage.inputTokens;
        spent.output += event.usage.outputTokens;
        spent.cached += event.usage.cachedInputTokens;
        if (event.reason !== "completed") {
          const why = event.reason === "stalled" ? t("cli.stalled") : event.reason;
          note(`${t("cli.runEnd", { why, error: event.error ? `, ${event.error}` : "" })}\n`);
        }
      }
    }
  } catch (error) {
    process.stderr.write(`\n${t("cli.error", { error: (error as Error).message })}\n`);
    return finish({
      result: answer,
      reason: "error",
      error: (error as Error).message,
      steps,
      seconds: Math.round((Date.now() - started) / 1000),
      changed: changed.map((item) => item.file),
    });
  }
  const startedSubagents = subagentSummary(subagentsBefore);
  const result = finish({
    result: answer,
    reason,
    error: failure,
    steps,
    seconds: Math.round((Date.now() - started) / 1000),
    changed: changed.map((item) => item.file),
    usage,
    ...(verification === undefined ? {} : { verification }),
    ...(startedSubagents.length === 0 ? {} : { subagents: startedSubagents }),
  });
  if (streamed && !json && !jsonLines) process.stdout.write("\n");
  note(`${t("cli.summary", { steps, secs: Math.round((Date.now() - started) / 1000) })}\n`);
  if (verification !== undefined && verification.status !== "passed") {
    note(`${verificationMarkdown(verification).replaceAll("**", "")}\n`);
  }
  if (changed.length > 0) {
    note(
      t("cli.changed", {
        count: changed.length,
        files: changed.map((item) => item.file).join(", "),
      }),
    );
  }
  return result;
}

function objectParams(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Handles one line of the line-delimited JSON-RPC 2.0 machine interface. */
async function handleRpcInput(line: string): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    rpcError(null, -32700, "invalid JSON");
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    rpcError(null, -32600, "expected one JSON-RPC request object per line");
    return;
  }
  const message = parsed as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const id =
    typeof message.id === "string" || typeof message.id === "number" ? message.id : undefined;
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    rpcError(id ?? null, -32600, "invalid JSON-RPC request");
    return;
  }
  // Client notifications have no way to receive a run id or an error; the contract is request/response.
  if (id === undefined) return;
  const params = objectParams(message.params);
  const invalid = () => rpcError(id, -32602, "invalid params");
  try {
    switch (message.method) {
      case "initialize":
        rpcRespond(id, {
          protocolVersion: 1,
          workspace,
          model: gateway?.model ?? KAELVIK_MODEL_NAME ?? "",
          mode: currentMode,
          busy: running,
        });
        return;
      case "prompt": {
        if (typeof params.text !== "string" || params.text.trim() === "") {
          invalid();
          return;
        }
        if (running || rpcState.current !== undefined) {
          rpcApplicationError(id, "busy", "another run is active");
          return;
        }
        const runId = randomUUID();
        const controller = new AbortController();
        running = true;
        const done = (async () => {
          // Let the prompt response reach the client before the first event.
          await new Promise((resolve) => setImmediate(resolve));
          try {
            await ask(params.text as string, {
              signal: controller.signal,
              observe: (event) => rpcNotify("agent/event", { runId, event }),
            });
          } catch (error) {
            rpcNotify("agent/event", {
              runId,
              event: {
                type: "result",
                result: "",
                reason: "error",
                error: error instanceof Error ? error.message : String(error),
                steps: 0,
                seconds: 0,
                changed: [],
              },
            });
          } finally {
            running = false;
            clearRpcRun(rpcState, runId);
          }
        })();
        void done.catch(() => undefined);
        rpcState.current = { id: runId, controller, done };
        rpcRespond(id, { runId });
        return;
      }
      case "cancel": {
        if (params.runId !== undefined && typeof params.runId !== "string") {
          invalid();
          return;
        }
        const current = rpcState.current;
        const cancelled =
          current !== undefined && (params.runId === undefined || params.runId === current.id);
        if (cancelled) current?.controller.abort();
        rpcRespond(id, { cancelled });
        return;
      }
      case "approve": {
        if (
          typeof params.id !== "string" ||
          typeof params.approved !== "boolean" ||
          (params.scope !== undefined && params.scope !== "once" && params.scope !== "session") ||
          (params.reason !== undefined && typeof params.reason !== "string") ||
          (params.command !== undefined && typeof params.command !== "string") ||
          (params.answer !== undefined && typeof params.answer !== "string")
        ) {
          invalid();
          return;
        }
        const settle = rpcState.approvals.get(params.id);
        if (settle === undefined) {
          rpcApplicationError(id, "unknown_approval", "no approval with that id is waiting");
          return;
        }
        const approved: boolean | "session" =
          params.approved && params.scope === "session" ? "session" : params.approved;
        const answer: ApprovalAnswer =
          typeof params.command === "string" && params.approved
            ? { approved: params.scope === "session" ? "session" : true, command: params.command }
            : params.approved && typeof params.answer === "string"
              ? { approved: true, answer: params.answer }
              : !params.approved && typeof params.reason === "string"
                ? { approved: false, reason: params.reason }
                : approved;
        settle(answer);
        rpcRespond(id, {});
        return;
      }
      case "mode.set": {
        if (params.mode !== "plan" && params.mode !== "agent") {
          invalid();
          return;
        }
        for (const sub of subCores) await sub.setMode(params.mode).catch(() => undefined);
        await core.setMode(params.mode);
        currentMode = params.mode;
        rpcRespond(id, {});
        return;
      }
      case "shutdown":
        rpcState.current?.controller.abort();
        rpcState.finish?.();
        rpcRespond(id, {});
        return;
      default:
        rpcError(id, -32601, "method not found");
    }
  } catch (error) {
    rpcError(id, -32603, error instanceof Error ? error.message : String(error));
  }
}

/** Runs the RPC server until the client closes stdin or asks for shutdown. */
async function rpcLoop(): Promise<void> {
  rpcState.accepting = true;
  for (const line of rpcState.backlog.splice(0)) void handleRpcInput(line);
  if (!rpcState.inputClosed) {
    await new Promise<void>((resolve) => {
      rpcState.finish = resolve;
    });
  }
  rpcState.accepting = false;
  rpcState.current?.controller.abort();
  if (rpcState.current !== undefined) {
    await Promise.race([
      rpcState.current.done.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
  }
}

/** Interactive loop: a task per line until /exit. */
async function interactive(): Promise<void> {
  process.stderr.write(t("cli.banner", { workspace }));
  for (;;) {
    const read = await nextLine("\n> ");
    if (read === undefined) break; // stdin closed
    let line = read.trim();
    if (line === "") continue;
    if (line === "/exit" || line === "/quit") break;
    const parsed = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(line);
    const name = parsed?.[1]?.toLowerCase();
    const args = (parsed?.[2] ?? "").trim();
    // Custom commands take precedence except the deliberately local context inspector.
    const builtin =
      name !== undefined &&
      (name === "context" || !commands.some((command) => command.name === name)) &&
      BUILTINS.some((item) => item.name === name);
    if (builtin && name === "exit") break;
    if (builtin && name === "help") {
      note(
        t("cli.helpHead") +
          "\n" +
          [
            ...BUILTINS.filter(
              (item) =>
                item.name === "context" || !commands.some((command) => command.name === item.name),
            ).map(
              (item) =>
                `  /${item.name}${item.usage === undefined ? "" : ` ${item.usage}`} — ${t(item.description)}`,
            ),
            ...commands
              .filter((command) => command.name.toLowerCase() !== "context")
              .map((command) =>
                t("cli.helpCustom", { name: command.name, desc: command.description }),
              ),
          ].join("\n") +
          "\n",
      );
      continue;
    }
    if (builtin && name === "tree") {
      const rows = await showTree();
      if (args !== "") {
        const ordinal = Number(args);
        const row = Number.isInteger(ordinal) && ordinal >= 1 ? rows[ordinal - 1] : undefined;
        if (row === undefined) note(`${t("cli.treeBad")}\n`);
        else await switchConversation(row.session.id);
      }
      continue;
    }
    if (builtin && name === "clone") {
      await cloneConversation();
      continue;
    }
    if (builtin && name === "fork") {
      await forkConversation(args);
      continue;
    }
    if (builtin && name === "clear") {
      history = [];
      checkpoint = undefined;
      changed = [];
      recordReplay([], t("cli.session"), undefined, true);
      note(`${t("cli.cleared")}\n`);
      continue;
    }
    if (builtin && name === "context") {
      note(`${inspectContext(history, checkpoint, args)}\n`);
      continue;
    }
    if (builtin && name === "compact") {
      if (history.length < 3) {
        note(`${t("cli.short")}\n`);
        continue;
      }
      const before = checkpoint?.upTo ?? 0;
      const result = await compact(
        model,
        history,
        checkpoint,
        { maxInputTokens: contextTokens, keepTokens: Math.min(4000, contextTokens * 0.1) },
        new AbortController().signal,
      );
      if (result.checkpoint.upTo <= before) {
        note(`${t("cli.noCompact")}\n`);
        continue;
      }
      checkpoint = result.checkpoint;
      recordReplay(history, firstTitle(history), checkpoint);
      note(
        result.fallback
          ? `${t("cli.compactDrop", { count: result.checkpoint.upTo - before })}\n`
          : `${t(result.checkpoint.receipt?.partial ? "cli.compactPartial" : "cli.compacted", { count: result.checkpoint.upTo - before })}\n`,
      );
      continue;
    }
    if (builtin && name === "cost") {
      note(
        spent.tasks === 0
          ? `${t("cli.costNone")}\n`
          : `${t("cli.cost", {
              tasks: spent.tasks,
              input: thousands(spent.input),
              output: thousands(spent.output),
              total: thousands(spent.input + spent.output),
              cached: thousands(spent.cached),
            })}\n`,
      );
      continue;
    }
    if (builtin && name === "model") {
      note(
        gateway !== undefined
          ? `${t("cli.modelGw", { model: gateway.model ?? "" })}\n`
          : `${t("cli.modelLocal", { model: KAELVIK_MODEL_NAME ?? "" })}\n`,
      );
      continue;
    }
    if (builtin && name === "verify") {
      if (args === "on" || args === "off") verifying = { ...verifying, enabled: args === "on" };
      note(
        verifying.enabled
          ? `${t("cli.verifyOn", { max: verifying.maxRounds })}\n`
          : `${t("cli.verifyOff")}\n`,
      );
      continue;
    }
    if (builtin && (name === "auto" || name === "ask")) {
      auto = name === "auto";
      note(`${t("cli.autoSwitch", { mode: t(auto ? "cli.autoOn" : "cli.askOn") })}\n`);
      continue;
    }
    if (builtin && (name === "plan" || name === "agent")) {
      const mode = name === "plan" ? "plan" : "agent";
      currentMode = mode;
      for (const sub of subCores) await sub.setMode(mode).catch(() => undefined);
      await core
        .setMode(mode)
        .then(() =>
          note(
            `${t("cli.modeEnter", { mode: t(mode === "plan" ? "cli.modePlan" : "cli.modeAgent") })}\n`,
          ),
        )
        .catch((error: Error) => note(`${t("cli.modeFail", { error: error.message })}\n`));
      continue;
    }
    if (builtin && name === "undo") {
      if (changed.length === 0) {
        note(`${t("cli.undoNone")}\n`);
        continue;
      }
      for (const item of [...changed].reverse()) {
        await core
          .rollback(item.snapshot)
          .then((status) => note(`  ${item.file}: ${status}\n`))
          .catch((error: Error) =>
            note(`  ${item.file}: ` + `${t("cli.undoFail", { error: error.message })}\n`),
          );
      }
      changed = [];
      continue;
    }
    if (builtin && BUILTIN_PROMPTS[name] !== undefined) {
      line =
        args === ""
          ? t(BUILTIN_PROMPTS[name])
          : t("cli.promptExtra", { prompt: t(BUILTIN_PROMPTS[name]), args });
    }
    if (running) {
      note(`${t("cli.busy")}\n`);
      continue;
    }
    running = true;
    await ask(line);
    running = false;
  }
}

try {
  if (prompt !== undefined) await ask(prompt);
  else if (rpc) await rpcLoop();
  else await interactive();
} finally {
  await runEventHooks("stop", {}, hookOptions).catch(() => undefined);
  await conversation.writes;
  if (replay !== undefined) {
    await replay.uploader.drain().catch((error: unknown) => {
      note(
        t("cli.replayFail", { error: error instanceof Error ? error.message : String(error) }) +
          "\n",
      );
    });
  }
  rl.close();
  browser.kill();
  for (const client of mcpClients) client.stop();
  for (const sub of subCores) sub.close();
  core.close();
}
