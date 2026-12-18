import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { nextAfter, parse } from "@kaelvik/protocol";

const PROMPT_MAX = 8_000;

/**
 * One personal timed task: when the time comes the desktop starts a new
 * conversation in the workspace with the prompt. It fires while the desktop
 * runs, whether the workspace is open in a window or not (ADR 0131) — a
 * moment that passed while it was closed is skipped, never caught up, the
 * same rule the server's runner schedules follow.
 */
export interface LocalSchedule {
  id: string;
  /** The workspace path this fires in. */
  workspace: string;
  prompt: string;
  cron: string;
  enabled: boolean;
  /** The next fire time in epoch ms, or null when paused or never firing again. */
  nextAt: number | null;
  lastAt: number | null;
  createdAt: number;
}

/** The desktop's own schedules, kept as plain JSON in the app's data folder; nothing secret in it. */
export class Schedules {
  readonly #file: string;
  readonly #now: () => number;
  #items: LocalSchedule[] | undefined;

  constructor(file: string, now: () => number = Date.now) {
    this.#file = file;
    this.#now = now;
  }

  async #load(): Promise<LocalSchedule[]> {
    if (this.#items !== undefined) return this.#items;
    try {
      const parsed = JSON.parse(await readFile(this.#file, "utf8")) as unknown;
      this.#items = Array.isArray(parsed)
        ? (parsed as LocalSchedule[]).filter(
            (item) => typeof item?.id === "string" && typeof item?.cron === "string",
          )
        : [];
    } catch {
      this.#items = [];
    }
    return this.#items;
  }

  async #save(): Promise<void> {
    await mkdir(dirname(this.#file), { recursive: true });
    await writeFile(this.#file, JSON.stringify(this.#items ?? [], null, 2));
  }

  /** Every schedule on this machine, newest first: the schedules page shows all projects' at once. */
  async all(): Promise<LocalSchedule[]> {
    return [...(await this.#load())].sort((a, b) => b.createdAt - a.createdAt);
  }

  /** This workspace's schedules, newest first. */
  async list(workspace: string): Promise<LocalSchedule[]> {
    return (await this.#load())
      .filter((item) => item.workspace === workspace)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Adds a schedule. Returns undefined when the prompt is empty or the cron
   * expression is invalid or can never fire, so the caller can say so.
   */
  async create(
    workspace: string,
    prompt: string,
    cron: string,
  ): Promise<LocalSchedule | undefined> {
    const text = prompt.trim();
    const expression = cron.trim().replace(/\s+/g, " ");
    if (text === "" || text.length > PROMPT_MAX) return undefined;
    const schedule = parse(expression);
    const next = schedule === undefined ? undefined : nextAfter(schedule, new Date(this.#now()));
    if (next === undefined) return undefined;
    const item: LocalSchedule = {
      id: randomUUID(),
      workspace,
      prompt: text,
      cron: expression,
      enabled: true,
      nextAt: next.getTime(),
      lastAt: null,
      createdAt: this.#now(),
    };
    const items = await this.#load();
    items.push(item);
    await this.#save();
    return item;
  }

  /**
   * Pauses or resumes one. Resuming computes the next fire from now — a stale
   * moment while it was paused must not fire at once.
   */
  async setEnabled(id: string, enabled: boolean): Promise<boolean> {
    const items = await this.#load();
    const item = items.find((each) => each.id === id);
    if (item === undefined) return false;
    item.enabled = enabled;
    if (enabled) {
      const schedule = parse(item.cron);
      item.nextAt =
        schedule === undefined
          ? null
          : (nextAfter(schedule, new Date(this.#now()))?.getTime() ?? null);
    }
    await this.#save();
    return true;
  }

  async remove(id: string): Promise<boolean> {
    const items = await this.#load();
    const index = items.findIndex((each) => each.id === id);
    if (index < 0) return false;
    items.splice(index, 1);
    await this.#save();
    return true;
  }

  /**
   * The schedules of this workspace whose time has come: each is marked fired
   * and its next fire computed from now, so a moment that went by while the
   * app was closed is skipped rather than replayed.
   */
  async due(workspace: string): Promise<LocalSchedule[]> {
    return this.dueWhere((item) => item.workspace === workspace);
  }

  /**
   * Every schedule whose time has come, whichever workspace it belongs to: a
   * timed task fires while the desktop runs, whether its project is open in a
   * window or not. Marked fired the same way `due` marks them.
   */
  async dueAll(): Promise<LocalSchedule[]> {
    return this.dueWhere(() => true);
  }

  async dueWhere(matching: (item: LocalSchedule) => boolean): Promise<LocalSchedule[]> {
    const now = this.#now();
    const items = await this.#load();
    const due = items.filter(
      (item) => matching(item) && item.enabled && item.nextAt !== null && item.nextAt <= now,
    );
    if (due.length === 0) return [];
    for (const item of due) {
      item.lastAt = now;
      const schedule = parse(item.cron);
      item.nextAt =
        schedule === undefined ? null : (nextAfter(schedule, new Date(now))?.getTime() ?? null);
    }
    await this.#save();
    return due;
  }
}
