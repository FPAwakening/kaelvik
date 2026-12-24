import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type {
  JsonObject,
  ToolCall,
  ToolDefinition,
  ToolGateway,
  ToolOutcome,
} from "@kaelvik/engine";
import type {
  CoreErrorCode,
  CoreMethod,
  CoreRpcErrorData,
  CoreRpcRequest,
  CoreSubmissionPin,
  CoreToolReply,
  PermissionRule,
  PermissionsInForce,
  PolicySummary,
  ProtectedPath,
  SignedBundle,
} from "@kaelvik/protocol";

export type CoreMcpEvent =
  | { type: "output"; id: string; line: string }
  | { type: "exit"; id: string; detail: string };

export interface ApprovalRequest {
  tool: string;
  /** What the call touches: a workspace path or a command line. */
  target: string;
  /** The Windows interpreter a shell command asked for. */
  shell?: "cmd" | "pwsh" | "sh";
  reason: string;
  /** True when an approved command cannot write outside the workspace, which makes a standing approval reasonable. */
  confined: boolean;
  /** How far the organization's list of network destinations holds for this command. */
  network: PolicySummary["network"]["state"];
  /** For a submission: what it passed before the person was asked. */
  checks?: string[];
  submission?: CoreSubmissionPin;
  /**
   * For a file change: the diff it would make, or why it cannot be computed.
   * A change to several files at once (a language-server rename or code
   * action) also lists each file's own diff.
   */
  preview?:
    | {
        diff: string;
        added: number;
        removed: number;
        files?: { path: string; diff: string; added: number; removed: number }[];
      }
    | { error: string };
  /** A configured ask rule wants this asked every time: no standing approval covers it. */
  forced?: boolean;
  /** A configured allow rule covers this, so the host may skip asking where it already could. */
  preapproved?: PermissionRule;
  /** Outside content is fresh in the conversation: this names the source that brought it in (FR-SE-03). The person must answer themselves — remembered approvals never stand in. */
  untrusted?: string;
  /** The narrow rule "always allow" would remember, shown before the person picks it. */
  suggestedRule?: Pick<PermissionRule, "effect" | "kind" | "pattern">;
  /** Set by the host when a writable subagent made the call: its id and task. */
  agent?: { id: string; title: string };
  /** The command is one of the automatic verification's checks, not one the model asked for. */
  verification?: boolean;
  /** Choices an `ask_question` offers; the person may always write their own. */
  options?: string[];
  /** Several questions of one ask_question call; `options` is the first one's. */
  questions?: { question: string; options?: string[]; default?: string }[];
}

/** How the host wants one call treated, beyond what the core decides. */
export interface InvokeOptions {
  /**
   * Allows the call without asking where asking could be skipped anyway: a
   * confined `shell_run` that no ask rule covers. The core still decides
   * allow/deny, sandboxes the command and records it as approved.
   */
  preapproved?: boolean;
  /** Marks the request shown to the person as an automatic verification check. */
  verification?: boolean;
}

/** What the person answered on a confirmation card. */
export type ApprovalAnswer =
  | boolean
  | "session"
  | { approved: false; reason?: string }
  | { approved: true | "session"; command?: string; answer?: string; answers?: string[] };

/** One layer the host keeps for the core: the project's or the person's. */
export interface LocalPermissions {
  project?: { rules?: PermissionRule[]; protected?: ProtectedPath[] };
  user?: { rules?: PermissionRule[]; protected?: ProtectedPath[] };
}

/** One step of a procedure, as the core describes it once entered. */
/** Language-server settings as the core takes them (`lsp.configure`); absent fields keep the defaults. */
export interface LspConfig {
  enabled?: boolean;
  /** After an edit, add the problems it introduced to the tool's result. */
  diagnosticsOnEdit?: boolean;
  diagnosticsWaitMs?: number;
  /** A server unused this long is stopped; it starts again when next needed. */
  idleSeconds?: number;
  /** Per language: another command, switched off, or (with extensions) a language of its own. */
  servers?: { language: string; command?: string; extensions?: string[]; enabled?: boolean }[];
}

/** One language server as a core reports it (`lsp.status`). */
export interface LspServerStatus {
  language: string;
  label: string;
  extensions: string[];
  commands: string[];
  enabled: boolean;
  installed: boolean;
  approved: boolean;
  restarts: number;
  state:
    | "disabled"
    | "running"
    | "indexing"
    | "crashed"
    | "failed"
    | "missing"
    | "idle"
    | "available";
  program?: string;
  command?: string;
  problem?: string;
  lastError?: string;
  uptimeSeconds?: number;
  idleSeconds?: number;
  openFiles?: number;
}

export interface LspStatus {
  enabled: boolean;
  diagnosticsOnEdit: boolean;
  diagnosticsWaitMs: number;
  idleSeconds: number;
  servers: LspServerStatus[];
}

export interface StepInfo {
  /** Zero-based position in the procedure. */
  index: number;
  total: number;
  title: string;
  /** Instruction for the agent while in this step. */
  prompt: string;
  /** The procedure's title. */
  procedure: string;
}

/** A command left running in the background. */
export interface BackgroundJob {
  id: number;
  command: string;
  running: boolean;
  /** How long ago it was started. */
  seconds: number;
}

/** A stored conversation, as listed. */
export interface StoredSummary {
  id: string;
  title: string;
  updatedAt: number;
  /** How many messages it holds. */
  count: number;
  /** The conversation it branched from and how much of the parent it kept, when known. */
  parent?: string;
  fork?: number;
}

/** Part of a stored conversation. */
export interface StoredPage {
  title: string;
  revision: number;
  messages: unknown[];
  /** The position of the first message returned. */
  start: number;
  total: number;
  checkpoint: unknown;
  /** The conversation it branched from and how much of the parent it kept, when known. */
  parent?: string;
  fork?: number;
}

/** One verified record of a conversation's stream, as the replay reader sees it. */
export interface StoredFrame {
  /** Position in the record stream; contiguous from zero, a gap is an alarm. */
  seq: number;
  kind: "meta" | "message" | "truncate" | "checkpoint";
  body: unknown;
}

/** A page of the record stream, forward. */
export interface StoredTail {
  frames: StoredFrame[];
  /** The sequence to ask from on the next pass. */
  next: number;
  more: boolean;
  /** How many complete records the store currently holds; the last complete seq is total - 1. */
  total?: number;
  /** Whether bytes after the last whole record say a write was cut short or the tail was altered. */
  truncated?: boolean;
}

/** A branch submitted for review. */
export interface Submission {
  /** `owner/name`. */
  repo: string;
  branch: string;
  /** The branch to merge into; empty for the repository's default. */
  base: string;
  title: string;
  body: string;
  /** The exact commit that was checked and pushed. Older cores may omit it. */
  commit?: string;
}

/**
 * How the host gets what a submission needs. The core pushes; it has no way
 * to reach the organization itself, so the host fetches a credential for one
 * push and afterwards opens the pull request.
 */
export interface GitHost {
  /** The host repositories live on, e.g. `github.com`. */
  host: string;
  /** What a repository's address starts with; defaults to `https://<host>/`. */
  baseUrl?: string;
  /** A short-lived credential that may push to `repo`. Rejects with the reason when none can be had. */
  credential(repo: string): Promise<string>;
  /** Opens the pull request and returns its address. */
  openPullRequest(submission: Submission): Promise<string>;
}

export interface CoreGatewayOptions {
  /** Path to the kaelvik-core executable. */
  binary: string;
  workspace: string;
  auditLog?: string;
  /** Where the core keeps what each file change replaced, so changes can be undone. Outside the workspace. */
  snapshots?: string;
  /** Where the core keeps conversations, encrypted. Nothing is stored until `unlockSessions`. */
  sessions?: string;
  /** The person's own memory file, the one path outside the workspace file tools accept. */
  userMemory?: string;
  /** Extra directories the file tools may also reach by absolute path (ADR 0091). Fixed for the core's life. */
  extraRoots?: readonly string[];
  /** The only key a policy bundle may be signed with, as 64 hexadecimal characters. Without it the built-in policy applies. */
  policyKey?: string;
  /** Network destinations this machine adds for commands. Ignored once an organization policy is in force. */
  networkAllow?: readonly string[];
  /** Asks the user. Only the host can answer; the engine never sees this channel. */
  /**
   * `"session"` approves this call and later calls of the same tool until `forgetApprovals`.
   * An object answers with more: a refusal with the person's reason, or a command they edited before allowing it.
   */
  approve: (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalAnswer>;
}

type Reply = CoreToolReply;

/** A request the security core refused, keeping its stable machine classification beside the message. */
export class CoreRequestError extends Error {
  readonly coreError?: CoreErrorCode;

  constructor(message: string, coreError?: CoreErrorCode) {
    super(message);
    this.name = "CoreRequestError";
    if (coreError !== undefined) this.coreError = coreError;
  }
}

interface Waiter {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

/** Tool gateway backed by the security core, spoken to over line-delimited JSON-RPC. */
export class CoreGateway implements ToolGateway {
  #child: ChildProcessWithoutNullStreams;
  #git: GitHost | undefined;
  readonly #approve: CoreGatewayOptions["approve"];
  readonly #waiting = new Map<number, Waiter>();
  #nextId = 1;
  /** Tools the user approved for the rest of the conversation. Each call is still approved through the core and audited. */
  readonly #standing = new Set<string>();
  readonly #mcpListeners = new Set<(event: CoreMcpEvent) => void>();
  /** Core-owned MCP servers this host believes are still alive. */
  readonly #mcpOwned = new Set<string>();
  #closed: Error | undefined;
  readonly #binary: string;
  readonly #args: string[];
  /**
   * The posture-setting calls the core took, keyed by method so a later
   * replacing call keeps only its latest parameters, in first-use order.
   * A restarted core is brought back to exactly this posture: same signed
   * policy, same rules, same network pins. What is not here is deliberately
   * not restored: audit records already rest on disk, and the taint of
   * outside content is re-applied once at the restart instead.
   */
  readonly #posture = new Map<string, { method: CoreMethod; params: unknown }>();
  /** Set while the child is dead or dying; the next request re-raises the core. */
  #broken: Error | undefined;
  #restarting: Promise<void> | undefined;
  #restarts = 0;
  /** The host closed the gateway on purpose: no restart after that. */
  #ended = false;
  /** How often a dead core is re-raised before the gateway gives up for good. */
  static #MAX_RESTARTS = 3;

  /** The live core's process id, for correlating a crash with system logs. */
  get pid(): number | undefined {
    return this.#child.pid;
  }

  readonly workspaceRoots: readonly string[];

  constructor(options: CoreGatewayOptions) {
    this.workspaceRoots = [options.workspace, ...(options.extraRoots ?? [])];
    const args = ["--workspace", options.workspace];
    for (const root of options.extraRoots ?? []) {
      args.push("--extra-root", root);
    }
    if (options.auditLog !== undefined) {
      args.push("--audit", options.auditLog);
    }
    if (options.snapshots !== undefined) {
      args.push("--snapshots", options.snapshots);
    }
    if (options.sessions !== undefined) {
      args.push("--sessions", options.sessions);
    }
    if (options.userMemory !== undefined) {
      args.push("--user-memory", options.userMemory);
    }
    if (options.policyKey !== undefined) {
      args.push("--policy-key", options.policyKey);
    }
    if (options.networkAllow !== undefined && options.networkAllow.length > 0) {
      args.push("--network-allow", options.networkAllow.join(","));
    }
    this.#approve = options.approve;
    this.#binary = options.binary;
    this.#args = args;
    this.#child = this.#spawn();
  }

  #spawn(): ChildProcessWithoutNullStreams {
    const child = spawn(this.#binary, this.#args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    createInterface({ input: child.stdout }).on("line", (line) => this.#receive(child, line));
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on("error", (error) => this.#fail(child, error));
    // A write to stdin after the core closed its input is delivered as an "error"
    // event on the stream; without a listener it would crash the whole process.
    child.stdin.on("error", () => {
      this.#fail(child, new Error("Security core stopped accepting input."));
    });
    child.on("exit", (code) => {
      this.#fail(
        child,
        new Error(`Security core exited with code ${code}. ${stderr.trim()}`.trim()),
      );
    });
    return child;
  }

  /**
   * Says where submissions go, or with `undefined` that there is nowhere:
   * the submit tool is then not offered, and pushing by command is again an
   * ordinary command for the person to approve.
   */
  async setGitHost(host: GitHost | undefined): Promise<void> {
    this.#git = host;
    const params =
      host === undefined
        ? { enabled: false }
        : {
            enabled: true,
            host: host.host,
            ...(host.baseUrl === undefined ? {} : { baseUrl: host.baseUrl }),
          };
    await this.#request("git.configure", params);
    this.#keep("git.configure", params);
  }

  /**
   * Marks this core as a runner whose work is submitted only after the agent
   * exits (ADR 0018). One-way and irreversible: the submit tool is never
   * offered, push-shaped commands are denied outright rather than asked
   * about, and no later git host configuration can reopen either route.
   */
  async deferSubmission(): Promise<void> {
    await this.#request("submission.defer", {});
    this.#keep("submission.defer", {});
  }

  /**
   * Tells the core which conversation and model produced the work, so the
   * commit it pushes for review can be stamped with that provenance
   * (FR-CR-05). Empty values clear it.
   */
  async setSubmitContext(context: { session?: string; model?: string }): Promise<void> {
    await this.#request("submit.context", context);
    this.#keep("submit.context", context);
  }

  /**
   * Marks that outside content (a web page, a browser page, an MCP answer)
   * just entered the conversation, so the core drops high-risk calls to asks
   * for the tainted turn and the next two (FR-SE-03).
   */
  async untrusted(source: string): Promise<void> {
    await this.#request("content.untrusted", { source });
  }

  /**
   * Hands the core the project's and the person's own rules and protected paths.
   * `change` describes the edit for the audit record; `quiet` is for loading saved rules at start.
   */
  async setRules(
    layers: LocalPermissions,
    options: { change?: string; quiet?: boolean } = {},
  ): Promise<PermissionsInForce> {
    const applied = (await this.#request("rules.set", {
      ...layers,
      ...options,
    })) as PermissionsInForce;
    // Replayed quiet: the restart itself is already on the record through the
    // taint note, and the original change description belongs to its own edit.
    this.#keep("rules.set", { ...layers, quiet: true });
    return applied;
  }

  /** Every layer's rules in force, the organization's included. */
  async rules(): Promise<PermissionsInForce> {
    return (await this.#request("rules.get", {})) as PermissionsInForce;
  }

  /** What the rules decide about a command, a path, a host tool or an external tool, and which rules say so. */
  async explainRules(kind: "command" | "path" | "tool" | "mcp", value: string): Promise<unknown> {
    return await this.#request("rules.explain", { kind, value });
  }

  /** The workspace files a protected-path pattern would cover. */
  async previewProtected(pattern: string): Promise<{ files: string[]; total: number }> {
    return (await this.#request("protected.preview", { pattern })) as {
      files: string[];
      total: number;
    };
  }

  /** When set, the core asks before a call changes a file; the answer carries the diff it would make. */
  async setAskWrites(ask: boolean): Promise<void> {
    await this.#request("mode.ask_writes", { ask });
    this.#keep("mode.ask_writes", { ask });
  }

  /** Replaces the language-server settings; servers whose command changed or that were switched off stop. */
  async configureLsp(config: LspConfig): Promise<void> {
    await this.#request("lsp.configure", config);
    this.#keep("lsp.configure", config);
  }

  /** Every language server this core knows, and what state it is in. */
  async lspStatus(): Promise<LspStatus> {
    return (await this.#request("lsp.status", {})) as LspStatus;
  }

  async list(): Promise<readonly ToolDefinition[]> {
    const result = (await this.#request("tools.list", {})) as { tools: ToolDefinition[] };
    return result.tools;
  }

  async invoke(
    call: ToolCall,
    signal: AbortSignal,
    options: InvokeOptions = {},
  ): Promise<ToolOutcome> {
    const params = { name: call.name, arguments: call.arguments };
    // Stopping (or steering) while the core runs the call cancels it there
    // too: a running command is ended with everything it started.
    let reply = (await this.#request("tools.invoke", params, signal)) as Reply;
    /** How the person answered, kept with the result so a reopened conversation can show it. */
    let confirmation: JsonObject | undefined;
    // At most two questions for one call: starting a language server, then
    // the multi-file change it worked out (a rename or a code action).
    for (let asked = 0; reply.status === "approval_required" && asked < 2; asked += 1) {
      const { ticket, tool, target, reason } = reply;
      const confined = reply.confined === true;
      // A standing approval for the session never covers what an ask rule wants
      // asked each time, and never an ask raised while outside content is fresh.
      const standing =
        this.#standing.has(tool) && reply.forced !== true && reply.untrusted === undefined;
      // The same bar for a verification check approved in advance: confined, and no ask rule.
      const preapproved =
        options.preapproved === true &&
        (tool === "shell_run" || tool === "shell_exec") &&
        confined &&
        reply.forced !== true &&
        reply.untrusted === undefined;
      const answer =
        standing || preapproved
          ? true
          : await this.#approve(
              {
                tool,
                target,
                ...(reply.shell === undefined ? {} : { shell: reply.shell }),
                reason,
                confined,
                network: reply.network ?? "open",
                ...(reply.checks === undefined ? {} : { checks: reply.checks }),
                ...(reply.submission === undefined ? {} : { submission: reply.submission }),
                ...(reply.preview === undefined ? {} : { preview: reply.preview }),
                ...(reply.forced === true ? { forced: true } : {}),
                ...(reply.untrusted === undefined ? {} : { untrusted: reply.untrusted }),
                ...(reply.preapproved === undefined ? {} : { preapproved: reply.preapproved }),
                ...(reply.suggestedRule === undefined
                  ? {}
                  : { suggestedRule: reply.suggestedRule }),
                ...(options.verification === true ? { verification: true } : {}),
                ...(reply.options === undefined ? {} : { options: reply.options }),
                ...(reply.questions === undefined ? {} : { questions: reply.questions }),
              },
              signal,
            ).catch(() => false);
      // A standing approval is only honoured where commands are confined. Starting a
      // language server is remembered by the core itself; a standing approval for
      // it must not also cover the change a rename or code action then asks about.
      const remember = confined && reply.language === undefined;
      if (answer === "session" && remember) this.#standing.add(tool);
      const verdict = typeof answer === "object" ? answer.approved : answer;
      if (verdict === "session" && remember && typeof answer === "object") this.#standing.add(tool);
      const extra =
        typeof answer !== "object"
          ? {}
          : answer.approved === false
            ? answer.reason === undefined
              ? {}
              : { reason: answer.reason }
            : {
                ...(answer.command === undefined ? {} : { command: answer.command }),
                ...(answer.answer === undefined ? {} : { answer: answer.answer }),
                ...(answer.answers === undefined ? {} : { answers: answer.answers }),
              };
      const method = verdict !== false && !signal.aborted ? "tools.approve" : "tools.reject";
      confirmation = {
        decision:
          method === "tools.reject"
            ? "refused"
            : standing
              ? "standing"
              : preapproved
                ? "preapproved"
                : String(verdict === true ? "approved" : verdict),
        ...extra,
      };
      reply = (await this.#request(method, { ticket, ...extra }, signal)) as Reply;
      if (method === "tools.reject") break;
    }
    if (reply.status === "credential_required") {
      // The credential goes straight from the host to the core. It is never part of what the engine sees.
      const { ticket, repo } = reply;
      const credential = await (this.#git === undefined
        ? Promise.reject(new Error("no organization is signed in"))
        : this.#git.credential(repo)
      ).then(
        (token) => ({ token }),
        (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
      );
      reply = (await this.#request("tools.resume", { ticket, ...credential })) as Reply;
    }
    if (reply.status !== "completed") {
      throw new Error("Security core asked for approval twice for one call.");
    }
    if (reply.submitted !== undefined) {
      const { submitted } = reply;
      // The branch is on the host; a failure from here on leaves it there for the person to open by hand.
      const opened = await (this.#git === undefined
        ? Promise.reject(new Error("no organization is signed in"))
        : this.#git.openPullRequest(submitted)
      ).then(
        (url) => ({ url }),
        (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
      );
      return "url" in opened
        ? {
            content: `${reply.content}\nPull request: ${opened.url}`,
            isError: false,
            details: {
              submitted: { repo: submitted.repo, branch: submitted.branch, url: opened.url },
            },
          }
        : {
            content: `${reply.content}\nThe branch was pushed, but the pull request could not be opened: ${opened.error}. Tell the user; they can open it from the branch.`,
            isError: true,
            details: { submitted: { repo: submitted.repo, branch: submitted.branch } },
          };
    }
    const review = reply.review;
    // A change to several files records one review per file.
    const reviews =
      reply.reviews === undefined || reply.reviews.length === 0 ? undefined : reply.reviews;
    const changed = reply.changed;
    const images = reply.images;
    return {
      content: reply.content,
      isError: reply.isError,
      ...(images === undefined || images.length === 0
        ? {}
        : {
            images: images.map((image) => ({ mediaType: image.mediaType, data: image.data })),
          }),
      ...(review === undefined &&
      reviews === undefined &&
      changed === undefined &&
      confirmation === undefined
        ? {}
        : {
            details: {
              ...(review === undefined ? {} : { review }),
              ...(reviews === undefined ? {} : { reviews }),
              ...(changed === undefined ? {} : { changed }),
              ...(reply.violation === true ? { violation: true } : {}),
              ...(confirmation === undefined ? {} : { confirmation }),
            },
          }),
    };
  }

  /** "plan" allows only reading; "agent" everything the policy allows. */
  async setMode(mode: "agent" | "plan"): Promise<void> {
    await this.#request("mode.set", { mode });
    this.#keep("mode.set", { mode });
  }

  /**
   * Enters one step of a procedure from the policy in force. The core decides
   * which tools the step allows; the caller only names the step.
   */
  async enterStep(procedure: string, step: number): Promise<StepInfo> {
    const result = (await this.#request("mode.set", { mode: "step", procedure, step })) as {
      step: Omit<StepInfo, "procedure">;
      procedure: string;
    };
    return { ...result.step, procedure: result.procedure };
  }

  /** Gives the core the key conversations are encrypted with: 64 hexadecimal characters. */
  async unlockSessions(key: string): Promise<void> {
    await this.#request("sessions.unlock", { key });
    // The key stays in memory for a restart exactly as long as the gateway
    // lives — the same lifetime the unlocked core itself would have had.
    this.#keep("sessions.unlock", { key });
  }

  /** This project's stored conversations, most recently used first. */
  async listSessions(): Promise<StoredSummary[]> {
    return ((await this.#request("sessions.list", {})) as { sessions: StoredSummary[] }).sessions;
  }

  /** Up to `limit` messages ending just before message `before`, or at the end. */
  async readSession(id: string, before: number | undefined, limit: number): Promise<StoredPage> {
    return (await this.#request("sessions.read", {
      id,
      limit,
      ...(before === undefined ? {} : { before }),
    })) as StoredPage;
  }

  /**
   * The verified record stream of a conversation, forward from sequence
   * `from` — the replay reader. Unlike readSession this sees what a later
   * rewind cut off, and a record that does not open fails the call.
   */
  async tailSession(id: string, from: number, limit: number): Promise<StoredTail> {
    return (await this.#request("sessions.tail", { id, from, limit })) as StoredTail;
  }

  /** Append at the confirmed offset, or explicitly withdraw from a known length. */
  async appendSession(
    id: string,
    title: string,
    from: number,
    messages: readonly unknown[],
    checkpoint?: unknown,
    lineage?: { parent: string; fork: number },
    options?: { writeId: string; truncateFrom?: number; expectedRevision?: number },
  ): Promise<{ count: number; revision: number }> {
    const result = (await this.#request("sessions.append", {
      id,
      title,
      from,
      messages,
      ...(checkpoint === undefined ? {} : { checkpoint }),
      ...(lineage === undefined ? {} : lineage),
      ...options,
    })) as { count: number; revision: number };
    if (
      result.count !== from + messages.length ||
      !Number.isSafeInteger(result.revision) ||
      result.revision <= (options?.expectedRevision ?? 0)
    ) {
      throw new Error("The conversation store confirmed an unexpected message count.");
    }
    return result;
  }

  async removeSession(id: string): Promise<void> {
    await this.#request("sessions.remove", { id });
  }

  /** Whether policy lets `host` be reached; a refusal is recorded against `url`. */
  async networkAllows(host: string, url: string): Promise<boolean> {
    return ((await this.#request("network.check", { host, url })) as { allowed: boolean }).allowed;
  }

  /**
   * Whether policy lets a browser page reach `host`. The class is whose hands
   * are on the page: the organization's bundle may pin either class confined
   * or open, or leave it to the person's own setting.
   */
  async browserNetworkAllows(host: string, url: string, human: boolean): Promise<boolean> {
    return (
      (await this.#request("network.check", { host, url, browser: human ? "human" : "agent" })) as {
        allowed: boolean;
      }
    ).allowed;
  }

  /**
   * Pushes the person's own browser-network choice into the core: whether pages
   * face the network rules along each dimension. Where a signed bundle pins a
   * dimension either way the choice is stored but never consulted.
   */
  async setBrowserNetworkOpen(open: { agent: boolean; human: boolean }): Promise<void> {
    const params = { agentOpen: open.agent, humanOpen: open.human };
    await this.#request("network.browser", params);
    this.#keep("network.browser", params);
  }

  /**
   * Replaces the core's personal network allowlist (the runtime layer beside
   * the launch-time entries): lines the person edits in the settings page.
   * Under a signed policy the core stores them but they match nothing.
   */
  async setNetworkAllowance(hosts: string[]): Promise<void> {
    await this.#request("network.allow", { hosts });
    this.#keep("network.allow", { hosts });
  }

  async recordMemoryVeto(rule: string | undefined): Promise<void> {
    await this.#request("memory.veto", rule === undefined ? {} : { rule });
  }

  /** Records a request the host made on the agent's behalf. */
  async recordFetch(url: string, detail: string): Promise<void> {
    await this.#request("network.record", { url, detail });
  }

  /**
   * The allowlist proxy a browser is pointed at, so a page's subresources face
   * the same rules as commands; `undefined` when destinations are open. Loopback
   * bypasses the proxy in the browser itself, so local development servers stay
   * direct. Asking also drains the browser traffic the proxy saw into the audit.
   */
  async networkProxy(browser?: "agent"): Promise<string | undefined> {
    const result = (await this.#request(
      "network.proxy",
      browser === undefined ? {} : { browser },
    )) as { proxy?: string | null };
    return typeof result.proxy === "string" && result.proxy !== "" ? result.proxy : undefined;
  }

  /**
   * The workspace files the reading tools could reach — ignore files honoured,
   * protected and hidden paths left out — for the host's code index.
   */
  /** Whether `file_read` would allow each workspace path, for host tools that hand bytes outward. */
  async pathsMayRead(paths: readonly string[]): Promise<Readonly<Record<string, string | true>>> {
    const reply = (await this.#request("paths.reads", { paths: [...paths] })) as {
      paths?: Record<string, { ok?: boolean; reason?: string }>;
    };
    const out: Record<string, string | true> = {};
    for (const [path, verdict] of Object.entries(reply.paths ?? {})) {
      out[path] = verdict.ok === true ? true : (verdict.reason ?? "refused");
    }
    return out;
  }

  async indexFiles(limit = 50_000): Promise<{ files: string[]; truncated: boolean }> {
    return (await this.#request("index.files", { limit })) as {
      files: string[];
      truncated: boolean;
    };
  }

  /**
   * One indexable file's text and version, read inside the core. `known` is
   * the version already indexed; when it still matches, the answer is only
   * `unchanged` and the text does not cross the process boundary again. A
   * file the core will not index (missing, hidden, not text, too large) is
   * `undefined`; a transport or process failure still throws.
   */
  async readIndexFile(
    path: string,
    known?: { size: number; mtimeMs: number },
    maxBytes = 1024 * 1024,
  ): Promise<
    | { size: number; mtimeMs: number; text: string; unchanged?: false }
    | { size: number; mtimeMs: number; unchanged: true; text?: undefined }
    | undefined
  > {
    try {
      return (await this.#request("index.read", {
        path,
        maxBytes,
        ...(known === undefined ? {} : { size: known.size, mtimeMs: known.mtimeMs }),
      })) as
        | { size: number; mtimeMs: number; text: string; unchanged?: false }
        | { size: number; mtimeMs: number; unchanged: true; text?: undefined };
    } catch (error) {
      if (error instanceof CoreRequestError) return undefined;
      throw error;
    }
  }

  /**
   * Which of the host's own tools the core lets it offer right now. With
   * `record`, the ones refused are written to the audit log.
   */
  async hostTools(names: readonly string[], record = false): Promise<string[]> {
    if (names.length === 0) return [];
    return ((await this.#request("tools.host", { names, record })) as { allowed: string[] })
      .allowed;
  }

  /** The commands this core has left running. */
  async listJobs(): Promise<BackgroundJob[]> {
    return ((await this.#request("jobs.list", {})) as { jobs: BackgroundJob[] }).jobs;
  }

  /**
   * The newest output of a command left running, for the person to watch. It
   * is not marked read: the agent still gets all of it from shell_output.
   */
  async jobOutput(
    id: number,
  ): Promise<{ command: string; running: boolean; output: string; exit?: string } | undefined> {
    const shown = (await this.#request("jobs.output", { id })) as {
      missing?: boolean;
      command?: string;
      running?: boolean;
      output?: string;
      exit?: string;
    };
    if (shown.missing === true) return undefined;
    return {
      command: shown.command ?? "",
      running: shown.running === true,
      output: shown.output ?? "",
      ...(shown.exit === undefined ? {} : { exit: shown.exit }),
    };
  }

  /** Stops a command that was left running, at the person's request. */
  async stopJob(id: number): Promise<void> {
    await this.#request("jobs.stop", { id });
  }

  /** Puts something the host did with an extension (installed, enabled, removed…) on the audit record. */
  async recordExtension(target: string, decision: string, detail: string): Promise<void> {
    await this.#request("extension.record", { target, decision, detail });
  }

  /** Puts one automatic verification check on the audit record: the command, how it ended, which round. */
  async recordVerification(command: string, decision: string, detail: string): Promise<void> {
    await this.#request("verify.record", { target: command, decision, detail });
  }

  /** Starts one MCP stdio server inside this core's command confinement. */
  async startMcp(
    id: string,
    command: string,
    env: Readonly<Record<string, string>>,
    scope?: { dir?: string; network?: string[] },
  ): Promise<void> {
    // Added before the answer is awaited: a process that exits at once may
    // report that exit in the same chunk as the start answer, before a promise
    // continuation would run.
    this.#mcpOwned.add(id);
    try {
      await this.#request("mcp.start", {
        id,
        command,
        env,
        ...(scope === undefined ? {} : { scope }),
      });
    } catch (error) {
      this.#mcpOwned.delete(id);
      throw error;
    }
  }

  /** Writes one newline-delimited JSON-RPC message to a core-owned MCP server. */
  async writeMcp(id: string, line: string): Promise<void> {
    await this.#request("mcp.write", { id, line });
  }

  /** Stops one core-owned MCP server and its process tree. */
  async stopMcp(id: string): Promise<void> {
    try {
      await this.#request("mcp.stop", { id });
    } finally {
      this.#mcpOwned.delete(id);
    }
  }

  /** Listens for stdout lines and exits of this core's MCP servers. Returns the unsubscribe. */
  onMcpEvent(listener: (event: CoreMcpEvent) => void): () => void {
    this.#mcpListeners.add(listener);
    return () => this.#mcpListeners.delete(listener);
  }

  /** Puts a call to an external (MCP) tool on the audit record. */
  async recordExternal(
    tool: string,
    target: string,
    decision: string,
    detail: string,
  ): Promise<void> {
    await this.#request("mcp.record", { tool, target, decision, detail });
  }

  /** Names the subagent this core works for; every later audit record carries it. */
  async setAgent(agent: string): Promise<void> {
    await this.#request("agent.set", { agent });
    this.#keep("agent.set", { agent });
  }

  /** Puts the host's own decision about a writable subagent (started, merged, discarded…) on the audit record. */
  async recordSubagent(target: string, decision: string, detail: string): Promise<void> {
    await this.#request("subagent.record", { target, decision, detail });
  }

  /** Puts a conversation export on the audit record: the session and where it was written. */
  async recordSessionExport(target: string, detail: string): Promise<void> {
    await this.#request("session.record", { target, decision: "exported", detail });
  }

  /** Tells the core who is signed in, so its audit records can name them. Empty when nobody is. */
  async setActor(actor: string): Promise<void> {
    await this.#request("actor.set", { actor });
    this.#keep("actor.set", { actor });
  }

  /** Hands the core a signed bundle. Resolves with the policy now in force, or rejects with why it was refused. */
  async loadPolicy(signed: SignedBundle): Promise<PolicySummary> {
    const summary = (await this.#request("policy.load", signed)) as PolicySummary;
    this.#keep("policy.load", signed);
    return summary;
  }

  /** The policy in force. */
  async policy(): Promise<PolicySummary> {
    return (await this.#request("policy.get", {})) as PolicySummary;
  }

  /** Who can approve a policy refusal, as the signed bundle names them (FR-AC-11). */
  async approvers(): Promise<string[]> {
    return (await this.policy()).approvers;
  }

  /** Keeps what the user approved, word for word, outside the workspace and in the audit log. */
  async recordApproval(title: string, text: string, by?: string): Promise<void> {
    await this.#request("approval.record", { title, text, ...(by === undefined ? {} : { by }) });
  }

  /** Drops standing approvals, for example when a new conversation starts. */
  forgetApprovals(): void {
    this.#standing.clear();
  }

  /** Undoes one recorded file change. Refused with "conflict" if the file has changed since. */
  async rollback(snapshot: string): Promise<string> {
    const result = (await this.#request("review.rollback", { snapshot })) as { status: string };
    return result.status;
  }

  /** Closes the core's input, which makes it exit; one that does not go is killed. */
  async close(): Promise<void> {
    this.#ended = true;
    this.#closed ??= new Error("Security core closed.");
    this.#mcpEnded(this.#closed.message);
    if (this.#child.exitCode !== null) {
      return;
    }
    const exited = new Promise<void>((resolve) => this.#child.once("exit", () => resolve()));
    this.#child.stdin.end();
    // A core still working through queued requests only sees the end of its input
    // afterwards; if that wait does not end, the process has to go by force.
    const done = await Promise.race([
      exited.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 8_000)),
    ]);
    if (!done) {
      this.#child.kill("SIGKILL");
      await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3_000))]);
    }
  }

  /**
   * Sends one request. The core answers while earlier requests are still
   * running, so answers are matched by id. With `signal`, aborting asks the
   * core to cancel this request (`tools.cancel`); the request still gets its
   * answer, which then says it was cancelled.
   */
  #request(method: CoreMethod, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.#closed !== undefined) {
      return Promise.reject(this.#closed);
    }
    // The child is dead or dying: re-raise it before sending anything. The
    // restart itself calls back in here with `#broken` already cleared.
    if (this.#broken !== undefined && this.#restarting === undefined) {
      if (this.#ended) {
        return Promise.reject(this.#broken);
      }
      return this.#restart().then(() => this.#request(method, params, signal));
    }
    if (this.#restarting !== undefined) {
      // Requests arriving while the posture is being restored queue behind it
      // rather than racing ahead of the policy that is supposed to rule them.
      return this.#restarting.then(() => this.#request(method, params, signal));
    }
    if (this.#broken !== undefined) {
      return Promise.reject(this.#broken);
    }
    return this.#send(method, params, signal);
  }

  /** Writes one request to the live child and matches its answer by id. */
  #send(method: CoreMethod, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.#child.stdin.destroyed || !this.#child.stdin.writable) {
      return Promise.reject(new Error("Security core stopped accepting input."));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const child = this.#child;
      const cancel = (): void => {
        // A core that predates cancelling answers with an error; the call then simply runs to its end.
        this.#send("tools.cancel", { id }).catch(() => undefined);
      };
      const done = (): void => signal?.removeEventListener("abort", cancel);
      this.#waiting.set(id, {
        resolve: (result) => {
          done();
          resolve(result);
        },
        reject: (error) => {
          done();
          reject(error);
        },
      });
      const request: CoreRpcRequest = { jsonrpc: "2.0", id, method, params };
      child.stdin.write(`${JSON.stringify(request)}\n`);
      if (signal?.aborted === true) {
        cancel();
      } else {
        signal?.addEventListener("abort", cancel, { once: true });
      }
    });
  }

  #receive(child: ChildProcessWithoutNullStreams, line: string): void {
    // Lines arriving from a since-replaced child are stale: the posture it
    // had died with it, and its events must not reach listeners or waiters.
    if (child !== this.#child) {
      return;
    }
    let message: {
      id?: number;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { message: string; data?: CoreRpcErrorData };
    };
    try {
      message = JSON.parse(line);
    } catch {
      this.#fail(child, new Error("Security core sent a line that is not JSON."));
      return;
    }
    if (message.id === undefined) {
      const params = (message.params ?? {}) as { id?: unknown; line?: unknown; detail?: unknown };
      const event: CoreMcpEvent | undefined =
        message.method === "mcp.output" &&
        typeof params.id === "string" &&
        typeof params.line === "string"
          ? { type: "output", id: params.id, line: params.line }
          : message.method === "mcp.exit" && typeof params.id === "string"
            ? {
                type: "exit",
                id: params.id,
                detail: typeof params.detail === "string" ? params.detail : "",
              }
            : undefined;
      if (event !== undefined) {
        if (event.type === "exit") this.#mcpOwned.delete(event.id);
        for (const listener of [...this.#mcpListeners]) listener(event);
      }
      return;
    }
    const waiter = this.#waiting.get(message.id);
    if (waiter === undefined) {
      return;
    }
    this.#waiting.delete(message.id);
    if (message.error !== undefined) {
      waiter.reject(new CoreRequestError(message.error.message, message.error.data?.coreError));
    } else {
      waiter.resolve(message.result);
    }
  }

  #mcpEnded(detail: string): void {
    for (const id of [...this.#mcpOwned]) {
      for (const listener of [...this.#mcpListeners]) listener({ type: "exit", id, detail });
    }
    this.#mcpOwned.clear();
  }

  #fail(child: ChildProcessWithoutNullStreams, error: Error): void {
    // An old child's death rattle arriving after its replacement is already
    // up must not drag the new core down with it.
    if (child !== this.#child) {
      return;
    }
    this.#broken ??= error;
    this.#mcpEnded(error.message);
    for (const waiter of this.#waiting.values()) {
      waiter.reject(error);
    }
    this.#waiting.clear();
    // A core that died before ever answering usefully is not worth
    // re-raising forever; permanent closure is decided by the restart cap.
    if (this.#restarts >= CoreGateway.#MAX_RESTARTS) {
      this.#closed ??= error;
    }
  }

  /**
   * Re-raises the core after a crash and brings it back to the posture the
   * dead one had, replaying every posture-setting call in order. Anything
   * the replay cannot restore closes the gateway for good: a core missing
   * its signed policy or its network pins is worse than no core. The taint
   * of outside content is re-applied once, conservatively — what the crash
   * dropped of it cannot be known. In-flight shell sessions, background
   * jobs and core-owned MCP servers do not come back; their answers were
   * already refused when the core died.
   */
  async #restart(): Promise<void> {
    this.#restarting ??= (async () => {
      try {
        if (this.#restarts >= CoreGateway.#MAX_RESTARTS) {
          this.#closed ??= this.#broken ?? new Error("Security core exited.");
          throw this.#closed;
        }
        this.#restarts += 1;
        let child: ChildProcessWithoutNullStreams;
        try {
          child = this.#spawn();
        } catch (error) {
          // Never launched: the old death stands, and the next request tries
          // again until the cap — a missing binary is permanent, a resource
          // squeeze is not.
          throw error instanceof Error ? error : new Error(String(error));
        }
        this.#child = child;
        this.#broken = undefined;
        try {
          for (const { method, params } of this.#posture.values()) {
            await this.#send(method, params);
          }
          await this.#send("content.untrusted", {
            source:
              "the security core restarted; what the interrupted turn carried cannot be known",
          });
        } catch (error) {
          // Half-restored is not a posture at all: this core never answers.
          // The next request may try again, until the cap says the crash is
          // who the core is — deterministic posture failures reach it fast.
          child.kill("SIGKILL");
          const failure = error instanceof Error ? error : new Error(String(error));
          this.#broken = failure;
          throw failure;
        }
      } finally {
        this.#restarting = undefined;
      }
    })();
    return this.#restarting;
  }

  /** Remembers a posture-setting call so a restarted core can be brought back to it. */
  #keep(method: CoreMethod, params: unknown): void {
    this.#posture.set(method, { method, params });
  }
}
