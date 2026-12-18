/** A cron expression read back as the cadence a person would say, when it is one of the simple shapes. */
export type Cadence =
  | { kind: "hourly"; minute: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekdays"; hour: number; minute: number }
  | { kind: "weekly"; weekday: number; hour: number; minute: number }
  | { kind: "custom" };

const whole = (field: string | undefined, max: number): number | undefined => {
  if (field === undefined || !/^\d{1,2}$/.test(field)) return undefined;
  const value = Number(field);
  return value <= max ? value : undefined;
};

/** The cadence a five-field cron stands for; anything beyond the simple shapes is "custom" and shown as written. */
export function cadenceOf(cron: string): Cadence {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return { kind: "custom" };
  const [min, hr, dom, mon, dow] = fields;
  const minute = whole(min, 59);
  if (minute === undefined || dom !== "*" || mon !== "*") return { kind: "custom" };
  if (hr === "*") return dow === "*" ? { kind: "hourly", minute } : { kind: "custom" };
  const hour = whole(hr, 23);
  if (hour === undefined) return { kind: "custom" };
  if (dow === "*") return { kind: "daily", hour, minute };
  if (dow === "1-5") return { kind: "weekdays", hour, minute };
  const weekday = whole(dow, 7);
  return weekday === undefined
    ? { kind: "custom" }
    : { kind: "weekly", weekday: weekday % 7, hour, minute };
}

/** `9:5` as `09:05`. */
export function clock(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}
