import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { SUBAGENT_DEFAULT_MAX, SUBAGENT_MAX, subagentLimit } from "@kaelvik/agent-runtime";

/** How writable subagents are offered: the person's choice, kept beside the other plain settings. */
export interface SubagentPrefs {
  /** Offer `delegate` (writable subagents in worktrees of their own). Read-only `explore` is always offered. */
  writable: boolean;
  /** Most writable subagents working at once. */
  max: number;
}

/**
 * Three at once by default: each subagent is a model conversation, a security
 * core and a worktree, and now also runs the project's checks, so more at once
 * multiplies model requests (rate limits), CPU and disk; the person can raise
 * it to `SUBAGENT_MAX` in settings or with KAELVIK_SUBAGENTS_MAX.
 */
export const SUBAGENT_DEFAULTS: SubagentPrefs = { writable: true, max: SUBAGENT_DEFAULT_MAX };
export { SUBAGENT_MAX, subagentLimit };

export class SubagentPrefsStore {
  #prefs: SubagentPrefs = { ...SUBAGENT_DEFAULTS };
  constructor(private readonly file: string) {}

  get value(): SubagentPrefs {
    return { ...this.#prefs };
  }

  async load(): Promise<SubagentPrefs> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as Partial<SubagentPrefs>;
      this.#prefs = {
        writable: parsed.writable !== false,
        max: subagentLimit(parsed.max),
      };
    } catch {
      this.#prefs = { ...SUBAGENT_DEFAULTS };
    }
    return this.value;
  }

  async save(input: Partial<SubagentPrefs>): Promise<SubagentPrefs> {
    this.#prefs = {
      writable: typeof input.writable === "boolean" ? input.writable : this.#prefs.writable,
      max: input.max === undefined ? this.#prefs.max : subagentLimit(input.max, this.#prefs.max),
    };
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(`${this.file}.tmp`, JSON.stringify(this.#prefs, null, 2));
    await rename(`${this.file}.tmp`, this.file);
    return this.value;
  }
}
