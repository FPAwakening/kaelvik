import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";

export interface Visit {
  url: string;
  title: string;
  at: number;
}

const MAX_VISITS = 24;

function file(project: string): string {
  const key = createHash("sha256").update(project).digest("hex").slice(0, 32);
  return join(app.getPath("userData"), `browser-history-${key}.json`);
}

export function listVisits(project: string): Visit[] {
  try {
    const raw = readFileSync(file(project), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is Visit =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as Visit).url === "string" &&
          typeof (item as Visit).title === "string" &&
          typeof (item as Visit).at === "number",
      )
      .slice(0, MAX_VISITS);
  } catch {
    return [];
  }
}

/** A page landed: remember it at the top, and take a better title when one arrives. */
export function recordVisit(project: string, address: string, title: string): void {
  try {
    const parsed = new URL(address);
    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return;
    // Query strings, fragments and titles derived from them may contain credentials.
    parsed.search = "";
    parsed.hash = "";
    const url = parsed.href;
    const visits = listVisits(project).filter((item) => item.url !== url);
    const visit = { url, title: address === url ? title : "", at: Date.now() };
    const kept = [visit, ...visits].slice(0, MAX_VISITS);
    writeFileSync(file(project), `${JSON.stringify(kept, null, 1)}\n`, "utf8");
  } catch {
    // A full or read-only disk must not break the browser.
  }
}
