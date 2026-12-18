import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DEFAULT_VERIFY,
  normalizeVerifySettings,
  type VerifySettings,
} from "@kaelvik/agent-runtime";
import { t } from "./i18n.js";

/**
 * How the person wants the agent's edits checked, kept in the app's data
 * folder beside `hooks.json` — never in the project, which the agent can
 * write. Nothing in it is secret, so it is plain JSON.
 */
export class VerifyStore {
  #value: VerifySettings | undefined;
  constructor(private readonly file: string) {}

  async get(): Promise<VerifySettings> {
    if (this.#value !== undefined) return this.#value;
    try {
      this.#value = normalizeVerifySettings(JSON.parse(await readFile(this.file, "utf8")));
    } catch {
      this.#value = { ...DEFAULT_VERIFY };
    }
    return this.#value;
  }

  /** Changes what is given and keeps the rest. Resolves to a sentence saying what is wrong, or undefined. */
  async save(raw: unknown): Promise<string | undefined> {
    if (typeof raw !== "object" || raw === null) return t("main.verify.incomplete");
    const given = raw as Record<string, unknown>;
    if (given.commands !== undefined) {
      if (!Array.isArray(given.commands) || given.commands.length > 8) return t("main.verify.max");
      if (given.commands.some((command) => typeof command !== "string" || command.length > 1000)) {
        return t("main.verify.tooLong");
      }
    }
    const current = await this.get();
    const next = normalizeVerifySettings(raw, current);
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(`${this.file}.tmp`, JSON.stringify(next, null, 2));
    await rename(`${this.file}.tmp`, this.file);
    this.#value = next;
    return undefined;
  }
}
