import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@kaelvik/engine";
import {
  callTouchesProtected,
  coveredBy,
  isProtectedPath,
  type RedactionSummary,
  redactSecrets,
  WITHHELD,
} from "@kaelvik/protocol";
import { hardenedGit, type Runner } from "./subagent-trees.js";

/**
 * Handing a conversation to a colleague (ADR 0062): one file carries the
 * conversation and the work in progress, so they can open it in their own
 * clone and carry on where it stopped.
 *
 * The work travels as a git bundle of the commits made since a commit both
 * clones share, plus one extra commit holding whatever was not committed —
 * taken through a throwaway index, so the person's own index is untouched.
 * The receiver unpacks it onto a new branch in a worktree of their own and
 * turns that extra commit back into uncommitted changes.
 *
 * Nothing leaves that the core would not have shown: credential-shaped
 * strings are masked in the conversation, calls on protected paths lose
 * their arguments and results, pictures stay behind, and protected files are
 * left out of the uncommitted snapshot. Commits that already contain a
 * protected file or a credential are refused outright rather than redacted,
 * because a commit cannot be partly sent.
 */

export const HANDOFF_FORMAT = "kaelvik.handoff";
export const HANDOFF_VERSION = 1;
/** The largest handoff file read back, so a stray file cannot exhaust memory. */
export const MAX_HANDOFF_BYTES = 64 * 1024 * 1024;
/** The raw bundle must leave room for its base64 form and the redacted conversation inside the 64 MB file. */
const MAX_BUNDLE_BYTES = 40 * 1024 * 1024;
const SNAPSHOT_MESSAGE = "kaelvik handoff: uncommitted changes";

export interface HandoffGit {
  /** A commit both clones are expected to have: the bundle's prerequisite. */
  base: string;
  /** The last real commit of the work. */
  head: string;
  /** The branch the work was on, for naming only. */
  branch: string;
  /** True when the bundle's tip is a snapshot commit of uncommitted changes on top of `head`. */
  snapshot: boolean;
  /** The tip the bundle carries, `head` or the snapshot commit. */
  tip: string;
  /** base64 of a git bundle `base..tip`; empty when there is nothing past `base`. */
  bundle: string;
  /** Uncommitted files left behind because they are protected. */
  withheld: string[];
}

export interface HandoffFile {
  format: typeof HANDOFF_FORMAT;
  version: typeof HANDOFF_VERSION;
  createdAt: number;
  /** Who handed it over, as the desktop knows them; empty when not signed in. */
  from: string;
  title: string;
  note: string;
  /** `owner/name` of the repository, when its origin says. */
  repository?: string;
  git?: HandoffGit;
  messages: Message[];
  redaction: RedactionSummary & { images: number };
}

export class HandoffError extends Error {}
/** The conversation works in no git repository: it can still be handed over, without work. */
export class NoRepository extends HandoffError {}

/** `owner/name` from a remote URL, or undefined when it does not look like one. */
export function repositoryOf(url: string): string | undefined {
  const match = /[\\/:]([^\\/:\s]+)[\\/]+([^\\/\s]+?)(?:\.git)?[\\/]?$/.exec(url.trim());
  return match === null ? undefined : `${match[1]}/${match[2]}`.toLowerCase();
}

const protectedBy = (patterns: readonly string[]) => (path: string) =>
  isProtectedPath(path) || coveredBy(path, patterns);

/**
 * The conversation as it may leave this machine: secrets masked, calls on
 * protected paths emptied together with their results, pictures dropped and
 * host-only details (review snapshots, diffs) left out.
 */
export function redactMessages(
  messages: readonly Message[],
  patterns: readonly string[] = [],
): { messages: Message[]; redaction: HandoffFile["redaction"] } {
  const redaction = { secrets: 0, protectedCalls: 0, images: 0 };
  const mask = (text: string): string => {
    const masked = redactSecrets(text);
    redaction.secrets += masked.count;
    return masked.text;
  };
  const hidden = new Set<string>();
  const out = messages.map((message): Message => {
    if (message.role === "user") {
      redaction.images += message.images?.length ?? 0;
      const { images: _images, verification: _verification, ...rest } = message;
      return { ...rest, content: mask(message.content) };
    }
    if (message.role === "assistant") {
      const { verification: _verification, ...rest } = message;
      const content = message.content.map((part) => {
        if (part.type === "tool_call") {
          const argumentsJson = JSON.stringify(part.arguments);
          if (
            part.invalidArguments !== undefined ||
            callTouchesProtected(part.name, argumentsJson, patterns)
          ) {
            hidden.add(part.id);
            redaction.protectedCalls += 1;
            const { invalidArguments: _raw, ...call } = part;
            return { ...call, arguments: { withheld: WITHHELD } };
          }
          const args = mask(JSON.stringify(part.arguments));
          const call = { ...part, arguments: JSON.parse(args) as typeof part.arguments };
          if (part.invalidArguments !== undefined) {
            call.invalidArguments = mask(part.invalidArguments);
          }
          return call;
        }
        if (part.type === "text") return { ...part, text: mask(part.text) };
        // Parts this code does not know (reasoning, for one) keep their shape; their text is masked.
        const other = { ...(part as unknown as Record<string, unknown>) };
        for (const key of ["text", "thinking", "content"]) {
          if (typeof other[key] === "string") other[key] = mask(other[key] as string);
        }
        return other as unknown as typeof part;
      });
      return { ...rest, content };
    }
    redaction.images += message.images?.length ?? 0;
    const { images: _images, details: _details, ...rest } = message;
    return { ...rest, content: hidden.has(message.toolCallId) ? WITHHELD : mask(message.content) };
  });
  return { messages: out, redaction };
}

async function text(run: Runner, cwd: string, args: string[], env?: Record<string, string>) {
  return (await run(cwd, args, env === undefined ? {} : { env })).toString("utf8").trim();
}

async function attempt(run: Runner, cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const out = await text(run, cwd, args);
    return out === "" ? undefined : out;
  } catch {
    return undefined;
  }
}

/** A commit the receiver is expected to have: where the work forks from what was pushed. */
async function sharedBase(
  run: Runner,
  dir: string,
  fallback?: string,
): Promise<string | undefined> {
  for (const upstream of [
    "@{upstream}",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
    "refs/remotes/origin/master",
  ]) {
    const base = await attempt(run, dir, ["merge-base", "HEAD", upstream]);
    if (base !== undefined) return base;
  }
  return fallback;
}

const IDENTITY = {
  GIT_AUTHOR_NAME: "kaelvik",
  GIT_AUTHOR_EMAIL: "kaelvik@localhost",
  GIT_COMMITTER_NAME: "kaelvik",
  GIT_COMMITTER_EMAIL: "kaelvik@localhost",
};

/** Added lines of a diff that look like credentials, as `file:line`; never the value. */
export function secretsInDiff(diff: string): string[] {
  const found: string[] = [];
  let file = "";
  let line = 0;
  for (const row of diff.split("\n")) {
    if (row.startsWith("+++ ")) {
      file = row.slice(4).replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(row);
    if (hunk !== null) {
      line = Number(hunk[1]);
      continue;
    }
    if (row.startsWith("+")) {
      if (redactSecrets(row.slice(1)).count > 0) found.push(`${file}:${line}`);
      line += 1;
    } else if (!row.startsWith("-")) {
      line += 1;
    }
  }
  return found;
}

/**
 * Packs the work in `dir` (a checkout or a conversation's worktree): the
 * commits since a shared base and a snapshot of what is not committed.
 * `fallbackBase` is used when no upstream says what is shared — a
 * conversation worktree's starting commit, for one.
 */
export async function packWork(
  dir: string,
  options: {
    patterns?: readonly string[];
    fallbackBase?: string;
    /** A trusted base commit that must be used as-is, rather than refs the workspace could have changed. */
    base?: string;
    run?: Runner;
  } = {},
): Promise<{ git: HandoffGit; repository?: string }> {
  const patterns = options.patterns ?? [];
  const run = options.run ?? (await hardenedGit(dir));
  const head = await attempt(run, dir, ["rev-parse", "HEAD"]);
  if (head === undefined) {
    throw new NoRepository("这个项目不是 git 仓库，或还没有任何提交，不能交接工作区。");
  }
  const branch = (await attempt(run, dir, ["rev-parse", "--abbrev-ref", "HEAD"])) ?? "HEAD";
  const base = options.base ?? (await sharedBase(run, dir, options.fallbackBase));
  if (base === undefined || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(base)) {
    throw new HandoffError("找不到同事那边也有的提交：先把分支推送一次，或给仓库配置上游。");
  }
  const origin = await attempt(run, dir, ["config", "--get", "remote.origin.url"]);
  const repository = origin === undefined ? undefined : repositoryOf(origin);

  // The uncommitted work, staged into a throwaway index so the person's own stays as it was.
  const scratch = await mkdtemp(join(tmpdir(), "kaelvik-handoff-"));
  try {
    const index = { GIT_INDEX_FILE: join(scratch, "index") };
    await run(dir, ["read-tree", "HEAD"], { env: index });
    await run(dir, ["add", "-A", "--", "."], { env: index });
    const staged = (await text(run, dir, ["diff", "--cached", "--name-only", "-z", "HEAD"], index))
      .split("\0")
      .filter((name) => name !== "");
    const withheld = staged.filter(protectedBy(patterns));
    for (const path of withheld) {
      // Back to what HEAD has (or out, if HEAD has none): the protected change stays behind.
      await run(dir, ["reset", "-q", "HEAD", "--", path], { env: index });
    }
    const tree = await text(run, dir, ["write-tree"], index);
    const headTree = await text(run, dir, ["rev-parse", "HEAD^{tree}"]);
    const snapshot = tree !== headTree;
    const tip = snapshot
      ? await text(run, dir, ["commit-tree", tree, "-p", head, "-m", SNAPSHOT_MESSAGE], IDENTITY)
      : head;

    // Commits cannot be partly sent: refuse those that carry protected files or credentials.
    if (tip !== base) {
      const touched = (await text(run, dir, ["diff", "--name-only", "-z", base, head]))
        .split("\0")
        .filter((name) => name !== "")
        .filter(protectedBy(patterns));
      if (touched.length > 0) {
        throw new HandoffError(
          `已提交的改动里有受保护的文件，不能交接：${touched.slice(0, 5).join("、")}`,
        );
      }
      const secrets = secretsInDiff(
        await text(run, dir, ["diff", "--no-color", "--no-ext-diff", base, tip]),
      );
      if (secrets.length > 0) {
        throw new HandoffError(
          `改动里有疑似密钥，不能交接（只列位置）：${secrets.slice(0, 5).join("、")}`,
        );
      }
    }

    let bundle = "";
    if (tip !== base) {
      const ref = `refs/kaelvik/handoff/${randomBytes(4).toString("hex")}`;
      const file = join(scratch, "work.bundle");
      await run(dir, ["update-ref", ref, tip]);
      try {
        await run(dir, ["bundle", "create", "-q", file, ref, `^${base}`]);
      } finally {
        await run(dir, ["update-ref", "-d", ref]).catch(() => undefined);
      }
      if ((await stat(file)).size > MAX_BUNDLE_BYTES) {
        throw new HandoffError("改动本身太大，没法放进一个交接文件。");
      }
      bundle = (await readFile(file)).toString("base64");
    }
    const git: HandoffGit = { base, head, branch, snapshot, tip, bundle, withheld };
    return repository === undefined ? { git } : { git, repository };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Builds the file a person hands over. */
export function buildHandoff(input: {
  title: string;
  note?: string;
  from?: string;
  messages: readonly Message[];
  git?: HandoffGit;
  repository?: string;
  patterns?: readonly string[];
  now?: number;
}): HandoffFile {
  const { messages, redaction } = redactMessages(input.messages, input.patterns ?? []);
  const file: HandoffFile = {
    format: HANDOFF_FORMAT,
    version: HANDOFF_VERSION,
    createdAt: input.now ?? Date.now(),
    from: input.from ?? "",
    title: redactSecrets(input.title).text,
    note: redactSecrets(input.note ?? "").text,
    messages,
    redaction,
  };
  if (input.repository !== undefined) file.repository = input.repository;
  if (input.git !== undefined) file.git = input.git;
  return file;
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

function validImages(images: unknown): boolean {
  if (images === undefined) return true;
  if (!Array.isArray(images)) return false;
  return images.every((image) => {
    if (typeof image !== "object" || image === null) return false;
    const part = image as Record<string, unknown>;
    return typeof part.mediaType === "string" && typeof part.data === "string";
  });
}

function validPart(part: unknown): boolean {
  if (typeof part !== "object" || part === null) return false;
  const piece = part as Record<string, unknown>;
  if (typeof piece.type !== "string" || piece.type === "") return false;
  if (piece.type === "text" || piece.type === "thinking") return typeof piece.text === "string";
  if (piece.type === "tool_call") {
    if (typeof piece.id !== "string" || typeof piece.name !== "string") return false;
    if (typeof piece.arguments !== "object" || piece.arguments === null) return false;
    return piece.invalidArguments === undefined || typeof piece.invalidArguments === "string";
  }
  // Parts a newer version may write keep their shape; the transcript carries them verbatim either way.
  return true;
}

/** Every message must be whole: a malformed one would be stored and crash the conversation each time it is read. */
function validMessage(message: unknown): boolean {
  if (typeof message !== "object" || message === null) return false;
  const m = message as Record<string, unknown>;
  if (m.role === "user") {
    return typeof m.content === "string" && validImages(m.images);
  }
  if (m.role === "tool") {
    return (
      typeof m.content === "string" &&
      typeof m.toolCallId === "string" &&
      typeof m.toolName === "string" &&
      typeof m.isError === "boolean" &&
      validImages(m.images)
    );
  }
  if (m.role === "assistant") {
    if (!Array.isArray(m.content)) return false;
    if (m.stopReason !== "end" && m.stopReason !== "tool_calls" && m.stopReason !== "length") {
      return false;
    }
    const usage = m.usage as Record<string, unknown> | undefined;
    if (
      typeof usage !== "object" ||
      usage === null ||
      typeof usage.inputTokens !== "number" ||
      typeof usage.outputTokens !== "number" ||
      typeof usage.cachedInputTokens !== "number"
    ) {
      return false;
    }
    return m.content.every(validPart);
  }
  return false;
}

/** Reads a handoff file back, or says in a sentence what is wrong with it. */
export function parseHandoff(raw: string): HandoffFile | string {
  if (raw.length > MAX_HANDOFF_BYTES * 1.5) return "文件太大，不是交接文件。";
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return "不是交接文件（无法解析）。";
  }
  const file = value as Partial<HandoffFile>;
  if (file?.format !== HANDOFF_FORMAT) return "不是 Kaelvik 交接文件。";
  if (file.version !== HANDOFF_VERSION)
    return `这个交接文件的版本（${String(file.version)}）这里还不支持。`;
  if (!Array.isArray(file.messages)) return "交接文件里没有会话内容。";
  for (const message of file.messages as unknown[]) {
    if (!validMessage(message)) return "交接文件里的会话内容不完整。";
  }
  if (typeof file.title !== "string" || typeof file.createdAt !== "number")
    return "交接文件缺少标题或时间。";
  if (file.git !== undefined) {
    const git = file.git as Partial<HandoffGit>;
    if (
      typeof git.base !== "string" ||
      !SHA.test(git.base) ||
      typeof git.tip !== "string" ||
      !SHA.test(git.tip) ||
      typeof git.head !== "string" ||
      !SHA.test(git.head) ||
      typeof git.bundle !== "string" ||
      typeof git.snapshot !== "boolean"
    ) {
      return "交接文件里的工作区信息不完整。";
    }
  }
  return file as HandoffFile;
}

/** Where the receiver's copy of the work went. */
export interface Unpacked {
  path: string;
  branch: string;
  /** The commit the worktree's branch points at. */
  base: string;
}

/**
 * Unpacks the work into a new worktree at `path` on branch `branch`, in the
 * receiver's clone at `workspace`. Refuses a different repository and a
 * bundle whose base this clone does not have, before anything is written.
 */
export async function unpackWork(
  workspace: string,
  file: Pick<HandoffFile, "git" | "repository">,
  target: { path: string; branch: string },
  run?: Runner,
): Promise<Unpacked> {
  const git = file.git;
  if (git === undefined) throw new HandoffError("这个交接文件没有带工作区。");
  const runner = run ?? (await hardenedGit(workspace));
  const top = await attempt(runner, workspace, ["rev-parse", "--show-toplevel"]);
  if (top === undefined) throw new HandoffError("当前项目不是 git 仓库，没法接手工作区。");
  if (file.repository !== undefined) {
    const origin = await attempt(runner, top, ["config", "--get", "remote.origin.url"]);
    const here = origin === undefined ? undefined : repositoryOf(origin);
    if (here !== undefined && here !== file.repository) {
      throw new HandoffError(
        `交接的是 ${file.repository}，当前项目是 ${here}，请在对应的项目里导入。`,
      );
    }
  }
  const hasBase = await runner(top, ["cat-file", "-e", `${git.base}^{commit}`]).then(
    () => true,
    () => false,
  );
  if (!hasBase) {
    throw new HandoffError(
      `你的仓库里还没有交接的基线提交 ${git.base.slice(0, 10)}，先 git fetch 再导入。`,
    );
  }
  if (
    (await attempt(runner, top, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${target.branch}`,
    ])) !== undefined
  ) {
    throw new HandoffError(`分支 ${target.branch} 已经存在。`);
  }
  if (git.bundle === "") {
    await runner(top, ["worktree", "add", "-q", "-b", target.branch, target.path, git.base]);
  } else {
    const scratch = await mkdtemp(join(tmpdir(), "kaelvik-handoff-"));
    try {
      const bundle = join(scratch, "work.bundle");
      await writeFile(bundle, Buffer.from(git.bundle, "base64"));
      try {
        await runner(top, ["bundle", "verify", "-q", bundle]);
      } catch (error) {
        throw new HandoffError(
          `交接的提交没法放进你的仓库：${error instanceof Error ? error.message.slice(0, 200) : ""}`,
        );
      }
      const ref = `refs/kaelvik/handoff/${randomBytes(4).toString("hex")}`;
      // Only objects arrive (no transport, no ref the bundle names); a scratch ref of ours keeps them while the branch is made.
      await runner(top, ["bundle", "unbundle", bundle]);
      const arrived = await runner(top, ["cat-file", "-e", `${git.tip}^{commit}`]).then(
        () => true,
        () => false,
      );
      if (!arrived) throw new HandoffError("交接文件里的提交和它声明的不一致。");
      await runner(top, ["update-ref", ref, git.tip]);
      try {
        const got = await text(runner, top, ["rev-parse", ref]);
        if (got !== git.tip) throw new HandoffError("交接文件里的提交和它声明的不一致。");
        await runner(top, ["worktree", "add", "-q", "-b", target.branch, target.path, git.tip]);
      } finally {
        // The new branch holds the commits now; the scratch ref goes either way.
        await runner(top, ["update-ref", "-d", ref]).catch(() => undefined);
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  if (git.snapshot && git.bundle !== "") {
    // The snapshot commit becomes uncommitted changes again, on the real last commit.
    await runner(target.path, ["reset", "-q", git.head]);
  }
  return { path: target.path, branch: target.branch, base: git.head };
}
