import type { PolicyDlp } from "./redact.js";

export * from "./core.generated.js";
export { nextAfter, parse, type Schedule } from "./cron.js";
export * from "./redact.js";

/**
 * The tools a policy may name: the security core's own, then the ones the
 * desktop provides (an investigating subagent, fetching a web page, and
 * "mcp" for every tool of every external server).
 */
export const TOOL_NAMES = [
  "file_read",
  "file_list",
  "file_search",
  "file_find",
  "symbol_search",
  "repo_outline",
  "codebase_search",
  "go_to_definition",
  "find_references",
  "hover",
  "workspace_symbols",
  "diagnostics",
  "rename_symbol",
  "code_action",
  "file_edit",
  "file_delete",
  "file_write",
  "shell_run",
  "shell_exec",
  "shell_type",
  "ask_question",
  "tool_search",
  "explore",
  "web_fetch",
  "web_search",
  "browser",
  "mcp",
  "kb_search",
] as const;

/** One stage of a procedure: what it is for and which tools it may use. */
export interface ProcedureStep {
  title: string;
  tools: string[];
  /** Instruction given to the agent while it is in this step. */
  prompt: string;
}

/** A fixed sequence of steps, each ending with the user's approval. */
export interface Procedure {
  id: string;
  title: string;
  steps: ProcedureStep[];
}

/** What the control plane signs. The desktop's security core verifies it before use. */
export interface PolicyBundle {
  version: number;
  org: string;
  issuedAt: number;
  /** After this moment the core refuses the bundle; clients fetch a fresh one well before. */
  expiresAt: number;
  procedures: Procedure[];
  /** Where commands may connect. Absent means the desktop's built-in list. */
  network?: NetworkPolicy;
  /** Whether browser pages face the network rules, per dimension; absent means enforced, as pages always were. */
  browserNetwork?: BrowserNetworkPolicy;
  /** Checks a submission must pass. */
  gates?: Gate[];
  /** The repository this bundle was issued for: `owner/name`, lowercase. The desktop refuses a bundle issued for another. */
  repository?: string;
  /**
   * The project this bundle was issued for and what the person may do in it.
   * Absent when the repository is not a registered project.
   */
  project?: { key: string; name: string; role: ProjectRole | "none" };
  /** The organization's coding standards, given to the agent as written. */
  standards?: string;
  /** The external (MCP) servers the organization allows; while its policy is in force these replace the person's own. */
  mcpServers?: {
    name: string;
    command: string;
    identity?: "user";
    /** Confinement inside the workspace or below it (ADR 0090). */
    dir?: string;
    /** The server's own network allowlist; absent means the command rules. */
    network?: string[];
  }[];
  /** Commands the organization runs at moments in the agent's work; while its policy is in force these replace the person's own hooks. */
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
  /** What the organization decides about the extension market; absent leaves it to each person. */
  extensions?: ExtensionPolicy;
  /** The organization's permission rules and protected paths; absent means only the built-in ones. */
  permissions?: PermissionPolicy;
  /** When true, hosts upload the verified session replay stream (ADR 0027). Absent means off. */
  recordSessions?: boolean;
  /** The organization's outbound-masking rule; while present it overrides each person's own setting. */
  dlp?: PolicyDlp;
  /** Logins that can approve what a policy refusal blocks (FR-AC-11); absent when nobody can. */
  approvers?: string[];
}

/** The exact signed text and its Ed25519 signature in hexadecimal. */
export interface SignedBundle {
  bundle: string;
  signature: string;
}

/** What the core reports about the policy in force. */
export interface PolicySummary {
  version: number;
  signed: boolean;
  procedures: { id: string; title: string; steps: string[] }[];
  network: {
    mode: NetworkPolicy["mode"];
    /** What applies on this desktop, including its own additions while no organization policy is in force. */
    allow: string[];
    /**
     * "open": nothing is restricted. "enforced": a command has no way out
     * except through the list. "advisory": commands are pointed at the list,
     * but a program that ignores that is not stopped on this platform.
     */
    state: "open" | "enforced" | "advisory";
  };
  /** The names of the checks a submission must pass, besides the built-in scan for credentials. */
  gates: string[];
  /** The project the policy in force was issued for, if the repository is one. */
  project?: { key: string; name: string; role: ProjectRole | "none" };
  /** The repository this workspace is, as the core read it when it started; empty when it has none. */
  repository: string;
  standards: string;
  /** The external servers the policy in force allows. Empty while no signed policy applies. */
  mcpServers: {
    name: string;
    command: string;
    identity?: "user";
    dir?: string;
    network?: string[];
  }[];
  /** The organization's hooks in force. Empty while no signed policy applies. */
  hooks: {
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
  /** The organization's rules for the extension market. Absent while no signed policy says anything about it. */
  extensions?: ExtensionPolicy;
  /** The organization's permission rules and protected paths. Absent while the policy in force has none. */
  permissions?: PermissionsInForce;
  /** Present only when the signed policy records session replays (ADR 0027); absent is the privacy-preserving default. */
  recordSessions?: boolean;
  /** The organization's outbound-masking rule; absent leaves the person's own setting. */
  dlp?: PolicyDlp;
  /** Present only while the signed policy in force is past its expiry and the agent is degraded to read-only (FR-AC-13). */
  degraded?: boolean;
  /** Logins that can approve a policy refusal (FR-AC-11); empty under the built-in policy. */
  approvers: string[];
}

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Returns the procedures if `value` is a well-formed list of them, or a sentence saying what is wrong. */
export function parseProcedures(value: unknown): Procedure[] | string {
  if (!Array.isArray(value)) return "procedures must be a list";
  const procedures: Procedure[] = [];
  for (const item of value) {
    if (!isRecord(item) || !isText(item.id) || !isText(item.title)) {
      return "every procedure needs an id and a title";
    }
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(item.id)) {
      return `procedure id "${item.id}" must be lowercase letters, digits and hyphens`;
    }
    if (procedures.some((known) => known.id === item.id)) {
      return `procedure "${item.id}" appears twice`;
    }
    if (!Array.isArray(item.steps) || item.steps.length === 0) {
      return `procedure "${item.id}" needs at least one step`;
    }
    const steps: ProcedureStep[] = [];
    for (const step of item.steps) {
      if (
        !isRecord(step) ||
        !isText(step.title) ||
        !isText(step.prompt) ||
        !Array.isArray(step.tools)
      ) {
        return `every step of "${item.id}" needs a title, a prompt and a tools list`;
      }
      const unknown = step.tools.find((tool) => !(TOOL_NAMES as readonly unknown[]).includes(tool));
      if (unknown !== undefined) {
        return `step "${step.title}" names the unknown tool "${String(unknown)}"`;
      }
      steps.push({ title: step.title, tools: step.tools as string[], prompt: step.prompt });
    }
    procedures.push({ id: item.id, title: item.title, steps });
  }
  return procedures;
}

/** A signed-in person, as the control plane knows them. */
export interface SessionUser {
  id: string;
  /** The name they sign in with at the identity source. */
  login: string;
  name: string;
  role: "admin" | "member";
  /** Which source authenticated this session ("local", "github", "oidc", "scim", "emergency"). */
  provider?: string;
  /** The member's department; names their standards layer and budget pool (FR-CS-01, FR-MG-05). */
  department?: string;
  /** The administrative surfaces this person may reach (ADR 0081). */
  capabilities: string[];
}

/** Which sign-in channels a server currently offers on the console's sign-in screen. */
export interface AuthMethods {
  /** Built-in username + password sign-in (`provider = 'local'`). */
  local: boolean;
  /** Whether at least one active local account already exists in the organization. */
  hasLocalUsers: boolean;
  /** Configured external SSO / device-flow source, e.g. `{ provider: "github" }` or `{ provider: "oidc" }`. */
  sso: { provider: string } | null;
  /** Emergency administrator token recovery sign-in (FR-ID-04). */
  emergencyToken: boolean;
}

/** What a desktop shows while the person approves a sign-in in their browser. */
export interface DeviceSignIn {
  /** Redeems the sign-in when polling. */
  handle: string;
  /** Code to type at `verificationUri`. */
  userCode: string;
  verificationUri: string;
  /** Seconds between polls. */
  interval: number;
  expiresIn: number;
}

export type DeviceSignInResult =
  | { status: "pending" | "slow_down" }
  | {
      status: "failed";
      reason:
        | "expired"
        | "denied"
        | "not_allowed"
        | "disabled"
        | "device_revoked"
        | "device_unbound"
        | "org_ambiguous"
        | "admission_refused";
    }
  | { status: "ok"; token: string; expiresAt: number; user: SessionUser };

/** One authorization decision, as a desktop's security core recorded it. */
export interface AuditEvent {
  /** Position of the record in the desktop's log; with the device and log names it identifies the record. */
  seq: number;
  /** When it happened, in milliseconds since the epoch, by the desktop's clock. */
  ts: number;
  tool: string;
  /** The file or command the decision was about. */
  target: string;
  /** "allowed", "asked", "approved", "refused", "denied", "violation", "loaded", "rejected". */
  decision: string;
  detail: string;
  project: string;
  /** Who was signed in on the desktop when it happened, as the desktop reported it. */
  actor: string;
}

/** What a desktop sends: a batch of records from one of its logs. */
export interface AuditUpload {
  /** Random identifier of this installation. */
  device: string;
  /** Identifies the log file; changes if the log is ever replaced, so positions are not confused. */
  log: string;
  events: AuditEvent[];
}

/** An audit record as the control plane holds it. */
export interface AuditRecord extends AuditEvent {
  /** Position in the organization's record, counting from one. */
  n: number;
  device: string;
  log: string;
  /** Who was signed in when the desktop uploaded the record. */
  uploadedBy: string;
  receivedAt: number;
  hash: string;
}

/** Counts over a slice of the audit record, for the console's summary strip. */
export interface AuditSummary {
  total: number;
  /** Heaviest first; at most ten entries each. */
  byDecision: { key: string; count: number }[];
  byActor: { key: string; count: number }[];
  byTool: { key: string; count: number }[];
  /** Records per UTC day over the queried span, oldest first. */
  byDay: { day: string; count: number }[];
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Returns the upload if `value` is a well-formed one, or a sentence saying what is wrong. */
export function parseAuditUpload(value: unknown): AuditUpload | string {
  if (!isRecord(value) || !isText(value.device) || !isText(value.log)) {
    return "device and log are required";
  }
  if (!Array.isArray(value.events) || value.events.length > 500) {
    return "events must be a list of at most 500";
  }
  const text = (field: unknown): string => (typeof field === "string" ? field : "");
  const events: AuditEvent[] = [];
  for (const event of value.events) {
    if (!isRecord(event) || !isCount(event.seq) || !isCount(event.ts)) {
      return "every event needs a seq and a ts";
    }
    events.push({
      seq: event.seq,
      ts: event.ts,
      tool: text(event.tool),
      target: text(event.target),
      decision: text(event.decision),
      detail: text(event.detail),
      project: text(event.project),
      actor: text(event.actor),
    });
  }
  return { device: value.device, log: value.log, events };
}

/** One verified record of a conversation, as a desktop's replay uploader sends it. */
export interface ReplayFrame {
  /** Position in the conversation's record stream; contiguous, a gap is an alarm. */
  seq: number;
  /** user | assistant | tool_result | system_note — see ADR 0027; tool calls ride inside assistant parts. */
  kind: string;
  /** What happened, bounded on the desktop; shapes are per kind. */
  body: unknown;
}

/** What a desktop sends: a batch of frames from one conversation's stream. */
export interface ReplayUpload {
  /** The conversation the frames belong to. */
  conversation: string;
  /**
   * The repository (`owner/name`) the conversation's workspace is, as the
   * core read it — the permission routing for who may watch the replay.
   * Absent when the workspace is no repository. The desktop is the trusted
   * edge here: it already holds the plaintext, so this tag is routing
   * metadata, not a boundary against it.
   */
  project?: string;
  frames: ReplayFrame[];
}

/** Returns the upload if `value` is a well-formed one, or a sentence saying what is wrong. */
export function parseReplayUpload(value: unknown): ReplayUpload | string {
  if (!isRecord(value) || !isText(value.conversation)) {
    return "conversation is required";
  }
  if (!Array.isArray(value.frames) || value.frames.length === 0 || value.frames.length > 200) {
    return "frames must be a non-empty list of at most 200";
  }
  const frames: ReplayFrame[] = [];
  for (const frame of value.frames) {
    if (!isRecord(frame) || !isCount(frame.seq) || !isText(frame.kind)) {
      return "every frame needs a seq and a kind";
    }
    if (frame.body === undefined) {
      return "every frame needs a body";
    }
    frames.push({ seq: frame.seq, kind: frame.kind, body: frame.body });
  }
  const upload: ReplayUpload = { conversation: value.conversation, frames };
  if (typeof value.project === "string" && value.project.length <= 200) {
    upload.project = value.project;
  }
  return upload;
}

/** Someone in the organization's directory. */
export interface Member {
  id: string;
  login: string;
  name: string;
  role: "admin" | "member";
  status: "active" | "disabled";
  lastLoginAt: number | null;
  /** Identity source ("local", "github", "oidc", "scim", ...). */
  provider?: string;
  /** Epoch ms when the account was created. */
  createdAt?: number;
  /** Named as an administrator in the server's configuration; cannot be demoted or disabled from the console. */
  pinned: boolean;
  /** The member's department; empty means they only follow the organization's own layer. */
  department?: string;
  /** The member's Feishu operator id, when registered for interactive approval cards (ADR 0014). */
  feishuOpenId?: string;
  /** The member's WeCom userid, when registered for interactive approval cards (ADR 0016). */
  wecomUserId?: string;
  /** The member's DingTalk staff userId, when registered for interactive approval cards (ADR 0017). */
  dingtalkUserId?: string;
}

/** Someone allowed to join the first time they sign in. */
export interface Invitation {
  login: string;
  role: "admin" | "member";
  invitedBy: string;
  createdAt: number;
}

/** A machine a member has signed in from. Revoking one kills its sessions and bars it. */
export interface OrgDevice {
  id: string;
  /** The stable key the machine chose for itself when it first signed in. */
  key: string;
  name: string;
  /** The member this device belongs to. */
  login: string;
  lastSeenAt: number;
  /** True once the machine proved it holds the key its key is a fingerprint of (ADR 0024). Absent in servers before then. */
  bound?: boolean;
}

/** One published version of an organization's policy. */
export interface PolicyVersion {
  version: number;
  publishedBy: string;
  publishedAt: number;
  procedures: Procedure[];
  network?: NetworkPolicy;
  /** Whether browser pages face the network rules, per dimension; absent means enforced. */
  browserNetwork?: BrowserNetworkPolicy;
  gates?: Gate[];
  /**
   * The standards' executable half (FR-CS-02): checks every layer declares
   * beside its written rules, composed into each issued bundle's gates — a
   * lower layer may add one, never drop a higher layer's.
   */
  checks?: Gate[];
  standards?: string;
  mcpServers?: {
    name: string;
    command: string;
    identity?: "user";
    /** Confinement inside the workspace or below it (ADR 0090). */
    dir?: string;
    /** The server's own network allowlist; absent means the command rules. */
    network?: string[];
  }[];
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
  extensions?: ExtensionPolicy;
  permissions?: PermissionPolicy;
  /** When true the control plane refuses sign-ins that do not prove a device key (ADR 0024). */
  requireBoundDevices?: boolean;
  /** When true desktops upload the verified session replay stream (ADR 0027). Absent means off. */
  recordSessions?: boolean;
  /** The organization's outbound-masking rule for desktops; absent leaves each person's own setting. */
  dlp?: PolicyDlp;
  /**
   * Per-project rules keyed by `owner/name`. Where a field is present for the
   * repository a bundle is issued to it replaces the organization's field;
   * where it is absent the organization's applies.
   */
  projects?: Record<
    string,
    {
      procedures?: Procedure[];
      network?: NetworkPolicy;
      gates?: Gate[];
      checks?: Gate[];
      standards?: string;
      mcpServers?: {
        name: string;
        command: string;
        identity?: "user";
        /** Confinement inside the workspace or below it (ADR 0090). */
        dir?: string;
        /** The server's own network allowlist; absent means the command rules. */
        network?: string[];
      }[];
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
      permissions?: PermissionPolicy;
      recordSessions?: boolean;
      dlp?: PolicyDlp;
    }
  >;
  /**
   * The middle layer of the standards tree (FR-CS-01): each department's own
   * rules appended between the organization's and the project's, and the
   * department's pooled daily token budget (FR-MG-05). Never enters a signed
   * bundle — the bundle carries the member's own composed layer.
   */
  departments?: Record<string, { standards?: string; dailyTokens?: number; checks?: Gate[] }>;
}

/** The state of the organization at a glance. */
export interface Overview {
  members: { active: number; disabled: number; invited: number };
  /** People with a live sign-in right now. */
  signedIn: number;
  policy: { version: number; publishedBy: string; publishedAt: number } | null;
  audit: {
    total: number;
    /** Records from the last 24 hours, by decision. */
    lastDay: Record<string, number>;
    /** Desktops that reported anything in the last 24 hours. */
    devicesLastDay: number;
  };
}

/** What one person used of the organization's model over a period. */
export interface ModelUsage {
  login: string;
  requests: number;
  /** Requests the model refused or that failed on the way. */
  failed: number;
  inputTokens: number;
  outputTokens: number;
  /** The part of the input the model served from its cache. */
  cachedTokens: number;
  lastAt: number;
}

/**
 * A model the organization's gateway offers, as the console edits it. Its key
 * is never stored or shown: `keyEnv` names the server environment variable
 * holding it, and only names starting with KAELVIK_MODEL_KEY_ are accepted.
 */
export interface OrgModel {
  /** Short identifier desktops ask for, such as "deepseek". */
  key: string;
  label: string;
  /** OpenAI-compatible endpoint, ending before /chat/completions. */
  baseUrl: string;
  /** The model name the endpoint expects. */
  model: string;
  keyEnv: string;
  contextTokens: number;
  /** Tokens one person may use with this model per day; 0 for no limit of its own. */
  dailyTokens: number;
  /** Organization roles that may use it; empty for everyone. */
  roles: ("admin" | "member")[];
  /** Project keys it may be used for; empty for any work, including work outside a project. */
  projects: string[];
  /** Runs inside the organization's own network, so restricted projects may use it. */
  internal: boolean;
  /** Price per million input and output tokens, for cost reports; 0 when not set. */
  inputPrice: number;
  outputPrice: number;
  /** Price per million prompt-cache read/write tokens; 0 bills them at inputPrice. */
  cacheReadPrice: number;
  cacheWritePrice: number;
  /** The wire protocol the endpoint speaks; absent means OpenAI chat completions. */
  protocol?: "openai" | "anthropic";
  /** Chosen when a desktop does not ask for a model it may use. */
  isDefault: boolean;
  enabled: boolean;
  /** Whether the server has the variable named by keyEnv; filled in when listed. */
  keyPresent?: boolean;
}

/** One model a desktop may choose through the gateway. */
export interface GatewayModel {
  id: string;
  name: string;
  contextTokens: number;
  /** Price per million input/output tokens, so a desktop can show the session's cost; 0 when unset. */
  inputPrice: number;
  outputPrice: number;
  /** Price per million prompt-cache read/write tokens; absent bills them at inputPrice. */
  cacheReadPrice?: number;
  cacheWritePrice?: number;
  /** The wire protocol the upstream endpoint speaks; absent means OpenAI chat completions. */
  protocol?: "openai" | "anthropic";
}

/** Use per model over a period, with its cost when the model has prices. */
export interface ModelCost {
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Prompt-cache write tokens, where the provider reported them. */
  cachedWriteTokens?: number;
  /** In the currency the prices were entered in; 0 when the model has no prices. */
  cost: number;
}

/** Use per registered project over a period. */
export interface ProjectUsage {
  /** The project's `owner/name` key; "" covers requests outside a registered project. */
  project: string;
  requests: number;
  /** Distinct members whose requests counted here. */
  members: number;
  inputTokens: number;
  outputTokens: number;
  /** In the currency the models' prices were entered in; 0 when none have prices. */
  cost: number;
}

/** One day's relayed use, for the console's trend strip. */
export interface UsageDay {
  /** ISO date in UTC, "2026-12-07". */
  day: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Adoption and protection picture for the console (FR-AD-04): how much of the
 * organization uses the agent, what the security layer held back and what
 * became of the code it submitted for review — all over the same `days` window.
 */
export interface AdoptionStats {
  /** Members with an active record. */
  members: number;
  /** Members who sent at least one request through the gateway in the period. */
  activeUsers: number;
  /** Tool calls the policy held back in the period (denied, refused or blocked). */
  blocked: number;
  /** Same, by tool, busiest first (up to 10). */
  blockedByTool: { tool: string; count: number }[];
  /** Same, by UTC day, oldest first. */
  blockedByDay: { day: string; count: number }[];
  /**
   * Review submissions created in the period, by status — "opened" means the
   * agent's code was accepted and pushed (the closest there is to an adoption
   * rate for generated code); "denied"/"expired" it was turned away.
   */
  submissions: { status: string; count: number }[];
  /** Approval requests created in the period, by status. */
  approvals: { status: string; count: number }[];
}

/** Where commands run by the agent may connect. */
export interface NetworkPolicy {
  /** "allowlist": only the listed destinations. "open": anywhere. */
  mode: "allowlist" | "open";
  /** Host names; `*.` in front covers subdomains; `:port` at the end names a port other than 80 and 443. */
  allow: string[];
}

/** Whether browser pages face the network rules along one dimension: pinned either way, or left to the person. */
export type BrowserNetworkPin = "enforced" | "open" | "member";

/** The two dimensions browser pages are ruled along: agent-driven use, and the person holding the page. */
export interface BrowserNetworkPolicy {
  agent?: BrowserNetworkPin;
  human?: BrowserNetworkPin;
}

/** Returns the policy if `value` is a well-formed one, or a sentence saying what is wrong. */
export function parseBrowserNetwork(value: unknown): BrowserNetworkPolicy | string {
  if (!isRecord(value)) return "browserNetwork must be an object";
  const pins = ["enforced", "open", "member"];
  const out: BrowserNetworkPolicy = {};
  for (const key of ["agent", "human"] as const) {
    const pin = value[key];
    if (pin === undefined || pin === null) continue;
    if (typeof pin !== "string" || !pins.includes(pin)) {
      return `browserNetwork ${key} must be "enforced", "open" or "member"`;
    }
    out[key] = pin as BrowserNetworkPin;
  }
  for (const key of Object.keys(value)) {
    if (key !== "agent" && key !== "human") return `"${key}" is not a browserNetwork dimension`;
  }
  return out;
}

/** Whether `pattern` is a destination the desktop will accept. */
export function isNetworkPattern(pattern: string): boolean {
  const [, name, port] = /^(.*?)(?::(\d{1,5}))?$/.exec(pattern) ?? [];
  if (name === undefined || (port !== undefined && Number(port) > 65535)) return false;
  const host = name.startsWith("*.") ? name.slice(2) : name;
  return (
    host.length > 0 &&
    host.length <= 253 &&
    host.split(".").every((label) => /^[a-z0-9-]+$/.test(label))
  );
}

/** Returns the policy if `value` is a well-formed one, or a sentence saying what is wrong. */
export function parseNetwork(value: unknown): NetworkPolicy | string {
  if (!isRecord(value) || (value.mode !== "allowlist" && value.mode !== "open")) {
    return 'network mode must be "allowlist" or "open"';
  }
  if (!Array.isArray(value.allow) || value.allow.length > 500) {
    return "network allow must be a list of at most 500 destinations";
  }
  const allow: string[] = [];
  for (const pattern of value.allow) {
    if (typeof pattern !== "string" || !isNetworkPattern(pattern)) {
      return `"${String(pattern)}" is not a valid network destination`;
    }
    if (!allow.includes(pattern)) allow.push(pattern);
  }
  return { mode: value.mode, allow };
}

/** A check that must succeed before work can be submitted for review. */
export interface Gate {
  title: string;
  /** Run in the project's root; succeeds by exiting with zero. */
  command: string;
  /** How long it may run; ten minutes when absent. */
  timeoutSeconds?: number;
}

/** Returns the checks if `value` is a well-formed list of them, or a sentence saying what is wrong. */
export function parseGates(value: unknown): Gate[] | string {
  if (!Array.isArray(value) || value.length > 20) return "gates must be a list of at most 20";
  const gates: Gate[] = [];
  for (const item of value) {
    if (!isRecord(item) || !isText(item.title) || !isText(item.command)) {
      return "every gate needs a title and a command";
    }
    if (item.command.length > 1000) return `the command of "${item.title}" is too long`;
    const seconds = item.timeoutSeconds;
    if (
      seconds !== undefined &&
      !(typeof seconds === "number" && seconds >= 1 && seconds <= 3600)
    ) {
      return `the time limit of "${item.title}" must be between 1 and 3600 seconds`;
    }
    gates.push({
      title: item.title.trim(),
      command: item.command.trim(),
      ...(seconds === undefined ? {} : { timeoutSeconds: Math.floor(seconds as number) }),
    });
  }
  return gates;
}

/**
 * What a person may have the agent do in a project. A maintainer and a
 * developer can change files, run commands and submit work; a reader can
 * only have it read.
 */
export type ProjectRole = "maintainer" | "developer" | "reader";

/** A repository the organization has registered, and who has which role in it. */
export interface Project {
  id: string;
  /** `owner/name`, lowercase. */
  key: string;
  name: string;
  /** Restricted work: the gateway only relays it to models marked as internal. */
  restricted: boolean;
  /** Submitting for review waits for another member's go-ahead. */
  submitApproval: boolean;
  /** The whole project's daily token budget across every member; absent or 0 means uncapped (FR-MG-05). */
  dailyTokens?: number;
  members: { userId: string; login: string; name: string; role: ProjectRole }[];
}

/** An act waiting on, or decided by, another member. */
export interface OrgApproval {
  id: string;
  /** What kind of act; today interactive "submit" and runner "runner-submit" requests. */
  kind: string;
  /** What it concerns, e.g. the project key `owner/name`. */
  target: string;
  summary: string;
  status: "pending" | "approved" | "denied" | "used" | "expired";
  requester: string;
  /** Login of the member asked to shepherd the decision, when one was assigned. */
  assignee?: string;
  /** Login of an assignee who recommended approval without the authority to decide. */
  suggestedBy?: string;
  suggestedAt?: number;
  decidedBy?: string;
  decidedAt?: number;
  createdAt: number;
  expiresAt: number;
}

/** What the git credential endpoint answers: the credential, or the approval it waits on. */
export type GitCredential = { token: string; expiresAt: number } | { approval: OrgApproval };

/**
 * One automatic review of a pull request. The review text itself is never
 * stored on the control plane: it is sent to the code host, while this row
 * keeps only who triggered it, what commit was reviewed and how it ended.
 */
export interface ReviewJob {
  id: string;
  /** `owner/name`, lowercase. */
  repo: string;
  branch: string;
  /** The branch to merge into; empty for the repository's default. */
  base: string;
  title: string;
  url: string;
  /** The commit the submission pinned. Absent for submissions from older desktops. */
  commit?: string;
  /** The commit whose diff the code host returned. */
  reviewedCommit?: string;
  requester: string;
  status: "pending" | "running" | "completed" | "failed";
  /** Why it failed, fit for an administrator to see. Never the diff or the review text. */
  error?: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  attempts: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
}

/**
 * One unattended agent task. The prompt and the answer are files under the
 * control plane's data directory (ADR 0012): this row is lifecycle metadata
 * only — who asked, which repository, how it ended and what it cost.
 */
export interface RunnerTask {
  id: string;
  /** `owner/name`, lowercase. */
  repo: string;
  creatorLogin: string;
  /** Login of the member asked to shepherd the task; absent while unassigned. */
  assignee?: string;
  status: "pending" | "cloning" | "running" | "done" | "failed" | "cancelled";
  /** Why it failed, fit for an administrator to see. Never the prompt or the answer. */
  error: string;
  /** How the run itself ended, as the engine reported it. */
  reason: string;
  /** Automatic verification is independent of execution and the submission checks. */
  verification?: "passed" | "failed" | "blocked" | "not_run" | "unknown";
  /** How many files the run changed. */
  changed: number;
  inputTokens: number;
  outputTokens: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** ADR 0018: present only when the task may submit its work for review after the agent exits. */
  submit?: {
    /** The base branch the creator asked for; empty means the repository default. */
    baseRequested: string;
    /** The creator's own review title; empty means the generic one. */
    title: string;
  };
  /** ADR 0018: the submission's own state once the worker has begun it; absent before that. */
  submission?: {
    status: RunnerSubmissionStatus;
    commit?: string;
    /** The pull request once opened. */
    url: string | null;
    /** Why verification or the push failed, fit for an administrator. */
    error: string;
    /** FR-GIT-05: the continuous-integration verdict on the opened pull request. */
    ciState: RunnerSubmissionCiState;
    /** Failing checks' names, or a sentence about the state. */
    ciDetail: string;
  };
  /** FR-GIT-06: the ticket this task was started from; absent for tasks a person queued. */
  ticketRef?: string;
  /** FR-GIT-05: the submission this task repairs; absent unless the CI watcher spawned it. */
  fixOf?: string;
}

export type RunnerSubmissionStatus =
  | "checking"
  | "awaiting_approval"
  | "approved"
  | "pushing"
  | "opened"
  | "denied"
  | "expired"
  | "failed";

/**
 * FR-GIT-05: how the pull request's continuous integration looks. "" until
 * the first poll; "superseded" on an older row once a fix pushed a newer
 * head to the same branch; "fixing" while the repair task runs.
 */
export type RunnerSubmissionCiState =
  | ""
  | "pending"
  | "passing"
  | "failing"
  | "fixing"
  | "given_up"
  | "unknown"
  | "superseded";

/** ADR 0018: the machine-readable record a runner submission is bound to. Metadata only. */
export interface RunnerSubmission {
  id: string;
  taskId: string;
  repo: string;
  branch: string;
  base: string;
  /** The immutable commit the branch started from, pinned before the agent ran. */
  baseCommit: string;
  commit: string;
  title: string;
  status: RunnerSubmissionStatus;
  approvalId: string | null;
  url: string | null;
  error: string;
  ciState: RunnerSubmissionCiState;
  ciDetail: string;
  ciCheckedAt: number | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

/** What creating a submit-enabled task or schedule accepts. Power comes only from this structured field. */
export interface RunnerSubmitRequest {
  /** The merge target; empty means the repository default branch. */
  base?: string;
  /** The creator's own review title; empty means `Kaelvik runner task <task id>`. */
  title?: string;
}

/** What an extension adds. Only hero cards and themes are active today; the rest are reserved extension points. */
export const EXTENSION_TYPES = ["hero-card", "theme", "skill", "mcp", "sop"] as const;
export type ExtensionType = (typeof EXTENSION_TYPES)[number];

/**
 * Where extensions are listed: the address of a market's `index.json`. `keys`
 * names the Ed25519 public keys (hexadecimal, by key id) whose signatures the
 * desktop accepts for packages from this market, besides the built-in one.
 */
export interface MarketSourceSpec {
  id: string;
  name: string;
  url: string;
  keys?: Record<string, string>;
}

/**
 * The organization's rules for the extension market. `disabled` turns the
 * market off and every installed extension with it; `sources` replaces the
 * person's own list (an intranet mirror, say); `types` lists the kinds that may
 * be installed and used.
 */
export interface ExtensionPolicy {
  disabled?: boolean;
  sources?: MarketSourceSpec[];
  types?: ExtensionType[];
}

const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const PUBLIC_KEY = /^[0-9a-f]{64}$/;

/** A market address the desktop may read: web or local (an intranet share or a checked-out mirror). */
export function marketUrlProblem(url: string): string | undefined {
  const match = /^(https?|file):\/\/([^/?#\s]*)([^\s]*)$/i.exec(url.trim());
  if (match === null || url.length > 300) {
    return `"${url}" must start with https://, http:// or file://`;
  }
  const [, scheme, authority] = match;
  if ((authority ?? "").includes("@")) return `"${url}" must not carry a user name or password`;
  if (scheme?.toLowerCase() !== "file" && authority === "") return `"${url}" names no host`;
  return undefined;
}

/** Returns the source if `value` is a well-formed market source, or a sentence saying what is wrong. */
export function parseMarketSource(value: unknown): MarketSourceSpec | string {
  if (!isRecord(value) || !isText(value.id) || !isText(value.name) || !isText(value.url)) {
    return "every market source needs an id, a name and a url";
  }
  if (!SOURCE_ID.test(value.id)) {
    return `market source id "${value.id}" must be lowercase letters, digits and hyphens`;
  }
  if (value.name.length > 60) return `the name of market source "${value.id}" is too long`;
  const problem = marketUrlProblem(value.url);
  if (problem !== undefined) return problem;
  const source: MarketSourceSpec = { id: value.id, name: value.name.trim(), url: value.url.trim() };
  if (value.keys !== undefined) {
    if (!isRecord(value.keys) || Object.keys(value.keys).length > 10) {
      return `the keys of market source "${value.id}" must be an object of at most 10 key ids`;
    }
    const keys: Record<string, string> = {};
    for (const [id, key] of Object.entries(value.keys)) {
      if (!KEY_ID.test(id) || typeof key !== "string" || !PUBLIC_KEY.test(key.toLowerCase())) {
        return `key "${id}" of market source "${value.id}" must be 64 hexadecimal characters`;
      }
      keys[id] = key.toLowerCase();
    }
    source.keys = keys;
  }
  return source;
}

/** Returns the rules if `value` is a well-formed extension policy, or a sentence saying what is wrong. */
export function parseExtensionPolicy(value: unknown): ExtensionPolicy | string {
  if (!isRecord(value)) return "extensions must be an object";
  for (const field of Object.keys(value)) {
    if (!["disabled", "sources", "types"].includes(field)) {
      return `"${field}" is not an extension policy field`;
    }
  }
  const policy: ExtensionPolicy = {};
  if (value.disabled !== undefined) {
    if (typeof value.disabled !== "boolean") return "extensions.disabled must be true or false";
    if (value.disabled) policy.disabled = true;
  }
  if (value.sources !== undefined) {
    if (!Array.isArray(value.sources) || value.sources.length > 10) {
      return "extensions.sources must be a list of at most 10 market sources";
    }
    const sources: MarketSourceSpec[] = [];
    for (const item of value.sources) {
      const source = parseMarketSource(item);
      if (typeof source === "string") return source;
      if (sources.some((known) => known.id === source.id)) {
        return `market source "${source.id}" appears twice`;
      }
      sources.push(source);
    }
    policy.sources = sources;
  }
  if (value.types !== undefined) {
    if (
      !Array.isArray(value.types) ||
      value.types.some((type) => !(EXTENSION_TYPES as readonly unknown[]).includes(type))
    ) {
      return `extensions.types must list only ${EXTENSION_TYPES.join(", ")}`;
    }
    policy.types = [...new Set(value.types as ExtensionType[])];
  }
  return policy;
}

/** Who set a permission rule: the organization (signed policy), the project, or the person. */
export type PermissionLayer = "org" | "project" | "user";

/**
 * One permission rule. `kind` says what `pattern` is matched against: a tool
 * name (`*` allowed), a command prefix (word by word), a workspace path glob
 * (for changes), or an external tool as `server/tool`. Rules only tighten:
 * deny beats ask beats allow across every layer, and an allow rule only lets
 * the desktop skip asking where it already could.
 */
export interface PermissionRule {
  effect: "allow" | "ask" | "deny";
  kind: "tool" | "command" | "path" | "mcp";
  pattern: string;
  note?: string;
  /** Filled in by the core when it reports the rules in force. */
  layer?: PermissionLayer;
}

/** A path glob that may be read but not changed, or that is not there at all for the agent. */
export interface ProtectedPath {
  pattern: string;
  mode: "readonly" | "hidden";
  note?: string;
  layer?: PermissionLayer;
}

/** What an organization's policy says about permissions. */
export interface PermissionPolicy {
  rules?: PermissionRule[];
  protectedPaths?: ProtectedPath[];
  /** False stops allow rules from the project and the person counting. Default true. */
  localAllow?: boolean;
}

/** Every layer's rules as the core applies them. */
export interface PermissionsInForce {
  rules: (PermissionRule & { layer: PermissionLayer })[];
  protected: (ProtectedPath & { layer: PermissionLayer })[];
  localAllow: boolean;
}

export const MAX_PERMISSION_RULES = 200;
export const MAX_PROTECTED_PATHS = 100;

const RULE_EFFECTS = ["allow", "ask", "deny"];
const RULE_KINDS = ["tool", "command", "path", "mcp"];

function patternProblem(pattern: unknown): string | undefined {
  if (typeof pattern !== "string" || pattern.trim() === "" || pattern.length > 300) {
    return "a pattern must be 1 to 300 characters";
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
  if (/[\u0000-\u001f]/.test(pattern)) return "a pattern may not contain control characters";
  return undefined;
}

/** Returns the rules if `value` is a well-formed list of them, or a sentence saying what is wrong. */
export function parsePermissionRules(value: unknown): PermissionRule[] | string {
  if (!Array.isArray(value) || value.length > MAX_PERMISSION_RULES) {
    return `rules must be a list of at most ${MAX_PERMISSION_RULES}`;
  }
  const rules: PermissionRule[] = [];
  for (const rule of value) {
    if (!isRecord(rule)) return "every rule must be an object";
    if (!RULE_EFFECTS.includes(rule.effect as string))
      return "a rule's effect must be allow, ask or deny";
    if (!RULE_KINDS.includes(rule.kind as string))
      return "a rule's kind must be tool, command, path or mcp";
    const problem = patternProblem(rule.pattern);
    if (problem !== undefined) return problem;
    if (rule.note !== undefined && (typeof rule.note !== "string" || rule.note.length > 200)) {
      return "a rule's note must be text of at most 200 characters";
    }
    rules.push({
      effect: rule.effect as PermissionRule["effect"],
      kind: rule.kind as PermissionRule["kind"],
      pattern: (rule.pattern as string).trim(),
      ...(typeof rule.note === "string" && rule.note !== "" ? { note: rule.note } : {}),
    });
  }
  return rules;
}

/** Returns the protected paths if `value` is a well-formed list of them, or a sentence saying what is wrong. */
export function parseProtectedPaths(value: unknown): ProtectedPath[] | string {
  if (!Array.isArray(value) || value.length > MAX_PROTECTED_PATHS) {
    return `protected paths must be a list of at most ${MAX_PROTECTED_PATHS}`;
  }
  const paths: ProtectedPath[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return "every protected path must be an object";
    if (entry.mode !== "readonly" && entry.mode !== "hidden") {
      return "a protected path's mode must be readonly or hidden";
    }
    const problem = patternProblem(entry.pattern);
    if (problem !== undefined) return problem;
    if ((entry.pattern as string).replace(/[./]/g, "") === "")
      return "a protected path must name a path";
    if (entry.note !== undefined && (typeof entry.note !== "string" || entry.note.length > 200)) {
      return "a protected path's note must be text of at most 200 characters";
    }
    paths.push({
      pattern: (entry.pattern as string).trim(),
      mode: entry.mode,
      ...(typeof entry.note === "string" && entry.note !== "" ? { note: entry.note } : {}),
    });
  }
  return paths;
}

/** Returns the permission policy if `value` is well-formed, or a sentence saying what is wrong. */
export function parsePermissionPolicy(value: unknown): PermissionPolicy | string {
  if (!isRecord(value)) return "permissions must be an object";
  const policy: PermissionPolicy = {};
  if (value.rules !== undefined) {
    const rules = parsePermissionRules(value.rules);
    if (typeof rules === "string") return `permissions.${rules}`;
    if (rules.length > 0) policy.rules = rules;
  }
  if (value.protectedPaths !== undefined) {
    const paths = parseProtectedPaths(value.protectedPaths);
    if (typeof paths === "string") return `permissions.${paths}`;
    if (paths.length > 0) policy.protectedPaths = paths;
  }
  if (value.localAllow !== undefined) {
    if (typeof value.localAllow !== "boolean")
      return "permissions.localAllow must be true or false";
    if (!value.localAllow) policy.localAllow = false;
  }
  return policy;
}
