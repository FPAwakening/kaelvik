import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { t } from "./i18n.js";

/**
 * The git executable as an absolute path outside the directory it will run
 * in. A bare name would search the working directory first on Windows, and
 * the repository — including a worktree the agent writes — must never get to
 * choose what "git" is. PATH entries inside that directory, or relative ones,
 * lose for the same reason. Resolution is per directory and cheap enough not
 * to cache: a handful of existence checks per operation.
 */
function resolveGit(cwd: string): string | undefined {
  const delimiter = process.platform === "win32" ? ";" : ":";
  const names = process.platform === "win32" ? ["git.exe", "git"] : ["git"];
  const root = resolve(cwd).toLowerCase();
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    if (entry.trim() === "" || !isAbsolute(entry)) continue;
    const resolved = resolve(entry).toLowerCase();
    if (resolved === root || resolved.startsWith(root + sep)) continue;
    for (const name of names) {
      const candidate = join(entry, name);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // not there — the next entry
      }
    }
  }
  return undefined;
}

/**
 * Configuration overrides git reads from its environment, the same posture
 * the core submits with: the repository's own configuration is agent-writable,
 * so no hooks, no credential helpers, nothing that runs a program of the
 * repository's choosing. Every operation here is local, so none of it is needed.
 */
function gitHardening(): Record<string, string> {
  const pairs: [string, string][] = [
    ["core.hooksPath", process.platform === "win32" ? "NUL" : "/dev/null"],
    ["credential.helper", ""],
    ["core.fsmonitor", "false"],
    ["core.sshCommand", "false"],
  ];
  const environment: Record<string, string> = {
    GIT_CONFIG_COUNT: String(pairs.length),
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
  pairs.forEach(([key, value], index) => {
    environment[`GIT_CONFIG_KEY_${index}`] = key;
    environment[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return environment;
}

/** The little git needs: nothing of the host process's own — no keys, no tokens. */
function gitEnvironment(): Record<string, string> {
  const kept = [
    "PATH",
    "SystemRoot",
    "SYSTEMROOT",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "HOME",
    "TMP",
    "TEMP",
    "TMPDIR",
    "APPDATA",
    "XDG_CONFIG_HOME",
  ];
  const environment: Record<string, string> = {};
  for (const name of kept) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  return { ...environment, ...gitHardening() };
}

/** A conversation that works in a git worktree of its own instead of the project's checkout. */
export interface Worktree {
  session: string;
  /** The project it was branched from. */
  workspace: string;
  path: string;
  branch: string;
  /** The commit it started from. */
  base: string;
  createdAt: number;
}

export class GitFailure extends Error {}

/** Runs git with arguments, never through a shell; `input` goes to its stdin. */
export function git(cwd: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const binary = resolveGit(cwd);
    if (binary === undefined) {
      reject(new GitFailure(t("main.git.cannotRun", { detail: "no git outside the repository" })));
      return;
    }
    const child = spawn(binary, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: gitEnvironment(),
      windowsHide: true,
    });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      err += chunk;
    });
    child.on("error", (error) =>
      reject(new GitFailure(t("main.git.cannotRun", { detail: error.message }))),
    );
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else
        reject(
          new GitFailure(
            err.trim() || t("main.git.failed", { cmd: args[0] ?? "", code: code ?? 0 }),
          ),
        );
    });
    // git may finish before reading its input (or need none); a closed pipe is not a failure.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input ?? "");
  });
}

/**
 * Keeps track of the worktrees conversations work in. They live under the
 * app's own data folder, outside the project, each on a branch named
 * `kaelvik/<id>`; the list is kept beside them so a reopened conversation
 * goes back to its own.
 */
export class Worktrees {
  private entries: Worktree[] | undefined;
  constructor(
    private readonly root: string,
    private readonly run: typeof git = git,
  ) {}

  private get file(): string {
    return join(this.root, "worktrees.json");
  }

  private async load(): Promise<Worktree[]> {
    if (this.entries !== undefined) return this.entries;
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as unknown;
      this.entries = Array.isArray(parsed)
        ? (parsed as Worktree[]).filter(
            (entry) => typeof entry?.session === "string" && typeof entry.path === "string",
          )
        : [];
    } catch {
      this.entries = [];
    }
    return this.entries;
  }

  private async save(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await writeFile(this.file, JSON.stringify(this.entries ?? [], null, 2));
  }

  /** The worktree a conversation works in, if it has one that still exists. */
  async of(session: string): Promise<Worktree | undefined> {
    const entry = (await this.load()).find((item) => item.session === session);
    return entry !== undefined && existsSync(entry.path) ? entry : undefined;
  }

  async list(workspace: string): Promise<Worktree[]> {
    return (await this.load()).filter((item) => item.workspace === workspace);
  }

  /** Branches a new worktree off the project's current commit. */
  async create(workspace: string, session: string): Promise<Worktree> {
    let top: string;
    try {
      top = (await this.run(workspace, ["rev-parse", "--show-toplevel"])).trim();
    } catch {
      throw new GitFailure(t("main.git.notRepo"));
    }
    let base: string;
    try {
      base = (await this.run(workspace, ["rev-parse", "HEAD"])).trim();
    } catch {
      throw new GitFailure(t("main.git.noCommits"));
    }
    const short = session.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8);
    const project = createHash("sha256").update(top).digest("hex").slice(0, 12);
    const path = join(this.root, project, short);
    const branch = `kaelvik/${short}`;
    await mkdir(join(this.root, project), { recursive: true });
    await this.run(top, ["worktree", "add", "-b", branch, path, base]);
    const entry: Worktree = { session, workspace, path, branch, base, createdAt: Date.now() };
    (await this.load()).push(entry);
    await this.save();
    return entry;
  }

  /**
   * Takes on a worktree some other step makes — a colleague's handoff
   * unpacked (ADR 0062): `make` is given the path and branch this class
   * would have chosen and answers the commit it started from.
   */
  async adopt(
    workspace: string,
    session: string,
    make: (place: { path: string; branch: string }) => Promise<{ base: string }>,
  ): Promise<Worktree> {
    let top: string;
    try {
      top = (await this.run(workspace, ["rev-parse", "--show-toplevel"])).trim();
    } catch {
      throw new GitFailure(t("main.git.notRepo"));
    }
    const short = session.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8);
    const project = createHash("sha256").update(top).digest("hex").slice(0, 12);
    const path = join(this.root, project, short);
    const branch = `kaelvik/handoff-${short}`;
    await mkdir(join(this.root, project), { recursive: true });
    const { base } = await make({ path, branch });
    const entry: Worktree = { session, workspace, path, branch, base, createdAt: Date.now() };
    (await this.load()).push(entry);
    await this.save();
    return entry;
  }

  /** Everything the conversation has changed in its worktree, new files included, as one patch. */
  async diff(entry: Worktree): Promise<{ patch: string; files: string[] }> {
    // The worktree's own index: marking new files lets them show in the diff without staging content.
    await this.run(entry.path, ["add", "--intent-to-add", "--all"]);
    const patch = await this.run(entry.path, ["diff", "--binary", entry.base]);
    const names = await this.run(entry.path, ["diff", "--name-only", entry.base]);
    return { patch, files: names.split("\n").filter((name) => name !== "") };
  }

  /**
   * Applies the worktree's changes to the project's checkout. Uses a
   * three-way merge so edits made there meanwhile are kept; a conflict
   * leaves the checkout as it was and says which files clash.
   */
  async apply(entry: Worktree): Promise<{ files: string[] }> {
    const { patch, files } = await this.diff(entry);
    if (patch.trim() === "") return { files: [] };
    try {
      await this.run(entry.workspace, ["apply", "--check", "--3way", "--whitespace=nowarn"], patch);
    } catch (error) {
      throw new GitFailure(
        t("main.git.conflict", {
          detail: error instanceof Error ? error.message : "",
        }),
      );
    }
    await this.run(entry.workspace, ["apply", "--3way", "--whitespace=nowarn"], patch);
    return { files };
  }

  /** Removes the worktree and its branch. */
  async remove(entry: Worktree): Promise<void> {
    await this.run(entry.workspace, ["worktree", "remove", "--force", entry.path]).catch(
      () => undefined,
    );
    await this.run(entry.workspace, ["worktree", "prune"]).catch(() => undefined);
    await this.run(entry.workspace, ["branch", "-D", entry.branch]).catch(() => undefined);
    this.entries = (await this.load()).filter((item) => item.session !== entry.session);
    await this.save();
  }
}
