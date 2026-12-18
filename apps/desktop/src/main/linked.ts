import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Extra directories the person linked to a project so its conversations can
 * also reach them (ADR 0091). Kept in the app's data directory, keyed by the
 * project path: never in the project, which the agent can write, and never
 * touched by it either — the list is the person's word about how far the file
 * tools reach, handed to each security core as it starts.
 */
export class LinkedDirs {
  readonly #file: string;
  #stored: Record<string, string[]> | undefined;

  constructor(file: string) {
    this.#file = file;
  }

  #read(): Record<string, string[]> {
    if (this.#stored === undefined) {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(this.#file, "utf8"));
      } catch {
        raw = undefined;
      }
      const stored: Record<string, string[]> = {};
      for (const [project, dirs] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
        if (!Array.isArray(dirs)) continue;
        const clean = dirs.filter(
          (dir): dir is string => typeof dir === "string" && dir.trim() !== "",
        );
        if (clean.length > 0) stored[project] = clean;
      }
      this.#stored = stored;
    }
    return this.#stored;
  }

  /** The directories linked to `project`, in the order the person added them. */
  of(project: string): string[] {
    return [...(this.#read()[project] ?? [])];
  }

  /** Every linked directory across every project, de-duplicated. */
  all(): string[] {
    const seen = new Set<string>();
    const dirs: string[] = [];
    for (const list of Object.values(this.#read())) {
      for (const dir of list) {
        const key = resolve(dir);
        if (seen.has(key)) continue;
        seen.add(key);
        dirs.push(dir);
      }
    }
    return dirs;
  }

  /** Adds `dir` to `project`'s links. `dir` must differ from the project itself. */
  add(project: string, dir: string): string[] {
    const stored = this.#read();
    const wanted = resolve(dir);
    if (wanted === resolve(project)) return this.of(project);
    const known = stored[project] ?? [];
    if (!known.some((dir) => resolve(dir) === wanted)) known.push(dir);
    stored[project] = known;
    this.#write();
    return [...known];
  }

  /** Removes `dir` from `project`'s links; the entry goes when the last one does. */
  remove(project: string, dir: string): string[] {
    const stored = this.#read();
    const wanted = resolve(dir);
    const kept = (stored[project] ?? []).filter((dir) => resolve(dir) !== wanted);
    if (kept.length === 0) delete stored[project];
    else stored[project] = kept;
    this.#write();
    return kept;
  }

  #write(): void {
    try {
      writeFileSync(this.#file, JSON.stringify(this.#stored, null, 2), "utf8");
    } catch {
      // A store that cannot save fails closed: the core never saw the dir.
    }
  }
}
