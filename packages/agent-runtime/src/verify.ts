import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type {
  ToolCall,
  ToolMessage,
  ToolOutcome,
  Verifier,
  VerifyCommandResult,
  VerifyProgress,
  VerifyReport,
  VerifyVerdict,
} from "@kaelvik/engine";
import { rt } from "./text.js";

/** How the person wants the agent's work checked once it says it is done. */
export interface VerifySettings {
  /** Run checks automatically after the agent's edits. */
  enabled: boolean;
  /** How many times a failure goes back to the model before the agent stops and reports. */
  maxRounds: number;
  /** The most one command may run, in seconds. */
  timeoutSeconds: number;
  /**
   * Verification commands run without a confirmation card — but only where the
   * security core says the command is confined and no ask rule covers it, and
   * never for commands the project file names (the agent can write that file).
   */
  preapprove: boolean;
  /** "affected" narrows checks to the packages and tests the changes touch; "all" runs them whole. */
  scope: "affected" | "all";
  /** Commands to run instead of the ones found in the project; `{files}` stands for the changed files. */
  commands: string[];
}

export const DEFAULT_VERIFY: VerifySettings = {
  enabled: true,
  maxRounds: 3,
  timeoutSeconds: 600,
  preapprove: true,
  scope: "affected",
  commands: [],
};

/** The project's own say, kept in the repository. The agent can edit it, so it never widens approval. */
export const PROJECT_VERIFY_FILE = ".kaelvik/verify.json";

export interface ProjectVerify {
  enabled?: boolean;
  maxRounds?: number;
  timeoutSeconds?: number;
  scope?: "affected" | "all";
  commands?: string[];
}

const MAX_ROUNDS = 10;
const MAX_TIMEOUT = 3600;
const MAX_COMMANDS = 8;

const wholeNumber = (value: unknown, min: number, max: number): number | undefined => {
  const n = Math.floor(Number(value));
  return typeof value === "number" && Number.isFinite(n) && n >= min && n <= max ? n : undefined;
};

const commandList = (value: unknown): string[] | undefined =>
  Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item !== "")
        .slice(0, MAX_COMMANDS)
    : undefined;

/** Settings as stored or sent by the settings page, with anything malformed left at its default. */
export function normalizeVerifySettings(
  raw: unknown,
  base: VerifySettings = DEFAULT_VERIFY,
): VerifySettings {
  const given = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    enabled: typeof given.enabled === "boolean" ? given.enabled : base.enabled,
    maxRounds: wholeNumber(given.maxRounds, 0, MAX_ROUNDS) ?? base.maxRounds,
    timeoutSeconds: wholeNumber(given.timeoutSeconds, 5, MAX_TIMEOUT) ?? base.timeoutSeconds,
    preapprove: typeof given.preapprove === "boolean" ? given.preapprove : base.preapprove,
    scope: given.scope === "all" || given.scope === "affected" ? given.scope : base.scope,
    commands: commandList(given.commands) ?? base.commands,
  };
}

/** Reads `.kaelvik/verify.json`; absent or malformed means the project says nothing. */
export function loadProjectVerify(root: string): ProjectVerify | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(root, PROJECT_VERIFY_FILE), "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const given = parsed as Record<string, unknown>;
  const project: ProjectVerify = {};
  if (typeof given.enabled === "boolean") project.enabled = given.enabled;
  const rounds = wholeNumber(given.maxRounds, 0, MAX_ROUNDS);
  if (rounds !== undefined) project.maxRounds = rounds;
  const timeout = wholeNumber(given.timeoutSeconds, 5, MAX_TIMEOUT);
  if (timeout !== undefined) project.timeoutSeconds = timeout;
  if (given.scope === "all" || given.scope === "affected") project.scope = given.scope;
  const commands = commandList(given.commands);
  if (commands !== undefined && commands.length > 0) project.commands = commands;
  return project;
}

/** A command the verifier will run, and where it came from. */
export interface PlannedCommand {
  command: string;
  kind: "test" | "lint" | "typecheck" | "build" | "custom" | "visual";
  source: "settings" | "project" | "detected";
}

/** The files the run's tools changed, as workspace-relative paths with forward slashes. */
export function changedFiles(results: readonly ToolMessage[]): string[] {
  const files = new Set<string>();
  for (const result of results) {
    if (result.isError) continue;
    const details = (result.details ?? {}) as {
      review?: { path?: unknown };
      reviews?: unknown;
      changed?: unknown;
    };
    const reviewed = details.review?.path;
    if (typeof reviewed === "string" && reviewed !== "") files.add(slash(reviewed));
    // Multi-file changes (a language-server edit or a merged subagent) list every write.
    if (Array.isArray(details.reviews)) {
      for (const review of details.reviews) {
        const path = (review as { path?: unknown } | null)?.path;
        if (typeof path === "string" && path !== "") files.add(slash(path));
      }
    }
    if (Array.isArray(details.changed)) {
      for (const change of details.changed) {
        const path = (change as { path?: unknown } | null)?.path;
        if (typeof path === "string" && path !== "") files.add(slash(path));
      }
    }
  }
  return [...files];
}

const slash = (path: string) => path.replaceAll("\\", "/").replace(/^\.\//, "");

type Quote = (path: string) => string;

/**
 * Quotes a path for the shell the checks run in, when it needs it. `sh`
 * expands `$(…)`, backticks and variables inside double quotes, and these
 * paths are names the agent chose, so there they go in single quotes, where
 * nothing is expanded. `cmd` knows only double quotes.
 */
function quoter(platform: NodeJS.Platform): Quote {
  return (path) =>
    /^[\w./@+-]+$/.test(path)
      ? path
      : platform === "win32"
        ? `"${path.replaceAll('"', "")}"`
        : `'${path.replaceAll("'", "'\\''")}'`;
}

interface Files {
  exists(path: string): boolean;
  read(path: string): string | undefined;
}

const DISK: Files = {
  exists: (path) => existsSync(path),
  read: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
};

/** The nearest directory at or above `file`'s, up to the root, that passes `test`. */
function nearest(file: string, test: (dir: string) => boolean): string | undefined {
  let dir = posix.dirname(file);
  for (;;) {
    const rel = dir === "." ? "" : dir;
    if (test(rel)) return rel;
    if (rel === "") return undefined;
    dir = posix.dirname(dir);
  }
}

const at = (root: string, rel: string, name: string) =>
  rel === "" ? join(root, name) : join(root, rel, name);

const JS_CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;
const JS_CONFIG =
  /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|vitest\.config\.[^/]+|jest\.config\.[^/]+)$/;
const PLACEHOLDER = /^\s*echo\s+["']?Error: no test specified/;

type Manager = "pnpm" | "yarn" | "bun" | "npm";

function manager(files: Files, root: string): Manager {
  const declared = files
    .read(join(root, "package.json"))
    ?.match(/"packageManager"\s*:\s*"(\w+)@/)?.[1];
  if (declared === "pnpm" || declared === "yarn" || declared === "bun" || declared === "npm") {
    return declared;
  }
  if (files.exists(join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (files.exists(join(root, "yarn.lock"))) return "yarn";
  if (files.exists(join(root, "bun.lockb")) || files.exists(join(root, "bun.lock"))) return "bun";
  return "npm";
}

function runScript(pm: Manager, dir: string, script: string, quote: Quote): string {
  if (dir === "") return `${pm} run ${script}`;
  const where = quote(dir);
  switch (pm) {
    case "pnpm":
      return `pnpm --dir ${where} run ${script}`;
    case "npm":
      return `npm --prefix ${where} run ${script}`;
    case "yarn":
      return `yarn --cwd ${where} run ${script}`;
    case "bun":
      return `bun --cwd ${where} run ${script}`;
  }
}

function execIn(pm: Manager, dir: string, tool: string, quote: Quote): string {
  const runner = { pnpm: "pnpm exec", npm: "npx --no-install", yarn: "yarn exec", bun: "bunx" }[pm];
  return dir === "" ? `${runner} ${tool}` : `cd ${quote(dir)} && ${runner} ${tool}`;
}

const SCRIPTS: readonly [PlannedCommand["kind"], readonly string[]][] = [
  ["typecheck", ["typecheck", "type-check", "check-types", "tsc"]],
  ["lint", ["lint"]],
  ["test", ["test"]],
];

function planJs(
  files: Files,
  root: string,
  changed: string[],
  scope: VerifySettings["scope"],
  quote: Quote,
) {
  const planned: PlannedCommand[] = [];
  const touched = changed.filter((file) => JS_CODE.test(file) || JS_CONFIG.test(file));
  if (touched.length === 0) return planned;
  const packages = new Map<string, { code: string[]; config: boolean }>();
  for (const file of touched) {
    const dir = nearest(file, (rel) => files.exists(at(root, rel, "package.json")));
    if (dir === undefined) continue;
    const entry = packages.get(dir) ?? { code: [], config: false };
    if (JS_CODE.test(file)) entry.code.push(dir === "" ? file : file.slice(dir.length + 1));
    else entry.config = true;
    packages.set(dir, entry);
  }
  const pm = manager(files, root);
  for (const [dir, entry] of packages) {
    let scripts: Record<string, unknown> = {};
    try {
      const manifest = JSON.parse(files.read(at(root, dir, "package.json")) ?? "{}") as {
        scripts?: Record<string, unknown>;
      };
      scripts = manifest.scripts ?? {};
    } catch {
      continue;
    }
    for (const [kind, names] of SCRIPTS) {
      const name = names.find((candidate) => typeof scripts[candidate] === "string");
      if (name === undefined) continue;
      const body = String(scripts[name]);
      if (kind === "test" && PLACEHOLDER.test(body)) continue;
      const narrow =
        scope === "affected" && kind === "test" && !entry.config && entry.code.length > 0;
      const list = entry.code.map(quote).join(" ");
      if (narrow && /\bvitest\b/.test(body) && !/&&|\|\||;/.test(body)) {
        planned.push({
          command: execIn(pm, dir, `vitest related --run ${list}`, quote),
          kind,
          source: "detected",
        });
      } else if (narrow && /^\s*jest\b/.test(body) && !/&&|\|\||;/.test(body)) {
        planned.push({
          command: execIn(pm, dir, `jest --findRelatedTests ${list} --passWithNoTests`, quote),
          kind,
          source: "detected",
        });
      } else {
        planned.push({ command: runScript(pm, dir, name, quote), kind, source: "detected" });
      }
    }
  }
  return planned;
}

function cargoName(text: string): string | undefined {
  const section = text.split(/^\s*\[/m).find((part) => part.startsWith("package]"));
  return section?.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
}

function planRust(
  files: Files,
  root: string,
  changed: string[],
  scope: VerifySettings["scope"],
  quote: Quote,
) {
  const touched = changed.filter(
    (file) => file.endsWith(".rs") || /(?:^|\/)Cargo\.toml$/.test(file),
  );
  if (touched.length === 0) return [];
  const atRoot = files.exists(join(root, "Cargo.toml"));
  if (scope === "all" && atRoot)
    return [{ command: "cargo test", kind: "test", source: "detected" } as PlannedCommand];
  const commands = new Set<string>();
  for (const file of touched) {
    const dir = nearest(file, (rel) => {
      const text = files.read(at(root, rel, "Cargo.toml"));
      return text !== undefined && cargoName(text) !== undefined;
    });
    if (dir === undefined) {
      if (atRoot) commands.add("cargo test");
      continue;
    }
    const name = cargoName(files.read(at(root, dir, "Cargo.toml")) ?? "") ?? "";
    commands.add(atRoot ? `cargo test -p ${name}` : `cd ${quote(dir)} && cargo test`);
  }
  return [...commands].map(
    (command): PlannedCommand => ({ command, kind: "test", source: "detected" }),
  );
}

function hasPytest(files: Files, root: string): boolean {
  if (files.exists(join(root, "pytest.ini")) || files.exists(join(root, "conftest.py")))
    return true;
  if (files.read(join(root, "pyproject.toml"))?.includes("[tool.pytest") === true) return true;
  if (files.read(join(root, "setup.cfg"))?.includes("[tool:pytest]") === true) return true;
  if (files.read(join(root, "tox.ini"))?.includes("[pytest]") === true) return true;
  return files.exists(join(root, "tests")) && files.exists(join(root, "pyproject.toml"));
}

function planPython(
  files: Files,
  root: string,
  changed: string[],
  scope: VerifySettings["scope"],
  python: string,
  quote: Quote,
) {
  const touched = changed.filter((file) => file.endsWith(".py"));
  if (touched.length === 0 || !hasPytest(files, root)) return [];
  const all: PlannedCommand = {
    command: `${python} -m pytest -q -x`,
    kind: "test",
    source: "detected",
  };
  if (scope === "all") return [all];
  const tests = new Set<string>();
  for (const file of touched) {
    const base = posix.basename(file);
    if (/^test_.*\.py$|_test\.py$/.test(base)) {
      tests.add(file);
      continue;
    }
    const stem = base.replace(/\.py$/, "");
    const dir = posix.dirname(file);
    const candidates = [
      `tests/test_${stem}.py`,
      `test/test_${stem}.py`,
      posix.join(dir, `test_${stem}.py`),
      posix.join(dir, "tests", `test_${stem}.py`),
      posix.join(dir, `${stem}_test.py`),
    ];
    const found = candidates.find((candidate) => files.exists(join(root, candidate)));
    // A change with no test of its own could break anything: run the whole suite.
    if (found === undefined) return [all];
    tests.add(found);
  }
  return [{ ...all, command: `${all.command} ${[...tests].map(quote).join(" ")}` }];
}

function planGo(
  files: Files,
  root: string,
  changed: string[],
  scope: VerifySettings["scope"],
  quote: Quote,
) {
  const touched = changed.filter(
    (file) => file.endsWith(".go") || /(?:^|\/)go\.(?:mod|sum)$/.test(file),
  );
  if (touched.length === 0) return [];
  const modules = new Map<string, Set<string>>();
  for (const file of touched) {
    const mod = nearest(file, (rel) => files.exists(at(root, rel, "go.mod")));
    if (mod === undefined) continue;
    const packages = modules.get(mod) ?? new Set<string>();
    const dir = posix.dirname(mod === "" ? file : file.slice(mod.length + 1));
    packages.add(
      scope === "all" || !file.endsWith(".go") ? "./..." : dir === "." ? "." : `./${dir}`,
    );
    modules.set(mod, packages);
  }
  return [...modules].map(([mod, packages]): PlannedCommand => {
    const list = packages.has("./...") ? "./..." : [...packages].map(quote).join(" ");
    return {
      command: mod === "" ? `go test ${list}` : `cd ${quote(mod)} && go test ${list}`,
      kind: "test",
      source: "detected",
    };
  });
}

function planMake(files: Files, root: string): PlannedCommand[] {
  const text = ["Makefile", "makefile", "GNUmakefile"]
    .map((name) => files.read(join(root, name)))
    .find((found) => found !== undefined);
  if (text === undefined) return [];
  for (const target of ["test", "check"]) {
    if (new RegExp(`^${target}\\s*:`, "m").test(text)) {
      return [{ command: `make ${target}`, kind: "test", source: "detected" }];
    }
  }
  return [];
}

/**
 * Which commands check `changed`: the person's own list, else the project's,
 * else what the project's manifests say (package scripts, Cargo, pytest, Go,
 * a Makefile's `test` target). Empty when nothing applies to the changes.
 */
export function planVerification(
  root: string,
  changed: readonly string[],
  settings: VerifySettings,
  project?: ProjectVerify,
  options: { files?: Files; platform?: NodeJS.Platform; visual?: boolean } = {},
): PlannedCommand[] {
  const files = options.files ?? DISK;
  const platform = options.platform ?? process.platform;
  const quote = quoter(platform);
  const list = changed.map(slash).filter((file) => file !== "" && !file.startsWith("../"));
  if (list.length === 0) return [];
  const explicit = (commands: readonly string[], source: PlannedCommand["source"]) =>
    commands.slice(0, MAX_COMMANDS).map(
      (command): PlannedCommand =>
        VISUAL_COMMAND.test(command)
          ? { command, kind: "visual", source }
          : {
              command: command.replaceAll("{files}", list.map(quote).join(" ")),
              kind: "custom",
              source,
            },
    );
  if (settings.commands.length > 0) return explicit(settings.commands, "settings");
  if (project?.commands !== undefined && project.commands.length > 0) {
    return explicit(project.commands, "project");
  }
  const scope = project?.scope ?? settings.scope;
  const python = platform === "win32" ? "python" : "python3";
  const planned = [
    ...planJs(files, root, list, scope, quote),
    ...planRust(files, root, list, scope, quote),
    ...planPython(files, root, list, scope, python, quote),
    ...planGo(files, root, list, scope, quote),
  ];
  const found = planned.length > 0 ? planned : planMake(files, root);
  // Visual checks the project describes run when what changed can change how pages look.
  if (options.visual === true && list.some((file) => VISUAL_SOURCE.test(file))) {
    found.push({ command: "visual", kind: "visual", source: "detected" });
  }
  const unique = new Map(found.map((item) => [item.command, item]));
  return [...unique.values()].slice(0, MAX_COMMANDS);
}

/** `visual` or `visual:home,about` in a command list: the project's visual checks, run by the host. */
export const VISUAL_COMMAND = /^visual(?::[A-Za-z0-9._,-]+)?$/;

/** Files whose change can change how a page looks. */
const VISUAL_SOURCE =
  /\.(?:css|scss|sass|less|styl|html?|[cm]?[jt]sx?|vue|svelte|astro|svg|png|jpe?g|gif|webp|avif|woff2?|ttf|otf)$|(?:^|\/)\.kaelvik\/visual\.json$/i;

/** The host's visual checks, as the verifier uses them (see `VisualChecker`). */
export interface VisualVerifier {
  /** Whether the project describes visual checks the verification should add by itself. */
  configured(): boolean;
  verify(
    names: string[] | undefined,
    changedConfig: boolean,
    signal: AbortSignal,
  ): Promise<{ status: "passed" | "failed" | "blocked"; output: string }>;
  /** Stops a development server the checks started. */
  stopServer(): Promise<void>;
}

/** What the core's `shell_run` said: how it ended and what it printed. */
export function parseShellOutput(content: string): {
  exitCode?: number;
  timedOut: boolean;
  body: string;
} {
  const [first = "", ...rest] = content.split("\n");
  const code = first.match(/^exit code (-?\d+)/);
  if (code !== null) return { exitCode: Number(code[1]), timedOut: false, body: rest.join("\n") };
  if (/^timed out after/.test(first)) return { timedOut: true, body: content };
  return { timedOut: false, body: content };
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");
const NOTEWORTHY =
  /error|fail|panicked|assert|expected|received|exception|traceback|✗|✕|×|not ok|TS\d{4}|warning: unused|^\s*at .+:\d+|:\d+:\d+/i;

/**
 * Shortens a command's output to what explains a failure: the lines that
 * mention errors, with a little context, and the end, where most tools put
 * their summary. Never longer than `limit` characters.
 */
export function condense(output: string, limit = 3000): string {
  const text = output.replace(ANSI, "").replace(/\r\n?/g, "\n").trim();
  if (text.length <= limit) return text;
  const lines = text.split("\n");
  const keep = new Set<number>();
  lines.forEach((line, index) => {
    if (NOTEWORTHY.test(line)) {
      for (
        let near = Math.max(0, index - 2);
        near <= Math.min(lines.length - 1, index + 2);
        near++
      ) {
        keep.add(near);
      }
    }
  });
  const tail: string[] = [];
  let tailSize = 0;
  for (let index = lines.length - 1; index >= 0 && tailSize < limit * 0.35; index--) {
    tail.unshift(lines[index] ?? "");
    tailSize += (lines[index]?.length ?? 0) + 1;
    keep.delete(index);
  }
  const head: string[] = [];
  let size = 0;
  let last = -2;
  for (const index of [...keep].sort((a, b) => a - b)) {
    const line = (lines[index] ?? "").slice(0, 400);
    if (size + line.length > limit * 0.6) break;
    if (index !== last + 1) head.push("…");
    head.push(line);
    size += line.length + 1;
    last = index;
  }
  const joined = [...head, "…", ...tail].join("\n");
  return joined.length <= limit ? joined : `…${joined.slice(-limit + 1)}`;
}

/** Runs one command the way the agent's own commands run: through the security core. */
export interface VerifyRunner {
  invoke(
    call: ToolCall,
    signal: AbortSignal,
    options?: { preapproved?: boolean; verification?: boolean },
  ): Promise<ToolOutcome>;
}

export interface VerifierOptions {
  root: string;
  runner: VerifyRunner;
  settings: VerifySettings;
  /** What `.kaelvik/verify.json` said when the run began. */
  project?: ProjectVerify;
  /** Puts each round's outcome on the audit record. */
  record?: (command: string, decision: string, detail: string) => void;
  now?: () => number;
  platform?: NodeJS.Platform;
  files?: Files;
  /** Visual regression checks through the agent's browser; without it a `visual` command cannot run. */
  visual?: VisualVerifier;
}

/** The settings that apply to one run: the person's, narrowed by the project's. */
export function effectiveVerify(settings: VerifySettings, project?: ProjectVerify): VerifySettings {
  return {
    ...settings,
    enabled: settings.enabled && project?.enabled !== false,
    maxRounds: Math.min(settings.maxRounds, project?.maxRounds ?? settings.maxRounds),
    timeoutSeconds: project?.timeoutSeconds ?? settings.timeoutSeconds,
    scope: project?.scope ?? settings.scope,
  };
}

const DISPLAY_LIMIT = 4000;
const FEEDBACK_LIMIT = 3000;

/**
 * The verifier a host gives `runAgent`. It keeps what the run has changed so
 * far, so a fix in one file is checked together with the change that broke
 * the tests in another.
 */
export function createVerifier(options: VerifierOptions): Verifier {
  const settings = effectiveVerify(options.settings, options.project);
  const now = options.now ?? Date.now;
  const touched = new Set<string>();
  let last: VerifyReport | undefined;
  return {
    maxRounds: settings.maxRounds,
    async *check({ round, results, signal }): AsyncGenerator<VerifyProgress, VerifyVerdict, void> {
      if (!settings.enabled) return { status: "skipped" };
      // Any change since the last check counts, the same file edited again included.
      const fresh = changedFiles(results);
      for (const file of fresh) touched.add(file);
      if (fresh.length === 0) {
        if (last?.status !== "failed") return { status: "skipped" };
        // Told about a failure, the model ended without changing anything more.
        const report: VerifyReport = {
          ...last,
          round,
          final: true,
          note: rt("rt.verify.noMoreChanges"),
        };
        last = report;
        options.record?.("verify", "failed", `round ${round}: no further changes`);
        return { status: "checked", report };
      }
      const planned = planVerification(options.root, [...touched], settings, options.project, {
        ...(options.files === undefined ? {} : { files: options.files }),
        ...(options.platform === undefined ? {} : { platform: options.platform }),
        visual: options.visual?.configured() === true,
      });
      if (planned.length === 0) return { status: "skipped" };
      yield { phase: "start", commands: planned.map((item) => item.command) };
      const commands: VerifyCommandResult[] = [];
      for (const [index, item] of planned.entries()) {
        if (signal.aborted) break;
        yield { phase: "command_start", command: item.command, index, total: planned.length };
        const started = now();
        if (item.kind === "visual") {
          const result = await runVisual(item, options.visual, touched, signal).then((ran) => ({
            ...ran,
            ms: now() - started,
          }));
          commands.push(result);
          options.record?.(item.command, result.status, `round ${round}, ${result.ms} ms`);
          yield { phase: "command_end", result, index, total: planned.length };
          if (result.status === "blocked") break;
          continue;
        }
        const outcome = await options.runner
          .invoke(
            {
              id: `verify-${round}-${index}`,
              name: "shell_run",
              arguments: { command: item.command, timeout_seconds: settings.timeoutSeconds },
            },
            signal,
            { preapproved: settings.preapprove && item.source !== "project", verification: true },
          )
          .catch((error: unknown) => ({
            content: error instanceof Error ? error.message : String(error),
            isError: true,
          }));
        const parsed = parseShellOutput(outcome.content);
        const result: VerifyCommandResult = {
          command: item.command,
          kind: item.kind,
          status: outcome.isError
            ? "blocked"
            : parsed.timedOut
              ? "timeout"
              : parsed.exitCode === 0
                ? "passed"
                : "failed",
          ...(parsed.exitCode === undefined ? {} : { exitCode: parsed.exitCode }),
          ms: now() - started,
          output: condense(outcome.isError ? outcome.content : parsed.body, DISPLAY_LIMIT),
        };
        commands.push(result);
        options.record?.(item.command, result.status, `round ${round}, ${result.ms} ms`);
        yield { phase: "command_end", result, index, total: planned.length };
        // A command that could not run (refused, outside policy) stops the round: the model cannot fix that.
        if (result.status === "blocked") break;
      }
      const blocked = commands.find((item) => item.status === "blocked");
      const failing = commands.filter(
        (item) => item.status === "failed" || item.status === "timeout",
      );
      const onlyTimeouts = failing.length > 0 && failing.every((item) => item.status === "timeout");
      const status: VerifyReport["status"] =
        blocked !== undefined ? "blocked" : failing.length > 0 ? "failed" : "passed";
      const exhausted = round > settings.maxRounds;
      const final = status !== "failed" || exhausted || onlyTimeouts;
      const note =
        status === "blocked"
          ? rt("rt.verify.blocked", {
              detail: (blocked?.output ?? "").split("\n")[0]?.slice(0, 200) ?? "",
            })
          : status === "passed"
            ? undefined
            : onlyTimeouts
              ? rt("rt.verify.timeout", { seconds: settings.timeoutSeconds })
              : exhausted
                ? settings.maxRounds === 0
                  ? rt("rt.verify.off")
                  : rt("rt.verify.exhausted", { rounds: settings.maxRounds })
                : undefined;
      const report: VerifyReport = {
        status,
        round,
        maxRounds: settings.maxRounds,
        commands,
        final,
        ...(note === undefined ? {} : { note }),
      };
      last = report;
      if (final) {
        // A development server the visual checks started is not left running after the last round.
        await options.visual?.stopServer().catch(() => undefined);
        return { status: "checked", report };
      }
      return { status: "checked", report, feedback: feedbackFor(report, failing) };
    },
  };
}

/** Runs a `visual` command through the host's checker. */
async function runVisual(
  item: PlannedCommand,
  visual: VisualVerifier | undefined,
  touched: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<Omit<VerifyCommandResult, "ms">> {
  if (visual === undefined) {
    return {
      command: item.command,
      kind: "visual",
      status: "blocked",
      output: "visual checks need the agent's browser, which this host does not provide",
    };
  }
  const names = item.command.includes(":")
    ? item.command
        .slice(item.command.indexOf(":") + 1)
        .split(",")
        .filter((name) => name !== "")
    : undefined;
  const ran = await visual
    .verify(names, touched.has(".kaelvik/visual.json"), signal)
    .catch((error: unknown) => ({
      status: "blocked" as const,
      output: error instanceof Error ? error.message : String(error),
    }));
  return {
    command: item.command,
    kind: "visual",
    status: ran.status,
    output: condense(ran.output, DISPLAY_LIMIT),
  };
}

function feedbackFor(report: VerifyReport, failing: readonly VerifyCommandResult[]): string {
  const left = report.maxRounds - report.round + 1;
  const budget = Math.max(800, Math.floor((FEEDBACK_LIMIT * 2) / Math.max(1, failing.length)));
  const sections = failing.map((item) => {
    const how =
      item.kind === "visual"
        ? "pages differ from their baseline images (call visual_check to see the diff image)"
        : item.status === "timeout"
          ? "timed out"
          : `exit code ${item.exitCode ?? "?"}`;
    return `$ ${item.command}\n${how}\n${condense(item.output, budget)}`;
  });
  return (
    `[Automatic verification failed (check ${report.round}; ${left} fix attempt${left === 1 ? "" : "s"} left). ` +
    "After your changes the project's checks were run and the ones below failed. Find and fix the cause in the code. " +
    "Do not delete, skip or weaken tests or checks to make them pass. When you are done, end your reply as usual: " +
    "the checks run again automatically. If a failure is unrelated to your change or cannot be fixed, say so plainly instead of editing.]\n\n" +
    sections.join("\n\n")
  );
}

/** The outcome of a run's verification as Markdown, for a pull request or a task's result. */
export function verificationMarkdown(report: VerifyReport): string {
  const head =
    report.status === "passed"
      ? rt("rt.verify.md.passed", { round: report.round })
      : report.status === "blocked"
        ? rt("rt.verify.md.blocked")
        : rt("rt.verify.md.failed", { round: report.round, max: report.maxRounds });
  const rows = report.commands.map((item) => {
    const mark = { passed: "✅", failed: "❌", timeout: "⏱", blocked: "⛔" }[item.status];
    return rt("rt.verify.md.row", {
      mark,
      command: item.command.replaceAll("`", "'"),
      seconds: (item.ms / 1000).toFixed(1),
    });
  });
  return [head, ...(report.note === undefined ? [] : [report.note]), ...rows].join("\n");
}
