import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { ToolCall } from "@kaelvik/engine";
import type { Redactor } from "@kaelvik/protocol";
import { restoresToolText } from "./dlp.js";

export const MEMORY_RULE_TOOLS = [
  "file_write",
  "file_edit",
  "file_delete",
  "shell_run",
  "remember",
] as const;
export type MemoryRuleTool = (typeof MEMORY_RULE_TOOLS)[number];
export interface MemoryRule {
  id: string;
  enabled: boolean;
  tool: MemoryRuleTool;
  equals: string;
  reason: string;
}
export interface MemoryRulesView {
  revision: string;
  rules: MemoryRule[];
}
export interface MemoryVeto {
  id?: string;
}
const PATH_TOOLS = new Set<string>(["file_write", "file_edit", "file_delete"]);
const RULE_FILE = "memory-guard.json";
const MAX_BYTES = 64 * 1024;
const empty = (): MemoryRulesView => ({ rules: [], revision: "initial" });

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function enoent(error: unknown): boolean {
  return record(error) && error.code === "ENOENT";
}
function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    record(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
function portable(path: string) {
  return (
    path.length <= 240 &&
    !/[\\:*?"<>|]/u.test(path) &&
    ![...path].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) &&
    !path.startsWith("/") &&
    !path.endsWith("/") &&
    posix.normalize(path) === path &&
    path !== "." &&
    path !== ".." &&
    !path.startsWith("../") &&
    !path.split("/").some((part) => /[. ]$/.test(part))
  );
}

export function parseMemoryRules(value: unknown): MemoryRule[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error("invalid");
  const ids = new Set<string>();
  return value.map((rule) => {
    if (
      !exact(rule, ["id", "enabled", "tool", "equals", "reason"]) ||
      typeof rule.id !== "string" ||
      !/^[a-z][a-z0-9_-]{0,47}$/.test(rule.id) ||
      ids.has(rule.id) ||
      typeof rule.enabled !== "boolean" ||
      !MEMORY_RULE_TOOLS.some((tool) => tool === rule.tool) ||
      typeof rule.equals !== "string" ||
      !rule.equals.trim() ||
      rule.equals.length > 2048 ||
      /[\r\n\0]/.test(rule.equals) ||
      typeof rule.reason !== "string" ||
      !rule.reason.trim() ||
      rule.reason.length > 240 ||
      /[\r\n\0]/.test(rule.reason) ||
      (PATH_TOOLS.has(rule.tool as string) && !portable(rule.equals))
    )
      throw new Error("invalid");
    ids.add(rule.id);
    return {
      id: rule.id,
      enabled: rule.enabled,
      tool: rule.tool as MemoryRuleTool,
      equals: rule.equals,
      reason: rule.reason,
    };
  });
}

export function memoryVeto(
  rules: readonly MemoryRule[],
  call: ToolCall,
  cwd: string,
  redactor?: Redactor,
): MemoryVeto | undefined {
  for (const rule of rules) {
    if (!rule.enabled || call.name !== rule.tool) continue;
    const field = PATH_TOOLS.has(rule.tool)
      ? "path"
      : rule.tool === "remember"
        ? "text"
        : "command";
    const raw = call.arguments[field];
    const actual =
      typeof raw === "string" && restoresToolText(rule.tool, redactor)
        ? redactor.restore(raw)
        : raw;
    if (
      call.invalidArguments !== undefined ||
      typeof actual !== "string" ||
      (field === "path"
        ? relative(resolve(cwd, rule.equals), resolve(cwd, actual)) === ""
        : field === "text"
          ? actual.trim() === rule.equals.trim()
          : actual === rule.equals)
    ) {
      return { id: rule.id };
    }
  }
}
async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (e) {
    if (!enoent(e) || dirname(path) === path) throw e;
    return join(await canonical(dirname(path)), basename(path));
  }
}

async function privateHome(home: string, roots: readonly string[]) {
  const actual = await canonical(resolve(home));
  for (const root of roots) {
    const rel = relative(await canonical(resolve(root)), actual);
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) throw new Error("overlap");
  }
  return actual;
}

/** Read one complete atomic revision; malformed/unreadable is distinct from not configured. */
export async function readMemoryRules(
  home: string,
  roots: readonly string[],
): Promise<MemoryRulesView> {
  const file = join(await privateHome(home, roots), RULE_FILE);
  let before: Awaited<ReturnType<typeof lstat>>;
  try {
    before = await lstat(file);
  } catch (e) {
    if (enoent(e)) return empty();
    throw e;
  }
  if (!before.isFile() || before.nlink !== 1 || before.size > MAX_BYTES) throw new Error("invalid");
  const fd = await open(file, "r");
  try {
    const now = await fd.stat();
    if (
      !now.isFile() ||
      now.ino !== before.ino ||
      now.dev !== before.dev ||
      now.nlink !== 1 ||
      now.size > MAX_BYTES
    )
      throw new Error("invalid");
    const buf = Buffer.alloc(now.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await fd.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== now.size) throw new Error("invalid");
    const bytes = buf.subarray(0, offset);
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!exact(raw, ["version", "scope", "rules"]) || raw.version !== 1 || raw.scope !== "user")
      throw new Error("invalid");
    return {
      rules: parseMemoryRules(raw.rules),
      revision: createHash("sha256").update(bytes).digest("hex"),
    };
  } finally {
    await fd.close();
  }
}

let writing: Promise<unknown> = Promise.resolve();
/** The settings window is the only writer; serialize all windows and reject stale edits. */
export function saveMemoryRules(
  home: string,
  roots: readonly string[],
  revision: unknown,
  draft: unknown,
): Promise<MemoryRulesView> {
  const save = async () => {
    const rules = parseMemoryRules(draft);
    const current = await readMemoryRules(home, roots);
    if (current.revision !== revision) throw new Error("stale");
    const dir = await privateHome(home, roots);
    await mkdir(dir, { recursive: true });
    const payload = Buffer.from(JSON.stringify({ version: 1, scope: "user", rules }));
    if (payload.length > MAX_BYTES) throw new Error("invalid");
    const next = { revision: createHash("sha256").update(payload).digest("hex"), rules };
    const temp = join(dir, `.${randomUUID()}.tmp`);
    const fd = await open(temp, "wx", 0o600);
    try {
      try {
        await fd.writeFile(payload);
        await fd.sync();
      } finally {
        await fd.close();
      }
      await rename(temp, join(dir, RULE_FILE));
    } finally {
      await unlink(temp).catch(() => undefined);
    }
    return next;
  };
  const task = writing.then(save);
  writing = task.catch(() => undefined);
  return task;
}

/** Re-read before each eligible call, including calls in delegated worktrees. */
export function memoryGate(home: string, roots: () => readonly string[], redactor?: Redactor) {
  return async (call: ToolCall, cwd: string): Promise<MemoryVeto | undefined> => {
    if (!MEMORY_RULE_TOOLS.some((tool) => tool === call.name)) return undefined;
    try {
      return memoryVeto(
        (await readMemoryRules(home, [...roots(), cwd])).rules,
        call,
        cwd,
        redactor,
      );
    } catch {
      return {};
    }
  };
}
