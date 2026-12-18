import { readFile, writeFile } from "node:fs/promises";
import {
  type PermissionRule,
  type ProtectedPath,
  parsePermissionRules,
  parseProtectedPaths,
} from "@kaelvik/protocol";

/** One layer the person edits: rules and protected paths. */
export interface PermissionLayer {
  rules: PermissionRule[];
  protected: ProtectedPath[];
}

/** What `permissions.json` holds: the person's own layer, and one per project directory. */
interface Stored {
  user: PermissionLayer;
  projects: Record<string, PermissionLayer>;
}

const empty = (): PermissionLayer => ({ rules: [], protected: [] });

/** Takes only what is well-formed from a layer read from disk or handed over by the window. */
export function cleanLayer(value: unknown): PermissionLayer | string {
  const layer = (value ?? {}) as { rules?: unknown; protected?: unknown };
  const rules = parsePermissionRules(layer.rules ?? []);
  if (typeof rules === "string") return rules;
  const paths = parseProtectedPaths(layer.protected ?? []);
  if (typeof paths === "string") return paths;
  return { rules, protected: paths };
}

/**
 * The project's and the person's permission rules, kept in the app's data
 * directory: never in the project, which the agent can write. The rules the
 * person chose "always allow" for on a confirmation card are project rules
 * with the note {@link REMEMBERED}, so they can be seen and taken back.
 */
export class PermissionStore {
  readonly #file: string;
  readonly #legacy: string | undefined;
  #stored: Stored = { user: empty(), projects: {} };
  #loaded = false;

  /** `legacy` is the old `approvals.json` of tool names remembered per workspace; it is read once. */
  constructor(file: string, legacy?: string) {
    this.#file = file;
    this.#legacy = legacy;
  }

  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.#file, "utf8"));
    } catch {
      raw = undefined;
    }
    if (raw !== undefined) {
      const given = raw as { user?: unknown; projects?: unknown };
      const user = cleanLayer(given.user);
      this.#stored.user = typeof user === "string" ? empty() : user;
      for (const [path, layer] of Object.entries(
        (given.projects ?? {}) as Record<string, unknown>,
      )) {
        const clean = cleanLayer(layer);
        if (typeof clean !== "string") this.#stored.projects[path] = clean;
      }
      return;
    }
    // First run with rules: what "always allow" used to remember becomes visible, revocable rules.
    if (this.#legacy === undefined) return;
    try {
      const old = JSON.parse(await readFile(this.#legacy, "utf8")) as Record<string, unknown>;
      for (const [path, tools] of Object.entries(old)) {
        if (!Array.isArray(tools)) continue;
        const rules = tools
          .filter((tool): tool is string => typeof tool === "string" && /^[\w*-]{1,64}$/.test(tool))
          .map((tool) => ({
            effect: "allow" as const,
            kind: "tool" as const,
            pattern: tool,
            note: REMEMBERED,
          }));
        if (rules.length > 0) this.#stored.projects[path] = { rules, protected: [] };
      }
      await this.#save();
    } catch {
      // Nothing remembered before.
    }
  }

  user(): PermissionLayer {
    return structuredClone(this.#stored.user);
  }

  project(path: string): PermissionLayer {
    return structuredClone(this.#stored.projects[path] ?? empty());
  }

  /** What the core of a conversation in `path` is handed. */
  layers(path: string): { project: PermissionLayer; user: PermissionLayer } {
    return { project: this.project(path), user: this.user() };
  }

  /** Replaces a layer. Resolves to a sentence saying what is wrong, or undefined once saved. */
  async set(scope: "user" | { project: string }, value: unknown): Promise<string | undefined> {
    const clean = cleanLayer(value);
    if (typeof clean === "string") return clean;
    if (scope === "user") this.#stored.user = clean;
    else this.#stored.projects[scope.project] = clean;
    await this.#save();
    return undefined;
  }

  /** Adds the rule chosen with "always allow" to the project's layer, once. */
  async remember(
    path: string,
    rule: Pick<PermissionRule, "effect" | "kind" | "pattern">,
  ): Promise<void> {
    if (rule.effect !== "allow") return;
    const layer = this.#stored.projects[path] ?? empty();
    if (
      !layer.rules.some(
        (known) =>
          known.kind === rule.kind && known.pattern === rule.pattern && known.effect === "allow",
      )
    ) {
      layer.rules.push({
        effect: "allow",
        kind: rule.kind,
        pattern: rule.pattern,
        note: REMEMBERED,
      });
    }
    this.#stored.projects[path] = layer;
    await this.#save();
  }

  async #save(): Promise<void> {
    await writeFile(this.#file, JSON.stringify(this.#stored, null, 2), "utf8").catch(
      () => undefined,
    );
  }
}

/** The note on rules made by choosing "always allow" on a confirmation card. */
export const REMEMBERED = "在确认卡片上选择了「总是允许」";
