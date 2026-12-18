/**
 * Five-field cron in the local time of whoever evaluates it (ADR 0013):
 * minute, hour, day-of-month, month, day-of-week. Fields support `*`, `*​/n`,
 * single values, ranges and comma lists. When day-of-month and day-of-week
 * are both restricted, a day matches when either does — the standard cron
 * rule.
 */

export interface Schedule {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  daysOfMonth: ReadonlySet<number>;
  months: ReadonlySet<number>;
  daysOfWeek: ReadonlySet<number>;
  /** Whether the two day fields were anything but `*` — either matching is enough only then. */
  monthDayRestricted: boolean;
  weekDayRestricted: boolean;
}

function field(text: string, min: number, max: number): ReadonlySet<number> | undefined {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const piece = part.trim();
    if (piece === "") return undefined;
    const step = piece.match(/^(.+)\/(\d+)$/);
    const stride = step === null ? 1 : Number(step[2]);
    if (!Number.isInteger(stride) || stride < 1) return undefined;
    const base = (step === null ? piece : (step[1] ?? "")).trim();
    let lo: number;
    let hi: number;
    if (base === "*") {
      lo = min;
      hi = max;
    } else {
      const range = base.match(/^(\d+)-(\d+)$/);
      if (range !== null) {
        lo = Number(range[1]);
        hi = Number(range[2]);
      } else if (/^\d+$/.test(base)) {
        lo = Number(base);
        hi = step === null ? lo : max;
      } else {
        return undefined;
      }
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
      return undefined;
    }
    for (let value = lo; value <= hi; value += stride) values.add(value);
  }
  return values.size === 0 ? undefined : values;
}

/** Parses one cron expression, or undefined when it is not valid. */
export function parse(text: string): Schedule | undefined {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const minutes = field(parts[0] ?? "", 0, 59);
  const hours = field(parts[1] ?? "", 0, 23);
  const daysOfMonth = field(parts[2] ?? "", 1, 31);
  const months = field(parts[3] ?? "", 1, 12);
  const daysOfWeek = field(parts[4] ?? "", 0, 7);
  if (
    minutes === undefined ||
    hours === undefined ||
    daysOfMonth === undefined ||
    months === undefined ||
    daysOfWeek === undefined
  ) {
    return undefined;
  }
  // Both notations of Sunday are the same day.
  const week = new Set<number>();
  for (const day of daysOfWeek) week.add(day === 7 ? 0 : day);
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek: week,
    monthDayRestricted: (parts[2] ?? "").trim() !== "*",
    weekDayRestricted: (parts[4] ?? "").trim() !== "*",
  };
}

function matches(schedule: Schedule, at: Date): boolean {
  if (!schedule.months.has(at.getMonth() + 1)) return false;
  if (!schedule.hours.has(at.getHours())) return false;
  if (!schedule.minutes.has(at.getMinutes())) return false;
  const monthDay = schedule.daysOfMonth.has(at.getDate());
  const weekDay = schedule.daysOfWeek.has(at.getDay());
  if (schedule.monthDayRestricted && schedule.weekDayRestricted) return monthDay || weekDay;
  return monthDay && weekDay;
}

/**
 * The first minute after `from` the schedule fires, or undefined when there is
 * none within four years — impossible combinations such as February 30th
 * must surface at creation, not sit in the table forever.
 */
export function nextAfter(schedule: Schedule, from: Date): Date | undefined {
  // Minute precision: the search starts at the next whole minute.
  const at = new Date(Math.floor(from.getTime() / 60_000) * 60_000 + 60_000);
  const end = at.getTime() + 4 * 366 * 24 * 3_600_000;
  while (at.getTime() < end) {
    if (!schedule.months.has(at.getMonth() + 1)) {
      // Jump to the first of the next month at midnight.
      at.setDate(1);
      at.setMonth(at.getMonth() + 1);
      at.setHours(0, 0, 0, 0);
      continue;
    }
    const monthDay = schedule.daysOfMonth.has(at.getDate());
    const weekDay = schedule.daysOfWeek.has(at.getDay());
    const dayMatches =
      schedule.monthDayRestricted && schedule.weekDayRestricted
        ? monthDay || weekDay
        : monthDay && weekDay;
    if (!dayMatches) {
      at.setDate(at.getDate() + 1);
      at.setHours(0, 0, 0, 0);
      continue;
    }
    if (!schedule.hours.has(at.getHours())) {
      at.setHours(at.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!schedule.minutes.has(at.getMinutes())) {
      at.setMinutes(at.getMinutes() + 1, 0, 0);
      continue;
    }
    if (matches(schedule, at)) return new Date(at.getTime());
    at.setMinutes(at.getMinutes() + 1, 0, 0);
  }
  return undefined;
}
