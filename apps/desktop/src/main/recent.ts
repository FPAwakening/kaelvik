import { existsSync, readFileSync, statSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { basename } from "node:path";

/** How many projects the switcher remembers. */
export const RECENT_LIMIT = 30;

/** What `workspace.json` keeps: the project open last, the ones before it, and the conversation that was on screen. */
export interface WorkspaceMemory {
  path?: string;
  recent: string[];
  /** The conversation that was open, so a restart returns to it. */
  session?: string;
  /** When each project was last opened, for the switcher. */
  seen?: Record<string, number>;
  /** Each project's latest conversations as last listed, so the sidebar can show them while another is open. */
  sessions?: Record<string, SessionSummary[]>;
  /** Display names the person gave projects, instead of their directory name. */
  names?: Record<string, string>;
}

/** A conversation as the sidebar lists it under its project. */
export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
}

/** One remembered project, as the switcher shows it. */
export interface RecentProject {
  path: string;
  name: string;
  /** False when the directory has gone since, so it can be offered for removal rather than opened. */
  exists: boolean;
}

function isDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The last memory each file was known to hold. A read that lands on a file another
 * process is replacing, or one a crash left torn, falls back to it rather than to an
 * empty list, which the next write would otherwise make permanent.
 */
const lastGood = new Map<string, WorkspaceMemory>();

/** Reads the memory file, tolerating the older `{ path }` form and anything unreadable. */
export function readMemory(file: string): WorkspaceMemory {
  const parsed = parseMemory(file);
  if (parsed !== undefined) {
    lastGood.set(file, parsed);
    return parsed;
  }
  const known = lastGood.get(file);
  return known === undefined ? { recent: [] } : { ...known, recent: [...known.recent] };
}

function parseMemory(file: string): WorkspaceMemory | undefined {
  if (!existsSync(file)) return { recent: [] };
  try {
    const raw = JSON.parse(readFileSync(file, "utf-8")) as {
      path?: unknown;
      recent?: unknown;
      session?: unknown;
      seen?: unknown;
      sessions?: unknown;
      names?: unknown;
    };
    const path = typeof raw.path === "string" ? raw.path : undefined;
    const session = typeof raw.session === "string" ? raw.session : undefined;
    const recent = Array.isArray(raw.recent)
      ? raw.recent.filter((item): item is string => typeof item === "string")
      : [];
    const seen = numbers(raw.seen);
    const sessions = summaries(raw.sessions);
    const names = texts(raw.names);
    return {
      ...(path === undefined ? {} : { path }),
      recent: withRecent(recent, path),
      ...(session === undefined ? {} : { session }),
      ...(seen === undefined ? {} : { seen }),
      ...(sessions === undefined ? {} : { sessions }),
      ...(names === undefined ? {} : { names }),
    };
  } catch {
    return undefined;
  }
}

function numbers(value: unknown): Record<string, number> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const kept = Object.entries(value).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number",
  );
  return Object.fromEntries(kept);
}

function texts(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const kept = Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "",
  );
  return Object.fromEntries(kept);
}

function summaries(value: unknown): Record<string, SessionSummary[]> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const kept: Record<string, SessionSummary[]> = {};
  for (const [path, list] of Object.entries(value)) {
    if (!Array.isArray(list)) continue;
    kept[path] = list
      .filter(
        (item): item is SessionSummary =>
          typeof item?.id === "string" &&
          typeof item?.title === "string" &&
          typeof item?.updatedAt === "number",
      )
      .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }));
  }
  return kept;
}

/** Keeps the remembered extras only for projects still on the list. */
export function pruned(memory: WorkspaceMemory): WorkspaceMemory {
  const keep = <T>(record: Record<string, T> | undefined) =>
    record === undefined
      ? undefined
      : Object.fromEntries(Object.entries(record).filter(([path]) => memory.recent.includes(path)));
  const seen = keep(memory.seen);
  const sessions = keep(memory.sessions);
  const names = keep(memory.names);
  const { seen: _seen, sessions: _sessions, names: _names, ...rest } = memory;
  return {
    ...rest,
    ...(seen === undefined ? {} : { seen }),
    ...(sessions === undefined ? {} : { sessions }),
    ...(names === undefined ? {} : { names }),
  };
}

/** Puts `path` first in the list, once, keeping at most RECENT_LIMIT entries. */
export function withRecent(recent: readonly string[], path: string | undefined): string[] {
  const rest = recent.filter((item) => item !== path);
  return (path === undefined ? rest : [path, ...rest]).slice(0, RECENT_LIMIT);
}

/** Drops one project from the list. */
export function withoutRecent(memory: WorkspaceMemory, path: string): WorkspaceMemory {
  return { ...memory, recent: memory.recent.filter((item) => item !== path) };
}

export function describeRecent(memory: WorkspaceMemory): RecentProject[] {
  return memory.recent.map((path) => ({
    path,
    name: memory.names?.[path] || basename(path) || path,
    exists: isDirectory(path),
  }));
}

/** Whether `path` may be opened without the folder picker: only a remembered project still on disk. */
export function mayReopen(memory: WorkspaceMemory, path: unknown): path is string {
  return typeof path === "string" && memory.recent.includes(path) && isDirectory(path);
}

/**
 * Replaces the file in one step: the new text goes to a file beside it, which is
 * then renamed over it, so no reader ever sees it empty or half written.
 */
export async function writeMemory(file: string, memory: WorkspaceMemory): Promise<void> {
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(temporary, JSON.stringify(memory));
  lastGood.set(file, memory);
  // Windows refuses the rename while a reader, or the virus scanner holding the new
  // file, has one of them open; that can outlast a few tries, so it is tried for a while.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(temporary, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES" || code === "EBUSY") {
        if (attempt < 5) {
          await new Promise((done) => setTimeout(done, 25 * (attempt + 1)));
          continue;
        }
        // A reader that never lets go blocks rename on Windows for good; a direct
        // write needs only write sharing, and a torn read still gets the last good copy.
        await writeFile(file, JSON.stringify(memory));
        await rm(temporary, { force: true }).catch(() => undefined);
        return;
      }
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

const queues = new Map<string, Promise<unknown>>();

/**
 * Reads, changes and writes the memory file as one step: changes made from different
 * handlers run one after another, each on what the one before it wrote, so none is lost.
 */
export function updateMemory(
  file: string,
  change: (memory: WorkspaceMemory) => WorkspaceMemory,
): Promise<WorkspaceMemory> {
  const run = (queues.get(file) ?? Promise.resolve()).then(async () => {
    const next = pruned(change(readMemory(file)));
    await writeMemory(file, next);
    return next;
  });
  queues.set(
    file,
    run.catch(() => undefined),
  );
  return run;
}
