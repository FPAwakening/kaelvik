import type {
  JsonObject,
  ToolCall,
  ToolDefinition,
  ToolGateway,
  ToolOutcome,
  Verifier,
  VerifyReport,
} from "@kaelvik/engine";
import type { AgentSpec } from "./skills.js";
import { type SubagentOptions, work } from "./subagent.js";
import {
  type MergePlan,
  type SubagentChange,
  type SubagentTree,
  SubagentTrees,
} from "./subagent-trees.js";
import { condense } from "./verify.js";

/** Writable subagents working at once unless the person says otherwise. */
export const SUBAGENT_DEFAULT_MAX = 3;
/** The most the person may allow at once. */
export const SUBAGENT_MAX = 8;

/** A count worth keeping: a whole number from 1 to `SUBAGENT_MAX`, else `fallback`. */
export function subagentLimit(value: unknown, fallback = SUBAGENT_DEFAULT_MAX): number {
  const count = Math.floor(Number(value));
  return Number.isFinite(count) && count >= 1 ? Math.min(count, SUBAGENT_MAX) : fallback;
}

export const DELEGATE_TOOL: ToolDefinition = {
  name: "delegate",
  description:
    "Hand a self-contained change to a separate agent that works in its own git worktree — a full copy of the project including uncommitted changes — and can edit files and run commands there, under the same approvals, rules and sandbox as you. Several delegate calls in one turn run at the same time without disturbing each other, so use it to split independent work (different files or modules). Its changes do NOT reach the workspace by themselves: you get back its report and a summary of the files it changed, then call subagent_merge to bring them in or subagent_discard to throw them away. It knows nothing of this conversation, so the task must say everything: what to change, where, how to verify it, and what to report.",
  parameters: {
    type: "object",
    properties: {
      task: {
        type: "string",
        description: "The whole assignment, self-contained, including how to check the result.",
      },
      title: { type: "string", description: "A few words naming the task, shown to the person." },
    },
    required: ["task"],
  },
};

export const MERGE_TOOL: ToolDefinition = {
  name: "subagent_merge",
  description:
    "Bring a finished delegate's changes into the workspace. The person may be asked to confirm with the full diff. Files changed meanwhile in the workspace are merged three ways; if anything clashes nothing is written and the clashing files are reported, and the delegate's worktree is kept so you can decide what to do.",
  parameters: {
    type: "object",
    properties: { id: { type: "string", description: "The delegate's id, such as sa-1a2b3c4d." } },
    required: ["id"],
  },
};

export const DISCARD_TOOL: ToolDefinition = {
  name: "subagent_discard",
  description:
    "Throw away a delegate's changes and remove its worktree. Use it when its work is not wanted or after taking what you need from a conflict.",
  parameters: {
    type: "object",
    properties: { id: { type: "string", description: "The delegate's id." } },
    required: ["id"],
  },
};

/** Tools a writable subagent never gets, whatever the parent has: no delegating, merging, submitting or project memory. */
const WITHHELD = new Set([
  "explore",
  "subagent",
  DELEGATE_TOOL.name,
  MERGE_TOOL.name,
  DISCARD_TOOL.name,
  "git_submit",
  "remember",
]);

/** How a writable subagent's own checks came out, as the person sees it. */
export interface SubagentVerification {
  status: VerifyReport["status"];
  /** Checks run; the first after its edits is 1. */
  round: number;
  maxRounds: number;
  note?: string;
}

export type SubagentState =
  | "starting"
  | "running"
  | "ready"
  | "empty"
  | "failed"
  | "merged"
  | "conflict"
  | "discarded";

/** A writable subagent as the person sees it. */
export interface SubagentView {
  id: string;
  title: string;
  state: SubagentState;
  branch: string;
  files: SubagentChange[];
  /** What it is doing, or why it stopped, or what clashed. */
  message?: string;
  /** The tool call that started it. */
  callId?: string;
  /** Its automatic verification in its own worktree, when one ran. */
  verification?: SubagentVerification;
}

/** A security core started in a subagent's worktree, configured the way the parent's is. */
export interface WritableFork {
  gateway: ToolGateway;
  close(): Promise<void>;
  /**
   * Checks the subagent's work in its worktree when it says it is done, through
   * its own core (see `createSubagentVerifier`); failures go back to it within
   * the verifier's rounds. Absent leaves its work unchecked.
   */
  verify?: Verifier;
}

/** What the host provides for writable subagents. */
export interface DelegateHost {
  trees: SubagentTrees;
  manualReview?: boolean;
  /** The conversation the subagents belong to. */
  session: string;
  /** The workspace the conversation works in; merges land here. */
  workspace: string;
  /** Most writable subagents working at once. */
  max(): number;
  /**
   * Starts a security core whose workspace is the worktree, with the parent's
   * approval mode, rules, policy, mode or step and actor, recording as `tree.id`.
   */
  fork(tree: SubagentTree): Promise<WritableFork>;
  /** The parent workspace's security core. Merges write through it, under its rules, and it records each write. */
  parent: ToolGateway;
  /** Asks whether to bring a subagent's changes in. Answer in the host's approval mode. */
  approveMerge(
    request: {
      id: string;
      title: string;
      files: string[];
      patch: string;
      added: number;
      removed: number;
    },
    signal: AbortSignal,
  ): Promise<boolean>;
  /**
   * While an approved merge is written: the parent core's confirmations for
   * exactly these paths may be answered yes, unless a rule insists on asking.
   * `undefined` ends it.
   */
  allowMerging(paths: readonly string[] | undefined): void;
  /** Puts a decision about a subagent on the audit record. */
  record(id: string, decision: string, detail: string): void;
  /**
   * Whether the core's mode, step, role and rules allow a host tool now, with
   * refusals audited. A writable specialist arrives as `subagent`, which the
   * core judges as reading, so it is checked again here as `delegate`.
   */
  allows?(tool: string): Promise<boolean>;
  /**
   * The person delegated every confirmation already (the auto approval mode): a
   * finished subagent's changes are merged without waiting for a subagent_merge
   * call — when its own checks passed, or it ran none.
   */
  autoMerge?(): boolean;
  onState?(view: SubagentView): void;
}

const WRITER_ROLE =
  "You are a subagent doing one task for another agent, in a separate git worktree: a full copy of the project as it was when you started, uncommitted changes included. Your edits stay in this copy until the other agent or the person merges them, so change only what the task needs, and do not commit, push, switch branches or touch git's own files. Commands you run and files you change are confirmed and recorded exactly as the main agent's are; a refusal is final. Ignored files such as installed dependencies are not in this copy. When you say you are done, the project's checks may run automatically in this copy; if they fail you get their output back: fix the cause in the code, never delete, skip or weaken tests or checks. When done, reply once: what you changed and why (file paths), what you checked and how, and anything left undone. Your reply is all the other agent will see.";

const LABEL: Record<SubagentChange["status"], string> = {
  added: "added",
  modified: "modified",
  deleted: "deleted",
};

function describeChanges(changes: readonly SubagentChange[]): string {
  return changes
    .map(
      (change) =>
        `- ${LABEL[change.status]} ${change.path}${change.binary ? " (binary)" : ` (+${change.added} -${change.removed})`}`,
    )
    .join("\n");
}

function shortVerification(report: VerifyReport): SubagentVerification {
  return {
    status: report.status,
    round: report.round,
    maxRounds: report.maxRounds,
    ...(report.note === undefined ? {} : { note: report.note }),
  };
}

/** What the conversation's agent is told about a subagent's own checks, so it can decide about merging. */
function describeVerification(report: VerifyReport | undefined): string {
  if (report === undefined) {
    return "\n\nAutomatic verification: none ran in its worktree (switched off, or nothing to check).";
  }
  const list = report.commands.map((item) => `\`${item.command}\` ${item.status}`).join(", ");
  if (report.status === "passed") {
    const fixes = report.round - 1;
    return `\n\nAutomatic verification in its worktree: PASSED on check ${report.round}${fixes > 0 ? ` after ${fixes} fix round${fixes === 1 ? "" : "s"}` : ""} (${list}).`;
  }
  if (report.status === "blocked") {
    return `\n\nAutomatic verification in its worktree: COULD NOT RUN. ${report.note ?? ""} (${list}). Check the result yourself after merging.`;
  }
  const failing = report.commands
    .filter((item) => item.status === "failed" || item.status === "timeout")
    .map(
      (item) =>
        `$ ${item.command}\n${item.status === "timeout" ? "timed out" : `exit code ${item.exitCode ?? "?"}`}\n${condense(item.output, 1200)}`,
    )
    .join("\n\n");
  return `\n\nAutomatic verification in its worktree: FAILED after ${report.round} check(s), up to ${report.maxRounds} fix round(s). ${report.note ?? ""}\n${failing}\n\nDo not merge it as if it were done: discard it, or merge and fix the failure yourself if it is small or unrelated to its change.`;
}

/** Merges run one at a time per workspace: each lets the core's confirmations for its own files through. */
const merging = new Map<string, Promise<unknown>>();

/** What a merge did. */
export interface MergeResult {
  ok: boolean;
  merged: string[];
  /** What the core kept of each file it replaced, so every write can be undone from the change review. */
  reviews: JsonObject[];
  conflicts: MergePlan["conflicts"];
  message: string;
}

/** The tag a `file_read` reply starts with: `[path#TAG]`. */
function tagOf(read: string): string | undefined {
  return /^\[[^\n]*#([0-9a-f]{8})\]/.exec(read)?.[1];
}

/**
 * Brings a subagent's changes into the workspace. Works out the merge first;
 * a conflict writes nothing. Otherwise (after `approveMerge` when `ask`) every
 * file goes through the parent's security core as an ordinary `file_write` or
 * `file_delete`, so its path rules and protected paths apply, each write is on
 * the record and can be undone from the change review.
 */
export function mergeSubagent(
  host: DelegateHost,
  tree: SubagentTree,
  options: { ask: boolean; by?: string },
  signal: AbortSignal,
): Promise<MergeResult> {
  const previous = merging.get(host.workspace) ?? Promise.resolve();
  const run = previous.then(
    () => mergeNow(host, tree, options, signal),
    () => mergeNow(host, tree, options, signal),
  );
  merging.set(
    host.workspace,
    run.catch(() => undefined),
  );
  return run;
}

async function mergeNow(
  host: DelegateHost,
  tree: SubagentTree,
  options: { ask: boolean; by?: string },
  signal: AbortSignal,
): Promise<MergeResult> {
  const changes = await host.trees.changes(tree);
  const view = (state: SubagentState, message?: string, files = changes): SubagentView => ({
    id: tree.id,
    title: tree.title,
    state,
    branch: tree.branch,
    files,
    ...(message === undefined ? {} : { message }),
  });
  const plan = await host.trees.plan(tree);
  if (plan.conflicts.length > 0) {
    const list = plan.conflicts.map((item) => `- ${item.path}: ${item.reason}`).join("\n");
    host.record(tree.id, "conflict", plan.conflicts.map((item) => item.path).join(", "));
    host.onState?.(view("conflict", list));
    return {
      ok: false,
      merged: [],
      reviews: [],
      conflicts: plan.conflicts,
      message: `Nothing was merged: ${plan.conflicts.length} file(s) clash with the workspace.\n${list}\nThe worktree ${tree.branch} is kept at ${tree.root}; discard it with subagent_discard, or redo the clashing part yourself.`,
    };
  }
  const paths = [...plan.writes.map((item) => item.path), ...plan.deletes];
  if (paths.length === 0) {
    await host.trees.remove(tree);
    host.record(tree.id, "merged", "nothing to bring in");
    host.onState?.(view("merged", "工作区里已经是这些改动，无需合并"));
    return {
      ok: true,
      merged: [],
      reviews: [],
      conflicts: [],
      message: "The workspace already has these changes; the worktree was removed.",
    };
  }
  if (options.ask) {
    const patch = await host.trees.patch(tree);
    const approved = await host.approveMerge(
      {
        id: tree.id,
        title: tree.title,
        files: paths,
        patch,
        added: changes.reduce((sum, change) => sum + change.added, 0),
        removed: changes.reduce((sum, change) => sum + change.removed, 0),
      },
      signal,
    );
    if (!approved) {
      host.record(tree.id, "refused", paths.join(", ").slice(0, 400));
      host.onState?.(view("ready", "合并被拒绝，改动仍保留在独立工作区"));
      return {
        ok: false,
        merged: [],
        reviews: [],
        conflicts: [],
        message: "The person declined the merge. The changes stay in the worktree.",
      };
    }
  }
  const done: string[] = [];
  const reviews: JsonObject[] = [];
  const keep = (details: JsonObject | undefined) => {
    const review = details?.review;
    if (
      review !== undefined &&
      review !== null &&
      typeof review === "object" &&
      !Array.isArray(review)
    ) {
      reviews.push(review);
    }
  };
  let failure: string | undefined;
  host.allowMerging(paths);
  try {
    let n = 0;
    const call = (name: string, args: Record<string, string>): ToolCall => {
      n += 1;
      return { id: `${tree.id}-merge-${n}`, name, arguments: args };
    };
    for (const write of plan.writes) {
      if (signal.aborted) {
        failure = "stopped";
        break;
      }
      let tag: string | undefined;
      const read = await host.parent.invoke(call("file_read", { path: write.path }), signal);
      if (!read.isError) tag = tagOf(read.content);
      const outcome = await host.parent.invoke(
        call("file_write", {
          path: write.path,
          content: write.content,
          ...(tag === undefined ? {} : { tag }),
        }),
        signal,
      );
      if (outcome.isError) {
        failure = `${write.path}: ${outcome.content.slice(0, 300)}`;
        break;
      }
      keep(outcome.details);
      done.push(write.path);
    }
    for (const path of failure === undefined ? plan.deletes : []) {
      const outcome = await host.parent.invoke(call("file_delete", { path }), signal);
      if (outcome.isError) {
        failure = `${path}: ${outcome.content.slice(0, 300)}`;
        break;
      }
      keep(outcome.details);
      done.push(path);
    }
  } finally {
    host.allowMerging(undefined);
  }
  const by = options.by === undefined ? "" : ` (by ${options.by})`;
  if (failure !== undefined) {
    host.record(
      tree.id,
      "partial",
      `merged ${done.join(", ")}; stopped at ${failure}${by}`.slice(0, 400),
    );
    host.onState?.(view("conflict", `合并到一半停下：${failure}`));
    return {
      ok: false,
      merged: done,
      reviews,
      conflicts: [],
      message: `The merge stopped at ${failure}. Already written: ${done.join(", ") || "nothing"} (each can be undone from the change review). The worktree is kept.`,
    };
  }
  host.record(tree.id, "merged", `${done.join(", ")}${by}`.slice(0, 400));
  await host.trees.remove(tree);
  host.onState?.(view("merged", `已合并 ${done.length} 个文件`));
  return {
    ok: true,
    merged: done,
    reviews,
    conflicts: [],
    message: `Merged ${done.length} file(s) into the workspace: ${done.join(", ")}. The worktree was removed.${plan.same.length > 0 ? ` Already identical: ${plan.same.join(", ")}.` : ""}`,
  };
}

/** Throws a subagent's work away. */
export async function discardSubagent(
  host: DelegateHost,
  tree: SubagentTree,
  by?: string,
): Promise<void> {
  const changes = await host.trees.changes(tree).catch(() => []);
  await host.trees.remove(tree);
  host.record(
    tree.id,
    "discarded",
    `${changes.length} file(s)${by === undefined ? "" : ` (by ${by})`}`,
  );
  host.onState?.({
    id: tree.id,
    title: tree.title,
    state: "discarded",
    branch: tree.branch,
    files: changes,
  });
}

/**
 * Adds writable subagents to a gateway: `delegate`, `subagent_merge` and
 * `subagent_discard`. Each delegate works in a worktree of its own through a
 * security core the host starts there, configured as the parent's is; its
 * tools are the ones both that core and this gateway offer, minus delegating,
 * merging, submitting and project memory, so it can never do more than the
 * conversation that started it. Wrap it outside `withSubagent`, so named
 * specialists never see these tools, and inside `limited`, so the core's
 * mode, step and role limits apply to them (the core counts them as edits).
 */
export function withDelegate(
  gateway: ToolGateway,
  options: SubagentOptions,
  host: DelegateHost,
  /** Named specialists; the `writable` ones are run here, each in a worktree of its own. */
  agents: readonly AgentSpec[] = [],
): ToolGateway {
  const running = new Set<string>();
  const own = async (id: unknown): Promise<SubagentTree | undefined> => {
    if (typeof id !== "string") return undefined;
    const tree = await host.trees.get(id.trim());
    return tree !== undefined && tree.session === host.session ? tree : undefined;
  };
  const writers = agents.filter((agent) => agent.writable === true);
  const delegate = async (
    call: ToolCall,
    signal: AbortSignal,
    spec?: AgentSpec,
  ): Promise<ToolOutcome> => {
    const task = typeof call.arguments.task === "string" ? call.arguments.task.trim() : "";
    if (task === "")
      return {
        content: `${spec === undefined ? "delegate" : "subagent"} needs a task.`,
        isError: true,
      };
    const named = typeof call.arguments.title === "string" ? call.arguments.title.trim() : "";
    const title = (
      spec === undefined
        ? named || task.replace(/\s+/g, " ")
        : `${spec.name}: ${named || task.replace(/\s+/g, " ")}`
    ).slice(0, 60);
    const max = Math.max(1, host.max());
    if (running.size >= max) {
      return {
        content: `${running.size} delegates are already working, the most allowed at once is ${max}. Wait for one to finish, or do this part yourself.`,
        isError: true,
      };
    }
    const id = SubagentTrees.newId();
    running.add(id);
    const view = (state: SubagentState, extra: Partial<SubagentView> = {}): SubagentView => ({
      id,
      title,
      state,
      branch: `kaelvik/sub-${id}`,
      files: [],
      callId: call.id,
      ...extra,
    });
    host.onState?.(view("starting"));
    let tree: SubagentTree;
    let fork: WritableFork;
    try {
      tree = await host.trees.create(host.workspace, host.session, id, title, host.manualReview);
    } catch (error) {
      running.delete(id);
      const message = error instanceof Error ? error.message : String(error);
      host.onState?.(view("failed", { message }));
      return { content: `The delegate could not start: ${message}`, isError: true };
    }
    try {
      fork = await host.fork(tree);
    } catch (error) {
      running.delete(id);
      await host.trees.remove(tree).catch(() => undefined);
      const message = error instanceof Error ? error.message : String(error);
      host.onState?.(view("failed", { message }));
      return { content: `The delegate could not start: ${message}`, isError: true };
    }
    host.record(id, "started", `${title} @ ${tree.base.slice(0, 12)}`);
    host.onState?.(view("running"));
    let outcome: ToolOutcome;
    try {
      const mine = new Set((await gateway.list()).map((tool) => tool.name));
      // A specialist's own list narrows the set further; "*" or none means every tool a delegate gets.
      const wanted =
        spec?.tools === undefined || spec.tools.includes("*") ? undefined : new Set(spec.tools);
      const names = (await fork.gateway.list())
        .map((tool) => tool.name)
        .filter(
          (name) =>
            mine.has(name) && !WITHHELD.has(name) && (wanted === undefined || wanted.has(name)),
        );
      const role = spec === undefined ? WRITER_ROLE : `${spec.body}\n\n${WRITER_ROLE}`.trim();
      outcome = await work(
        fork.gateway,
        names,
        role,
        task,
        call,
        signal,
        {
          ...options,
          onProgress: (callId, text) => {
            options.onProgress?.(callId, text);
            host.onState?.(view("running", { message: text }));
          },
        },
        fork.verify === undefined ? {} : { verify: fork.verify },
      );
    } catch (error) {
      outcome = { content: error instanceof Error ? error.message : String(error), isError: true };
    } finally {
      await fork.close().catch(() => undefined);
      running.delete(id);
    }
    const changes = await host.trees.changes(tree).catch((error) => {
      // A transient git failure must not masquerade as "no changes": the
      // worktree stays, so the person or the agent can merge or discard it.
      const message = error instanceof Error ? error.message : String(error);
      host.record(id, "failed", `changes unreadable: ${message}`.slice(0, 400));
      host.onState?.(view("failed", { message }));
      return undefined;
    });
    if (changes === undefined) {
      return {
        content: `[delegate ${id} · worktree branch ${tree.branch}] ${outcome.content}\n\n[Its changes could not be listed, so nothing was removed: the worktree is kept. Try subagent_merge with id "${id}", or subagent_discard to throw it away.]`,
        isError: true,
      };
    }
    const base = (outcome.details ?? {}) as { subagent?: Record<string, unknown> };
    const report = base.subagent?.verification as VerifyReport | undefined;
    const details = {
      ...base,
      subagent: {
        ...(base.subagent ?? {}),
        id,
        writable: true,
        branch: tree.branch,
        files: changes.map((change) => ({ ...change })),
        ...(spec === undefined ? {} : { agent: spec.name }),
      },
    } as JsonObject;
    if (changes.length === 0) {
      await host.trees.remove(tree).catch(() => undefined);
      host.record(id, "finished", "no files changed");
      host.onState?.(view(outcome.isError ? "failed" : "empty", { message: "没有改动文件" }));
      return {
        content: `[delegate ${id}] ${outcome.content}\n\n[It changed no files; its worktree was removed.]`,
        isError: outcome.isError,
        details,
      };
    }
    const checked =
      report === undefined
        ? ""
        : `; verification ${report.status} (check ${report.round}/${report.maxRounds + 1})`;
    host.record(
      id,
      "finished",
      `${changes.length} file(s): ${changes.map((change) => change.path).join(", ")}${checked}`.slice(
        0,
        400,
      ),
    );
    await host.trees
      .note(id, {
        report: tree.manualReview ? "" : outcome.content,
        ...(report === undefined ? {} : { verification: shortVerification(report) }),
      })
      .catch(() => undefined);
    if (
      !tree.manualReview &&
      host.autoMerge?.() === true &&
      (report === undefined || report.status === "passed")
    ) {
      // Every write the merge makes would be auto-approved anyway; merge now so
      // the agent does not redo the same work in the main line. Its state is
      // reported from inside the merge.
      const merged = await mergeSubagent(host, tree, { ask: false, by: "auto" }, signal);
      const tail = merged.ok
        ? merged.merged.length > 0
          ? `\n\nMerged into the workspace: ${merged.merged.join(", ")}.`
          : "\n\nThe workspace already had these changes; its worktree was removed."
        : `\n\nAuto-merge did not finish — ${merged.message} Call subagent_merge with id "${id}" to try again, or subagent_discard to throw the changes away.`;
      return {
        content: `[delegate ${id} · worktree branch ${tree.branch}]\n${outcome.content}\n\nChanged files (${changes.length}):\n${describeChanges(changes)}${describeVerification(report)}${tail}`,
        isError: false,
        details,
      };
    }
    host.onState?.(
      view("ready", {
        files: changes,
        message: outcome.content.slice(0, 300),
        ...(report === undefined ? {} : { verification: shortVerification(report) }),
      }),
    );
    if (tree.manualReview) return { ...outcome, details };
    return {
      content: `[delegate ${id} · worktree branch ${tree.branch}]\n${outcome.content}\n\nChanged files (${changes.length}), NOT yet in the workspace:\n${describeChanges(changes)}${describeVerification(report)}\n\nTo bring them in call subagent_merge with id "${id}" (the person may be asked to confirm; clashing files are reported, never overwritten), or subagent_discard to throw them away.`,
      isError: false,
      details,
    };
  };
  return {
    async list(): Promise<readonly ToolDefinition[]> {
      const tools = await gateway.list();
      // Only where the conversation itself can write.
      if (!tools.some((tool) => tool.name === "file_write")) return tools;
      return [...tools, DELEGATE_TOOL, MERGE_TOOL, DISCARD_TOOL];
    },
    async invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
      if (call.name === DELEGATE_TOOL.name) return delegate(call, signal);
      if (call.name === "subagent") {
        const spec = writers.find((agent) => agent.name === call.arguments.agent);
        if (spec !== undefined) {
          // Judged as what it is, an edit: only where the conversation can write and the core allows delegating.
          const writes = (await gateway.list()).some((tool) => tool.name === "file_write");
          if (!writes || (host.allows !== undefined && !(await host.allows(DELEGATE_TOOL.name)))) {
            return {
              content: `Denied by policy: the specialist "${spec.name}" changes files, which is not allowed in the current mode or step, or by your role in this project.`,
              isError: true,
            };
          }
          return delegate(call, signal, spec);
        }
      }
      if (call.name === MERGE_TOOL.name || call.name === DISCARD_TOOL.name) {
        const tree = await own(call.arguments.id);
        if (tree === undefined) {
          return {
            content: `There is no pending delegate "${String(call.arguments.id)}" in this conversation.`,
            isError: true,
          };
        }
        if (running.has(tree.id)) return { content: `${tree.id} is still working.`, isError: true };
        if (tree.manualReview) {
          host.record(tree.id, "refused", call.name);
          return { content: "Only the person can merge or discard this worktree.", isError: true };
        }
        if (call.name === DISCARD_TOOL.name) {
          await discardSubagent(host, tree);
          return { content: `Discarded ${tree.id}; its worktree was removed.`, isError: false };
        }
        const result = await mergeSubagent(host, tree, { ask: true }, signal);
        return {
          content: result.message,
          isError: !result.ok,
          ...(result.reviews.length === 0 ? {} : { details: { reviews: result.reviews } }),
        };
      }
      return gateway.invoke(call, signal);
    },
  };
}

/**
 * Calls that work apart from the conversation's files, so the host may run
 * several in one turn at once: `delegate`, and `subagent` for a writable
 * specialist — each in a worktree of its own.
 */
export function runsApart(call: ToolCall, agents: readonly AgentSpec[] = []): boolean {
  if (call.name === DELEGATE_TOOL.name) return true;
  return (
    call.name === "subagent" &&
    agents.some((agent) => agent.writable === true && agent.name === call.arguments.agent)
  );
}
