import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { Usage } from "@kaelvik/engine";
import type { InsightRange, UsageInsights } from "../shared.js";
import type { RunTiming } from "./run-meter.js";
import type { Charge, ModelCharge, RunSpend } from "./run-spend.js";

/** Which slice of the ledger a total covers. */
export type UsageRange = "today" | "month" | "year" | "all";

/** What is known about a run besides its token count. Never anything that was said in it. */
export interface RunDetail extends Charge {
  /** The conversation the run belonged to. */
  session?: string;
  /** The project directory it worked in. */
  project?: string;
  /** The model's name as the person knows it. */
  model?: string;
  /** Only a run shared by several models needs a breakdown. */
  byModel?: ModelCharge[];
  timing?: RunTiming;
}

/** One finished run's token count, timestamped. Lines written before ADR 0071 carry only that. */
interface Entry extends RunDetail {
  runId?: string;
  at: string;
  usage: Usage;
}

type Snapshot = Entry & { runId: string };

function readOptional(file: string): Buffer | undefined {
  try {
    return readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const DAY = 24 * 60 * 60 * 1000;
const RANGE_MS: Record<Exclude<InsightRange, "all" | "today">, number> = {
  "7d": 7 * DAY,
  "30d": 30 * DAY,
};
/** How far back the activity calendar reaches, whatever range is shown: 17 weeks. */
const ACTIVITY_DAYS = 119;
/** The most days a trend shows and the most conversations listed. */
const MAX_DAYS = 90;
const MAX_SESSIONS = 50;

/** The local-time instant a range begins at; `all` has none. */
function rangeStart(range: UsageRange, now: Date): Date | undefined {
  switch (range) {
    case "today":
      return new Date(now.getFullYear(), now.getMonth(), now.getDate());
    case "month":
      return new Date(now.getFullYear(), now.getMonth(), 1);
    case "year":
      return new Date(now.getFullYear(), 0, 1);
    case "all":
      return undefined;
  }
}

/** The local calendar day of an instant, as `YYYY-MM-DD`. */
function dayOf(at: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

/** Every local day from `first` to `last`, both included. */
function daysBetween(first: Date, last: Date): string[] {
  const days: string[] = [];
  const day = new Date(first.getFullYear(), first.getMonth(), first.getDate());
  while (day <= last) {
    days.push(dayOf(day));
    day.setDate(day.getDate() + 1);
  }
  return days;
}

/** The local clock hour of an instant, as `YYYY-MM-DD HH`. */
function hourOf(at: Date): string {
  return `${dayOf(at)} ${String(at.getHours()).padStart(2, "0")}`;
}

/** Every local clock hour from `first`'s hour to `last`'s hour, both included. */
function hoursBetween(first: Date, last: Date): string[] {
  const hours: string[] = [];
  const hour = new Date(first.getFullYear(), first.getMonth(), first.getDate(), first.getHours());
  while (hour <= last) {
    hours.push(hourOf(hour));
    hour.setHours(hour.getHours() + 1);
  }
  return hours;
}

const tokens = (usage: { inputTokens: number; outputTokens: number }) =>
  usage.inputTokens + usage.outputTokens;

function validCharge(entry: Charge & { usage: Usage }): boolean {
  const valid = (value: number) => Number.isFinite(value) && value >= 0;
  return (
    valid(entry.usage?.inputTokens) &&
    valid(entry.usage?.outputTokens) &&
    valid(entry.usage?.cachedInputTokens) &&
    (entry.cost === undefined || valid(entry.cost))
  );
}

interface Spend {
  tokens: number;
  cost: number;
}

function addSpend(total: Spend, run: { usage: Usage; cost?: number | undefined }): void {
  total.tokens += tokens(run.usage);
  total.cost += run.cost ?? 0;
}

const sessionKey = (project: string, session: string) => JSON.stringify([project, session]);

/** Each process rebuilds the caps once from the durable record, then charges new runs in memory. */
class BudgetIndex {
  readonly sessions = new Map<string, Spend>();
  readonly days = new Map<string, Spend>();

  add(entry: Entry): void {
    const add = (table: Map<string, Spend>, key: string) => {
      const total = table.get(key) ?? { tokens: 0, cost: 0 };
      addSpend(total, entry);
      table.set(key, total);
    };
    if (typeof entry.project === "string" && typeof entry.session === "string") {
      add(this.sessions, sessionKey(entry.project, entry.session));
    }
    add(this.days, dayOf(new Date(entry.at)));
  }
}

/** The outbox holds one cumulative snapshot per active or not-yet-committed run. */
export class UsageLedger {
  private readonly file: string;
  readonly #outbox: string;
  readonly #pending = new Map<string, Snapshot>();
  readonly #active = new Set<string>();
  #budget: BudgetIndex | undefined;
  #restore = true;
  #dirty = false;
  #uncertain = false;
  #atBoundary = false;
  #invalid = false;
  #retry: NodeJS.Timeout | undefined;
  // The parsed ledger, keyed by the file's exact size at parse time. Every
  // query used to read and parse the whole file again; the file is append-only
  // and this process is its only writer, so a matching size means the entries
  // are still exactly what is there. Own appends extend the cache in line.
  #cache: { size: number; entries: Entry[] } | undefined;

  constructor(file: string) {
    this.file = file;
    this.#outbox = `${file}.pending`;
    this.#flush();
  }

  get incomplete(): boolean {
    return this.#dirty || this.#restore || this.#uncertain || this.#invalid;
  }

  track(run: RunSpend, project: string, session: string, timing?: () => RunTiming): () => void {
    const runId = randomUUID();
    this.#active.add(runId);
    const snapshot = () => {
      this.#save({
        runId,
        at: new Date().toISOString(),
        session,
        project,
        usage: run.usage,
        ...run.detail(),
        ...(timing === undefined ? {} : { timing: timing() }),
      });
    };
    run.onCharge = snapshot;
    return () => {
      if (!this.#active.delete(runId)) return;
      delete run.onCharge;
      if (run.calls > 0) snapshot();
    };
  }

  budget(project: string, session: string, now = new Date()) {
    this.#flush();
    if (this.#budget === undefined || this.#invalid) this.#readLedger();
    const key = sessionKey(project, session);
    const day = dayOf(now);
    const conversation = { tokens: 0, cost: 0, ...this.#budget?.sessions.get(key) };
    const daily = { tokens: 0, cost: 0, ...this.#budget?.days.get(day) };
    for (const run of this.#pending.values()) {
      if (dayOf(new Date(run.at)) === day) addSpend(daily, run);
      if (run.project === project && run.session === session) addSpend(conversation, run);
    }
    return { conversation, daily, day };
  }

  add(usage: Usage, detail: RunDetail = {}): void {
    this.#save({ runId: randomUUID(), at: new Date().toISOString(), usage, ...detail });
  }

  #save(entry: Snapshot): void {
    this.#pending.set(entry.runId, entry);
    this.#dirty = true;
    this.#flush();
  }

  #checkpoint(): void {
    if (!this.#dirty) return;
    if (this.#pending.size === 0) {
      rmSync(this.#outbox, { force: true });
    } else {
      mkdirSync(dirname(this.file), { recursive: true });
      const temporary = `${this.#outbox}.tmp`;
      writeFileSync(temporary, JSON.stringify([...this.#pending.values()]), { flush: true });
      renameSync(temporary, this.#outbox);
    }
    this.#dirty = false;
  }

  #flush(): void {
    if (!this.#restore && !this.#dirty && !this.#uncertain) return;
    try {
      if (this.#restore) {
        const data = readOptional(this.#outbox);
        if (data) {
          const rows = JSON.parse(data.toString("utf8")) as Snapshot[];
          if (
            !Array.isArray(rows) ||
            !rows.every(
              (row) =>
                typeof row.runId === "string" &&
                Number.isFinite(Date.parse(row.at)) &&
                validCharge(row),
            )
          )
            return;
          for (const row of rows) this.#pending.set(row.runId, row);
          this.#uncertain = true;
        }
        this.#restore = false;
      }
      this.#checkpoint();
      // Check the old tail before our first append. A failed sync can leave both copies present.
      if (!this.#atBoundary && this.#pending.size > 0) this.#uncertain = true;
      if (this.#uncertain) {
        if (this.#readLedger(true) === undefined) return;
        this.#uncertain = false;
      }
      for (const [id, row] of this.#pending) {
        if (this.#active.has(id)) continue;
        this.#uncertain = true;
        const line = `${JSON.stringify(row)}\n`;
        appendFileSync(this.file, line, { flush: true });
        this.#uncertain = false;
        this.#budget?.add(row);
        if (this.#cache !== undefined) {
          this.#cache.entries.push(row);
          this.#cache.size += Buffer.byteLength(line);
        }
        this.#pending.delete(id);
        this.#dirty = true;
      }
      this.#checkpoint();
    } catch {
      // Retain the exact identity and charge on a failed write or acknowledgement.
    } finally {
      if (this.#dirty || this.#uncertain || this.#restore) {
        this.#retry ??= setTimeout(() => {
          this.#retry = undefined;
          this.#flush();
        }, 10_000).unref();
      } else {
        clearTimeout(this.#retry);
        this.#retry = undefined;
      }
    }
  }

  /** Sum of every entry inside the range, read fresh each time. */
  totals(range: UsageRange, now = new Date()): Usage {
    const start = rangeStart(range, now);
    const total = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    for (const entry of this.entries()) {
      if (start !== undefined) {
        const at = new Date(entry.at);
        if (Number.isNaN(at.getTime()) || at < start) continue;
      }
      total.inputTokens += entry.usage.inputTokens;
      total.outputTokens += entry.usage.outputTokens;
      total.cachedInputTokens += entry.usage.cachedInputTokens;
    }
    return total;
  }

  /** Sum of the priced runs' recorded cost inside the range; unpriced runs count as nothing. */
  costTotal(range: UsageRange, now = new Date()): number {
    const start = rangeStart(range, now);
    let cost = 0;
    for (const entry of this.entries()) {
      if (start !== undefined) {
        const at = new Date(entry.at);
        if (Number.isNaN(at.getTime()) || at < start) continue;
      }
      if (typeof entry.cost === "number") cost += entry.cost;
    }
    return cost;
  }

  /**
   * The picture behind the insights page: totals, where the time went, the
   * trend by day, and the breakdown by conversation, model and project. Only
   * what was recorded is reported: runs from before timing and prices were
   * kept count towards tokens and are left out of the rest, and the counts of
   * runs that do carry them are given so the page can say so.
   */
  insights(range: InsightRange, now = new Date()): UsageInsights {
    const since =
      range === "all"
        ? undefined
        : range === "today"
          ? new Date(now.getFullYear(), now.getMonth(), now.getDate())
          : new Date(now.getTime() - RANGE_MS[range]);
    const activityFrom = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    activityFrom.setDate(activityFrom.getDate() - (ACTIVITY_DAYS - 1));

    const totals: UsageInsights["totals"] = {
      runs: 0,
      sessions: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cost: 0,
      pricedRuns: 0,
      timedRuns: 0,
      modelCalls: 0,
      toolCalls: 0,
    };
    const time = { totalMs: 0, waitMs: 0, thinkMs: 0, outputMs: 0, toolMs: 0 };
    let timedOutput = 0;
    // The trend is bucketed by clock hour for the today range, by day otherwise.
    const granularity: UsageInsights["granularity"] = range === "today" ? "hour" : "day";
    const buckets = new Map<string, UsageInsights["trend"][number]>();
    const activity = new Map<string, UsageInsights["activity"][number]>();
    const sessions = new Map<string, UsageInsights["sessions"][number]>();
    const models = new Map<string, UsageInsights["models"][number]>();
    const projects = new Map<string, UsageInsights["projects"][number]>();
    let first: Date | undefined;

    for (const entry of this.entries()) {
      const at = new Date(entry.at);
      if (Number.isNaN(at.getTime()) || at > now) continue;
      const day = dayOf(at);
      if (at >= activityFrom) {
        const cell = activity.get(day) ?? { day, tokens: 0, runs: 0 };
        cell.tokens += tokens(entry.usage);
        cell.runs += 1;
        activity.set(day, cell);
      }
      if (since !== undefined && at < since) continue;
      if (first === undefined || at < first) first = at;

      totals.runs += 1;
      totals.inputTokens += entry.usage.inputTokens;
      totals.outputTokens += entry.usage.outputTokens;
      totals.cachedInputTokens += entry.usage.cachedInputTokens;
      const cost = typeof entry.cost === "number" && entry.cost >= 0 ? entry.cost : undefined;
      if (cost !== undefined) {
        totals.cost += cost;
        totals.pricedRuns += 1;
        if (entry.partial === true) totals.partial = true;
      }
      const timing = entry.timing;
      if (timing !== undefined && typeof timing.totalMs === "number") {
        totals.timedRuns += 1;
        totals.modelCalls += timing.modelCalls;
        totals.toolCalls += timing.toolCalls;
        time.totalMs += timing.totalMs;
        time.waitMs += timing.waitMs;
        time.thinkMs += timing.thinkMs;
        time.outputMs += timing.outputMs;
        time.toolMs += timing.toolMs;
        timedOutput += entry.usage.outputTokens;
      }

      const bucketKey = granularity === "hour" ? hourOf(at) : day;
      const point = buckets.get(bucketKey) ?? {
        at: bucketKey,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cost: 0,
      };
      point.inputTokens += entry.usage.inputTokens;
      point.outputTokens += entry.usage.outputTokens;
      point.cachedInputTokens += entry.usage.cachedInputTokens;
      point.cost += cost ?? 0;
      buckets.set(bucketKey, point);

      if (typeof entry.session === "string") {
        const row = sessions.get(entry.session) ?? {
          id: entry.session,
          lastAt: entry.at,
          runs: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cost: 0,
          pricedRuns: 0,
        };
        row.runs += 1;
        row.inputTokens += entry.usage.inputTokens;
        row.outputTokens += entry.usage.outputTokens;
        row.cachedInputTokens += entry.usage.cachedInputTokens;
        row.cost += cost ?? 0;
        row.pricedRuns += cost === undefined ? 0 : 1;
        if (entry.partial === true) row.partial = true;
        if (entry.at >= row.lastAt) {
          row.lastAt = entry.at;
          if (typeof entry.model === "string") row.model = entry.model;
          if (typeof entry.project === "string") row.project = entry.project;
        }
        sessions.set(entry.session, row);
      }
      const addRow = (
        map: typeof models,
        key: string | undefined,
        part: { usage: Usage } & Charge,
      ) => {
        if (typeof key !== "string") return;
        const row = map.get(key) ?? {
          name: key,
          runs: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cost: 0,
          pricedRuns: 0,
        };
        row.runs += 1;
        row.inputTokens += part.usage.inputTokens;
        row.outputTokens += part.usage.outputTokens;
        row.cachedInputTokens += part.usage.cachedInputTokens;
        row.cost += part.cost ?? 0;
        row.pricedRuns += part.cost === undefined ? 0 : 1;
        if (part.partial === true) row.partial = true;
        map.set(key, row);
      };
      addRow(projects, entry.project, entry);
      if (entry.byModel !== undefined) {
        for (const part of entry.byModel) addRow(models, part.model, part);
      } else {
        addRow(models, entry.model, entry);
      }
    }
    totals.sessions = sessions.size;

    // Days without a run are part of the trend too: a gap is a fact.
    const from = since ?? first ?? now;
    const empty = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cost: 0 };
    const writing = time.thinkMs + time.outputMs;
    const byTokens = <T extends { inputTokens: number; outputTokens: number }>(a: T, b: T) =>
      tokens(b) - tokens(a);
    return {
      range,
      ...(this.incomplete ? { incomplete: true } : {}),
      totals,
      time: {
        ...time,
        otherMs: Math.max(
          0,
          time.totalMs - time.waitMs - time.thinkMs - time.outputMs - time.toolMs,
        ),
      },
      ...(writing > 0 ? { outputPerSecond: timedOutput / (writing / 1000) } : {}),
      granularity,
      trend: (granularity === "hour"
        ? hoursBetween(from, now)
        : daysBetween(from, now).slice(-MAX_DAYS)
      ).map((at) => buckets.get(at) ?? { at, ...empty }),
      activity: daysBetween(activityFrom, now).map(
        (day) => activity.get(day) ?? { day, tokens: 0, runs: 0 },
      ),
      sessions: [...sessions.values()]
        .sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1))
        .slice(0, MAX_SESSIONS),
      models: [...models.values()].sort(byTokens),
      projects: [...projects.values()].sort(byTokens),
    };
  }

  private entries(): Entry[] {
    this.#flush();
    return [...this.#ledger(), ...this.#pending.values()];
  }

  /** The ledger's entries, parsed once and then served from memory while the file is exactly what it was. */
  #ledger(): Entry[] {
    let size: number | undefined;
    try {
      size = statSync(this.file).size;
    } catch {
      size = undefined;
    }
    if (this.#cache !== undefined && size === this.#cache.size) return this.#cache.entries;
    const parsed = this.#readLedger();
    if (parsed === undefined) {
      this.#cache = undefined;
      return [];
    }
    // Stat after the read: the recovery path may have appended a repair
    // suffix, and the cache key must be the size of what is actually there.
    try {
      size = statSync(this.file).size;
    } catch {
      size = undefined;
    }
    this.#cache = { size: size ?? 0, entries: parsed };
    return parsed;
  }

  #readLedger(recover = false): Entry[] | undefined {
    let content: string;
    try {
      let bytes = readOptional(this.file);
      if (recover && bytes?.length && bytes.at(-1) !== 10) {
        // A torn append can end mid-character. Match its exact bytes before decoding.
        const tail = bytes.subarray(bytes.lastIndexOf("\n") + 1);
        const matches = [...this.#pending.values()]
          .map((row) => Buffer.from(`${JSON.stringify(row)}\n`))
          .filter((line) => line.subarray(0, tail.length).equals(tail));
        const suffix =
          matches.length === 1 && matches[0] ? matches[0].subarray(tail.length) : Buffer.from("\n");
        appendFileSync(this.file, suffix, { flush: true });
        bytes = Buffer.concat([bytes, suffix]);
      }
      content = bytes?.toString("utf8") ?? "";
      this.#atBoundary = content === "" || content.endsWith("\n");
    } catch {
      this.#invalid = true;
      return undefined;
    }
    const out: Entry[] = [];
    const ids = new Set<string>();
    const index = new BudgetIndex();
    this.#invalid = false;
    this.#cache = undefined;
    for (const line of content.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const raw = JSON.parse(line) as Entry;
        if (typeof raw.at !== "string" || !validCharge(raw)) {
          this.#invalid = true;
          continue;
        }
        if (typeof raw.runId === "string") {
          if (ids.has(raw.runId)) continue;
          ids.add(raw.runId);
          if (this.#pending.delete(raw.runId)) this.#dirty = true;
        }
        if (
          raw.byModel !== undefined &&
          (!Array.isArray(raw.byModel) ||
            raw.byModel.length === 0 ||
            !raw.byModel.every((part) => typeof part?.model === "string" && validCharge(part)))
        ) {
          delete raw.byModel;
        }
        out.push(raw);
        if (Number.isFinite(Date.parse(raw.at))) index.add(raw);
        else this.#invalid = true;
      } catch {
        this.#invalid = true;
      }
    }
    this.#budget = index;
    return out;
  }
}
