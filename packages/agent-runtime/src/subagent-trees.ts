import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";

/** A writable subagent's own checkout: a git worktree outside the project, on a branch of its own. */
export interface SubagentTree {
  id: string;
  manualReview?: true;
  /** The conversation that started it. */
  session: string;
  title: string;
  /** The workspace of the conversation that started it, where its changes may be merged. */
  workspace: string;
  /** The worktree's top directory. */
  path: string;
  /** Where the subagent works: the worktree directory matching `workspace`. */
  root: string;
  branch: string;
  /** The commit it started from: the workspace as it was then, uncommitted changes included. */
  base: string;
  createdAt: number;
  /** Its own closing report, kept so a reopened conversation's card can show what it did. */
  report?: string;
  /** How its own checks ended in the worktree, when they ran. */
  verification?: {
    status: "passed" | "failed" | "blocked";
    round: number;
    maxRounds: number;
    note?: string;
  };
}

/** One file a subagent changed, relative to the workspace. */
export interface SubagentChange {
  path: string;
  status: "added" | "modified" | "deleted";
  added: number;
  removed: number;
  binary: boolean;
}

/** What merging would do, worked out before anything is written. */
export interface MergePlan {
  writes: { path: string; content: string }[];
  deletes: string[];
  /** Files the subagent changed that are already as it left them in the workspace. */
  same: string[];
  conflicts: { path: string; reason: string }[];
}

export class SubagentGitError extends Error {}

/**
 * Settings that outrank the repository's own configuration, which the agent
 * can write: no hooks, no fsmonitor, no credential helpers or prompts. The
 * same set the core gives its own git commands (`submit.rs`).
 */
export const HARDENING: [string, string][] = [
  ["core.hooksPath", process.platform === "win32" ? "NUL" : "/dev/null"],
  ["core.fsmonitor", "false"],
  ["credential.helper", ""],
  ["core.sshCommand", "false"],
  ["protocol.allow", "never"],
];

export type Runner = (
  cwd: string,
  args: string[],
  options?: { env?: Record<string, string>; input?: string },
) => Promise<Buffer>;

/** Runs git without a shell, with `settings` given through the environment, and resolves to its raw output. */
export function runGit(settings: [string, string][]): Runner {
  return (cwd, args, options = {}) =>
    new Promise((resolve, reject) => {
      const env: Record<string, string> = {
        ...(process.env as Record<string, string>),
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
        GIT_CONFIG_COUNT: String(settings.length),
        ...options.env,
      };
      settings.forEach(([key, value], index) => {
        env[`GIT_CONFIG_KEY_${index}`] = key;
        env[`GIT_CONFIG_VALUE_${index}`] = value;
      });
      const child = spawn("git", args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const out: Buffer[] = [];
      let err = "";
      let received = 0;
      let overflow = false;
      // Handoff diffs and bundles are capped at tens of MB; stdout beyond that
      // is not a usable answer, only a way to exhaust the host's memory.
      const OUTPUT_CAP = 64 * 1024 * 1024;
      child.stdout.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received > OUTPUT_CAP) {
          overflow = true;
          child.kill();
          return;
        }
        out.push(chunk);
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        err = `${err}${chunk}`.slice(-64 * 1024);
      });
      child.on("error", (error) => reject(new SubagentGitError(`git 无法运行：${error.message}`)));
      child.on("close", (code) => {
        if (overflow) {
          reject(new SubagentGitError("git 输出太大，已停止。"));
          return;
        }
        if (code === 0) resolve(Buffer.concat(out));
        else {
          const failure = new SubagentGitError(
            err.trim() || `git ${args[0] ?? ""} 失败（${code}）`,
          );
          (failure as SubagentGitError & { code?: number; output?: Buffer }).code = code ?? -1;
          (failure as SubagentGitError & { output?: Buffer }).output = Buffer.concat(out);
          reject(failure);
        }
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.input ?? "");
    });
}

/** Git for `cwd`'s repository, with its filter drivers neutralised as well as the usual hardening. */
export async function hardenedGit(cwd: string): Promise<Runner> {
  const plain = runGit(HARDENING);
  let names: string[] = [];
  try {
    const listed = (await plain(cwd, ["config", "--name-only", "--get-regexp", "^filter\\."]))
      .toString("utf8")
      .split("\n");
    names = [
      ...new Set(
        listed.flatMap((key) => {
          const match = /^filter\.(.+)\.(clean|smudge|process)$/.exec(key.trim());
          return match === null ? [] : [match[1] as string];
        }),
      ),
    ];
  } catch {
    // No filters configured: `git config --get-regexp` exits 1.
  }
  const off = names.flatMap((name): [string, string][] => [
    [`filter.${name}.clean`, ""],
    [`filter.${name}.smudge`, ""],
    [`filter.${name}.process`, ""],
    [`filter.${name}.required`, "false"],
  ]);
  return runGit([...HARDENING, ...off]);
}

const IDENTITY = {
  GIT_AUTHOR_NAME: "kaelvik",
  GIT_AUTHOR_EMAIL: "kaelvik@localhost",
  GIT_COMMITTER_NAME: "kaelvik",
  GIT_COMMITTER_EMAIL: "kaelvik@localhost",
};

/** Text git can merge and the core can write: valid UTF-8 without NUL bytes. */
function asText(data: Buffer): string | undefined {
  if (data.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return undefined;
  }
}

const toPosix = (path: string) => path.split(sep).join("/");

/**
 * Keeps the worktrees writable subagents work in. Each lives under the app's
 * data folder, outside the project, on a branch `kaelvik/sub-<id>`, and starts
 * from a snapshot of the workspace — its uncommitted changes included — so the
 * subagent sees what the main agent sees. Merging back works file by file
 * against that snapshot: a file changed on both sides is merged three ways,
 * and anything that cannot be merged cleanly is reported, never overwritten.
 *
 * Git runs here with the core's hardening and with every filter driver the
 * repository configures switched off, since that configuration is agent-writable.
 */
export class SubagentTrees {
  // The promise, not just its result: two concurrent first loads must share
  // one array, or a push to the loser's array is forgotten.
  #entries: Promise<SubagentTree[]> | undefined;
  readonly #root: string;
  constructor(root: string) {
    this.#root = root;
  }

  get #file(): string {
    return join(this.#root, "subagents.json");
  }

  #load(): Promise<SubagentTree[]> {
    this.#entries ??= readFile(this.#file, "utf8")
      .then((raw): SubagentTree[] => {
        const parsed = JSON.parse(raw) as unknown;
        return Array.isArray(parsed)
          ? (parsed as SubagentTree[]).filter(
              (entry) => typeof entry?.id === "string" && typeof entry.root === "string",
            )
          : [];
      })
      .catch(() => []);
    return this.#entries;
  }

  async #save(): Promise<void> {
    await mkdir(this.#root, { recursive: true });
    await writeFile(this.#file, JSON.stringify((await this.#load()) ?? [], null, 2));
  }

  /** Git for `cwd`'s repository, with its filter drivers neutralised as well as the usual hardening. */
  #git(cwd: string): Promise<Runner> {
    return hardenedGit(cwd);
  }

  /** A new id, unlikely to repeat. */
  static newId(): string {
    return `sa-${randomBytes(4).toString("hex")}`;
  }

  async get(id: string): Promise<SubagentTree | undefined> {
    return (await this.#load()).find((entry) => entry.id === id);
  }

  /** The subagents a conversation started that still have a worktree. */
  async list(session: string): Promise<SubagentTree[]> {
    return (await this.#load()).filter(
      (entry) => entry.session === session && existsSync(entry.root),
    );
  }

  /** Snapshots `workspace` and checks the snapshot out in a new worktree. */
  async create(
    workspace: string,
    session: string,
    id: string,
    title: string,
    manualReview = false,
  ): Promise<SubagentTree> {
    const git = await this.#git(workspace);
    let top: string;
    try {
      top = (await git(workspace, ["rev-parse", "--show-toplevel"])).toString("utf8").trim();
    } catch {
      throw new SubagentGitError(
        "这个项目不是 git 仓库，可写子 agent 需要 git 才能在独立工作区里改动。",
      );
    }
    let head: string;
    try {
      head = (await git(top, ["rev-parse", "HEAD"])).toString("utf8").trim();
    } catch {
      throw new SubagentGitError("仓库还没有任何提交，先提交一次才能使用可写子 agent。");
    }
    // The workspace as it is now, through an index of its own: the person's index is untouched.
    const scratch = await mkdtemp(join(tmpdir(), "kaelvik-sa-"));
    let base = head;
    try {
      const env = { GIT_INDEX_FILE: join(scratch, "index"), ...IDENTITY };
      await git(top, ["read-tree", "HEAD"], { env });
      await git(top, ["add", "-A", "--", "."], { env });
      const tree = (await git(top, ["write-tree"], { env })).toString("utf8").trim();
      const current = (await git(top, ["rev-parse", "HEAD^{tree}"])).toString("utf8").trim();
      if (tree !== current) {
        base = (
          await git(
            top,
            ["commit-tree", tree, "-p", head, "-m", `kaelvik subagent ${id} snapshot`],
            {
              env,
            },
          )
        )
          .toString("utf8")
          .trim();
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    const project = createHash("sha256").update(top).digest("hex").slice(0, 12);
    // Named like the project, so the core's audit records name the project, not the id.
    const path = join(this.#root, project, id, basename(top));
    const branch = `kaelvik/sub-${id}`;
    await mkdir(join(this.#root, project, id), { recursive: true });
    await git(top, ["worktree", "add", "-b", branch, path, base]);
    const inside = relative(top, workspace);
    const entry: SubagentTree = {
      id,
      ...(manualReview ? { manualReview: true } : {}),
      session,
      title,
      workspace,
      path,
      root: inside === "" ? path : join(path, inside),
      branch,
      base,
      createdAt: Date.now(),
    };
    (await this.#load()).push(entry);
    await this.#save();
    return entry;
  }

  /** Marks new files in the worktree's own index so they show in a diff without staging content. */
  async #mark(entry: SubagentTree, git: Runner): Promise<void> {
    await git(entry.path, ["add", "--intent-to-add", "--all"]);
  }

  /** Every file the subagent changed, relative to the workspace. */
  async changes(entry: SubagentTree): Promise<SubagentChange[]> {
    const git = await this.#git(entry.path);
    await this.#mark(entry, git);
    const common = ["diff", "--no-renames", "--no-textconv", "--no-ext-diff", "--relative", "-z"];
    const status = (await git(entry.root, [...common, "--name-status", entry.base]))
      .toString("utf8")
      .split("\0");
    const kinds = new Map<string, SubagentChange["status"]>();
    for (let index = 0; index + 1 < status.length; index += 2) {
      const code = status[index] ?? "";
      const path = status[index + 1] ?? "";
      if (path === "") continue;
      kinds.set(
        path,
        code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified",
      );
    }
    const counts = (await git(entry.root, [...common, "--numstat", entry.base]))
      .toString("utf8")
      .split("\0");
    const changes: SubagentChange[] = [];
    for (const record of counts) {
      const match = /^(-|\d+)\t(-|\d+)\t(.+)$/s.exec(record.replace(/^\n/, ""));
      if (match === null) continue;
      const path = match[3] as string;
      changes.push({
        path,
        status: kinds.get(path) ?? "modified",
        added: match[1] === "-" ? 0 : Number(match[1]),
        removed: match[2] === "-" ? 0 : Number(match[2]),
        binary: match[1] === "-",
      });
    }
    return changes.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** The subagent's changes as one patch, for showing. */
  async patch(entry: SubagentTree): Promise<string> {
    const git = await this.#git(entry.path);
    await this.#mark(entry, git);
    return (
      await git(entry.root, [
        "diff",
        "--binary",
        "--no-renames",
        "--no-textconv",
        "--no-ext-diff",
        "--relative",
        entry.base,
      ])
    ).toString("utf8");
  }

  /**
   * Works out how the subagent's changes would land in the workspace as it is
   * now. A file the workspace has not touched since the snapshot takes the
   * subagent's version; one both changed is merged three ways; anything else —
   * overlapping edits, a file deleted on one side and changed on the other,
   * binary content — is a conflict, and nothing is written for it.
   */
  async plan(entry: SubagentTree): Promise<MergePlan> {
    const git = await this.#git(entry.path);
    const changes = await this.changes(entry);
    const plan: MergePlan = { writes: [], deletes: [], same: [], conflicts: [] };
    const inside = toPosix(relative(entry.path, entry.root));
    const read = async (file: string) => {
      try {
        return await readFile(file);
      } catch {
        return undefined;
      }
    };
    for (const change of changes) {
      const atTop = inside === "" ? change.path : `${inside}/${change.path}`;
      const ours = await read(join(entry.workspace, change.path));
      const theirs =
        change.status === "deleted" ? undefined : await read(join(entry.root, change.path));
      const base =
        change.status === "added"
          ? undefined
          : await git(entry.path, ["cat-file", "blob", `${entry.base}:${atTop}`]).catch(
              () => undefined,
            );
      const equal = (a: Buffer | undefined, b: Buffer | undefined) =>
        a !== undefined && b !== undefined && a.equals(b);
      if (change.status === "deleted") {
        if (ours === undefined) plan.same.push(change.path);
        else if (equal(ours, base)) plan.deletes.push(change.path);
        else
          plan.conflicts.push({
            path: change.path,
            reason: "子 agent 删除了它，但工作区里它在此期间被改过",
          });
        continue;
      }
      if (theirs === undefined) {
        plan.conflicts.push({ path: change.path, reason: "子 agent 工作区里读不到这个文件" });
        continue;
      }
      if (equal(ours, theirs)) {
        plan.same.push(change.path);
        continue;
      }
      const text = asText(theirs);
      if (change.status === "added") {
        if (ours !== undefined) {
          plan.conflicts.push({
            path: change.path,
            reason: "工作区里在此期间也新建了这个文件，内容不同",
          });
        } else if (text === undefined) {
          plan.conflicts.push({ path: change.path, reason: "二进制文件，需要手动合并" });
        } else plan.writes.push({ path: change.path, content: text });
        continue;
      }
      if (ours === undefined) {
        plan.conflicts.push({
          path: change.path,
          reason: "子 agent 改了它，但工作区里它在此期间被删除",
        });
        continue;
      }
      if (
        text === undefined ||
        asText(ours) === undefined ||
        base === undefined ||
        asText(base) === undefined
      ) {
        plan.conflicts.push({ path: change.path, reason: "二进制文件，需要手动合并" });
        continue;
      }
      if (equal(ours, base)) {
        plan.writes.push({ path: change.path, content: text });
        continue;
      }
      const merged = await this.#mergeFile(git, ours, base, theirs);
      if (merged === undefined) {
        plan.conflicts.push({
          path: change.path,
          reason: "工作区和子 agent 改了同一处，无法自动合并",
        });
      } else plan.writes.push({ path: change.path, content: merged });
    }
    return plan;
  }

  /** Three-way merges plain contents; undefined when they clash. Never touches the repository. */
  async #mergeFile(
    git: Runner,
    ours: Buffer,
    base: Buffer,
    theirs: Buffer,
  ): Promise<string | undefined> {
    const scratch = await mkdtemp(join(tmpdir(), "kaelvik-sa-merge-"));
    try {
      const files = ["ours", "base", "theirs"].map((name) => join(scratch, name));
      await Promise.all(
        [ours, base, theirs].map((data, index) => writeFile(files[index] as string, data)),
      );
      try {
        const out = await git(scratch, ["merge-file", "-p", ...files]);
        return asText(out);
      } catch {
        return undefined;
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  /** Removes the worktree and its branch, and forgets it. */
  /** Notes what the subagent reported at the end and how its checks went, kept on the card's record. */
  async note(
    id: string,
    patch: { report: string; verification?: SubagentTree["verification"] },
  ): Promise<void> {
    const entry = (await this.#load()).find((item) => item.id === id);
    if (entry === undefined) return;
    entry.report = patch.report.slice(0, 4000);
    if (patch.verification !== undefined) entry.verification = patch.verification;
    await this.#save();
  }

  async remove(entry: SubagentTree): Promise<void> {
    const git = await this.#git(entry.workspace).catch(() => runGit(HARDENING));
    await git(entry.workspace, ["worktree", "remove", "--force", entry.path]).catch(
      () => undefined,
    );
    await git(entry.workspace, ["worktree", "prune"]).catch(() => undefined);
    await git(entry.workspace, ["branch", "-D", entry.branch]).catch(() => undefined);
    await rm(join(entry.path, ".."), { recursive: true, force: true }).catch(() => undefined);
    // In place, so pushes that began before this removal still land.
    const entries = await this.#load();
    entries.splice(0, entries.length, ...entries.filter((item) => item.id !== entry.id));
    await this.#save();
  }
}
