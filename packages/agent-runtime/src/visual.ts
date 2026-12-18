import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { ToolCall, ToolDefinition, ToolGateway, ToolOutcome } from "@kaelvik/engine";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { type Browser, type Capture, VIEWPORT_PRESETS, type Viewport } from "./browser.js";

/**
 * Visual regression: pages captured at fixed viewports and compared pixel by
 * pixel with baseline images kept in the repository, under `.kaelvik/visual/`.
 * A difference is reported as regions of the page with the element found
 * there, and a diff image a vision model can look at.
 *
 * Baselines change only through `visual_baseline`, which always puts the
 * change to the person. A baseline that changes any other way while a run is
 * going (a shell `cp`, say) fails the check instead of passing it.
 */

/** Where a project describes its visual checks. The agent can edit it; the report says when it did. */
export const VISUAL_CONFIG_FILE = ".kaelvik/visual.json";
/** Where baselines live: `<name>/<viewport>.png`. */
export const VISUAL_DIR = ".kaelvik/visual";
/** Where the latest captures and diff images go; ignored by git. */
const RESULTS = ".results";

/** A rectangle to leave out of the comparison, in page CSS pixels, or every element matching a selector. */
export type IgnoreArea =
  | { selector: string }
  | { x: number; y: number; width: number; height: number };

/** A viewport named for reports and file names. */
export interface NamedViewport extends Viewport {
  name: string;
}

export interface VisualCheck {
  name: string;
  url: string;
  viewports: NamedViewport[];
  /** Capture one element instead of the viewport. */
  selector?: string;
  fullPage: boolean;
  /** Wait for this selector to be visible before capturing. */
  waitFor?: string;
  ignore: IgnoreArea[];
  /** Per-pixel colour distance (0–1) below which pixels count as equal. */
  threshold: number;
  /** How many differing pixels pass, as a count and as a share of the image. */
  maxDiffPixels: number;
  maxDiffRatio: number;
}

export interface VisualConfig {
  checks: VisualCheck[];
  /** A development server to start when the pages do not answer. */
  server?: { command: string; url: string; timeoutSeconds: number };
  /** Whether the automatic verification adds the visual checks when front-end files change. */
  verify: boolean;
}

const DEFAULT_THRESHOLD = 0.1;
const MAX_CHECKS = 20;
const MAX_VIEWPORTS = 6;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const finite = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : undefined;

/** A preset name or an explicit `{ name, width, height, deviceScaleFactor, mobile }`. */
export function parseViewport(raw: unknown): NamedViewport | undefined {
  if (typeof raw === "string") {
    const preset = VIEWPORT_PRESETS[raw];
    return preset === undefined ? undefined : { name: raw, ...preset };
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const given = raw as Record<string, unknown>;
  const width = finite(given.width, 200, 3840);
  const height = finite(given.height, 200, 2160);
  if (width === undefined || height === undefined) return undefined;
  const name =
    typeof given.name === "string" && NAME.test(given.name)
      ? given.name
      : `${Math.round(width)}x${Math.round(height)}`;
  return {
    name,
    width: Math.round(width),
    height: Math.round(height),
    deviceScaleFactor: finite(given.deviceScaleFactor, 1, 4) ?? 1,
    mobile: given.mobile === true,
  };
}

function parseIgnore(raw: unknown): IgnoreArea[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): IgnoreArea[] => {
    if (typeof item === "string" && item.trim() !== "") return [{ selector: item.trim() }];
    if (typeof item !== "object" || item === null) return [];
    const given = item as Record<string, unknown>;
    if (typeof given.selector === "string" && given.selector.trim() !== "") {
      return [{ selector: given.selector.trim() }];
    }
    const x = finite(given.x, 0, 1e6);
    const y = finite(given.y, 0, 1e6);
    const width = finite(given.width, 0, 1e6);
    const height = finite(given.height, 0, 1e6);
    return x === undefined || y === undefined || width === undefined || height === undefined
      ? []
      : [{ x, y, width, height }];
  });
}

/** One check from the project file or a tool call, with anything malformed at its default. */
export function parseCheck(
  raw: unknown,
  defaults: {
    viewports?: NamedViewport[];
    threshold?: number;
    maxDiffPixels?: number;
    maxDiffRatio?: number;
  } = {},
): VisualCheck | string {
  if (typeof raw !== "object" || raw === null) return "a check must be an object";
  const given = raw as Record<string, unknown>;
  const name = typeof given.name === "string" ? given.name : "";
  if (!NAME.test(name)) {
    return `check name ${JSON.stringify(name)} must be letters, digits, dot, dash or underscore`;
  }
  const url = typeof given.url === "string" ? given.url : "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error();
  } catch {
    return `check "${name}" needs an http or https url`;
  }
  const listed = Array.isArray(given.viewports)
    ? given.viewports.map(parseViewport).filter((item): item is NamedViewport => item !== undefined)
    : [];
  const viewports = (listed.length > 0 ? listed : (defaults.viewports ?? [])).slice(
    0,
    MAX_VIEWPORTS,
  );
  const unique = [...new Map(viewports.map((item) => [item.name, item])).values()];
  return {
    name,
    url,
    viewports:
      unique.length > 0 ? unique : [{ name: "desktop", ...(VIEWPORT_PRESETS.desktop as Viewport) }],
    ...(typeof given.selector === "string" && given.selector.trim() !== ""
      ? { selector: given.selector.trim() }
      : {}),
    fullPage: given.fullPage === true,
    ...(typeof given.waitFor === "string" && given.waitFor.trim() !== ""
      ? { waitFor: given.waitFor.trim() }
      : {}),
    ignore: parseIgnore(given.ignore),
    threshold: finite(given.threshold, 0, 1) ?? defaults.threshold ?? DEFAULT_THRESHOLD,
    maxDiffPixels: Math.round(finite(given.maxDiffPixels, 0, 1e9) ?? defaults.maxDiffPixels ?? 0),
    maxDiffRatio: finite(given.maxDiffRatio, 0, 1) ?? defaults.maxDiffRatio ?? 0,
  };
}

/** Reads `.kaelvik/visual.json`. Undefined when absent; problems are listed, not thrown. */
export function loadVisualConfig(root: string): { config?: VisualConfig; problems: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(root, VISUAL_CONFIG_FILE), "utf8"));
  } catch (error) {
    return existsSync(join(root, VISUAL_CONFIG_FILE))
      ? { problems: [`${VISUAL_CONFIG_FILE} is not valid JSON: ${(error as Error).message}`] }
      : { problems: [] };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { problems: [`${VISUAL_CONFIG_FILE} must be a JSON object`] };
  }
  const given = parsed as Record<string, unknown>;
  const problems: string[] = [];
  const viewports = Array.isArray(given.viewports)
    ? given.viewports.map(parseViewport).filter((item): item is NamedViewport => item !== undefined)
    : [];
  const defaults = {
    viewports,
    ...(finite(given.threshold, 0, 1) === undefined
      ? {}
      : { threshold: finite(given.threshold, 0, 1) as number }),
    ...(finite(given.maxDiffPixels, 0, 1e9) === undefined
      ? {}
      : { maxDiffPixels: Math.round(finite(given.maxDiffPixels, 0, 1e9) as number) }),
    ...(finite(given.maxDiffRatio, 0, 1) === undefined
      ? {}
      : { maxDiffRatio: finite(given.maxDiffRatio, 0, 1) as number }),
  };
  const checks: VisualCheck[] = [];
  for (const raw of Array.isArray(given.checks) ? given.checks.slice(0, MAX_CHECKS) : []) {
    const check = parseCheck(raw, defaults);
    if (typeof check === "string") problems.push(check);
    else if (checks.some((other) => other.name === check.name))
      problems.push(`duplicate check "${check.name}"`);
    else checks.push(check);
  }
  const server = given.server as Record<string, unknown> | undefined;
  const config: VisualConfig = {
    checks,
    verify: given.verify !== false,
    ...(typeof server === "object" &&
    server !== null &&
    typeof server.command === "string" &&
    server.command.trim() !== "" &&
    typeof server.url === "string"
      ? {
          server: {
            command: server.command.trim(),
            url: server.url,
            timeoutSeconds: Math.round(finite(server.timeoutSeconds, 5, 600) ?? 60),
          },
        }
      : {}),
  };
  return { config, problems };
}

/** One differing area, in page CSS pixels, with the element found at its centre. */
export interface DiffRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  pixels: number;
  element?: string;
}

/** What comparing two images found. */
export interface Comparison {
  width: number;
  height: number;
  diffPixels: number;
  ratio: number;
  /** Set when the sizes differ: the baseline's. */
  baselineSize?: { width: number; height: number };
  /** Differing areas in image pixels, largest first. */
  boxes: { x: number; y: number; width: number; height: number; pixels: number }[];
  /** The diff image (PNG): the current picture faded, differences in red, removals in blue. */
  diff: Buffer;
}

const DIFF_RED: [number, number, number] = [255, 0, 0];
const DIFF_BLUE: [number, number, number] = [0, 64, 255];

/** Groups differing pixels into rectangles: cells with any difference, joined when near each other. */
export function regionsOf(
  isDiff: (x: number, y: number) => boolean,
  width: number,
  height: number,
  cell = 8,
  gap = 2,
  limit = 8,
): Comparison["boxes"] {
  const cols = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const counts = new Uint32Array(cols * rows);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!isDiff(x, y)) continue;
      const at = Math.floor(y / cell) * cols + Math.floor(x / cell);
      counts[at] = (counts[at] ?? 0) + 1;
    }
  }
  const seen = new Uint8Array(cols * rows);
  const boxes: Comparison["boxes"] = [];
  for (let start = 0; start < counts.length; start++) {
    if (counts[start] === 0 || seen[start] === 1) continue;
    let minC = cols;
    let minR = rows;
    let maxC = 0;
    let maxR = 0;
    let pixels = 0;
    const stack = [start];
    seen[start] = 1;
    while (stack.length > 0) {
      const at = stack.pop() as number;
      const c = at % cols;
      const r = Math.floor(at / cols);
      pixels += counts[at] ?? 0;
      minC = Math.min(minC, c);
      maxC = Math.max(maxC, c);
      minR = Math.min(minR, r);
      maxR = Math.max(maxR, r);
      for (let dr = -gap; dr <= gap; dr++) {
        for (let dc = -gap; dc <= gap; dc++) {
          const nc = c + dc;
          const nr = r + dr;
          if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
          const next = nr * cols + nc;
          if (seen[next] === 1 || counts[next] === 0) continue;
          seen[next] = 1;
          stack.push(next);
        }
      }
    }
    const x = minC * cell;
    const y = minR * cell;
    boxes.push({
      x,
      y,
      width: Math.min(width, (maxC + 1) * cell) - x,
      height: Math.min(height, (maxR + 1) * cell) - y,
      pixels,
    });
  }
  return boxes.sort((a, b) => b.pixels - a.pixels).slice(0, limit);
}

/**
 * Compares a baseline and a current PNG. `ignore` lists rectangles in image
 * pixels left out of the comparison. Sizes may differ: the part only one image
 * covers counts as different.
 */
export function compareImages(
  baseline: Buffer,
  current: Buffer,
  options: {
    threshold?: number;
    ignore?: { x: number; y: number; width: number; height: number }[];
  } = {},
): Comparison {
  const a = PNG.sync.read(baseline);
  const b = PNG.sync.read(current);
  const width = Math.max(a.width, b.width);
  const height = Math.max(a.height, b.height);
  // Both on one canvas the size of the larger, so a size change is a difference, not an error.
  const pad = (image: PNG): Uint8Array => {
    if (image.width === width && image.height === height) return image.data;
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < image.height; y++) {
      out.set(image.data.subarray(y * image.width * 4, (y + 1) * image.width * 4), y * width * 4);
    }
    return out;
  };
  const mask = new Uint8Array(width * height);
  for (const area of options.ignore ?? []) {
    const x0 = Math.max(0, Math.floor(area.x));
    const y0 = Math.max(0, Math.floor(area.y));
    const x1 = Math.min(width, Math.ceil(area.x + area.width));
    const y1 = Math.min(height, Math.ceil(area.y + area.height));
    for (let y = y0; y < y1; y++) mask.fill(1, y * width + x0, y * width + Math.max(x0, x1));
  }
  const output = new PNG({ width, height });
  const counted = pixelmatch(pad(a), pad(b), output.data, width, height, {
    threshold: options.threshold ?? DEFAULT_THRESHOLD,
    includeAA: false,
    alpha: 0.15,
    diffColor: DIFF_RED,
    diffColorAlt: DIFF_BLUE,
    ignoreMask: mask,
  });
  // Pixels only one image has were compared against transparent black; count them for certain.
  const outside = (x: number, y: number) =>
    x >= Math.min(a.width, b.width) || y >= Math.min(a.height, b.height);
  let extra = 0;
  if (a.width !== b.width || a.height !== b.height) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const at = y * width + x;
        if (mask[at] === 1 || !outside(x, y)) continue;
        const o = at * 4;
        const marked =
          (output.data[o] === 255 && output.data[o + 1] === 0 && output.data[o + 2] === 0) ||
          (output.data[o] === 0 && output.data[o + 1] === 64 && output.data[o + 2] === 255);
        if (!marked) {
          extra += 1;
          output.data.set([...DIFF_RED, 255], o);
        }
      }
    }
  }
  const isDiff = (x: number, y: number) => {
    const o = (y * width + x) * 4;
    const r = output.data[o];
    const g = output.data[o + 1];
    const bl = output.data[o + 2];
    return (r === 255 && g === 0 && bl === 0) || (r === 0 && g === 64 && bl === 255);
  };
  const diffPixels = counted + extra;
  return {
    width,
    height,
    diffPixels,
    ratio: diffPixels / Math.max(1, width * height),
    ...(a.width !== b.width || a.height !== b.height
      ? { baselineSize: { width: a.width, height: a.height } }
      : {}),
    boxes: diffPixels === 0 ? [] : regionsOf(isDiff, width, height),
    diff: PNG.sync.write(output),
  };
}

/** One capture compared with its baseline. */
export interface VisualResult {
  check: string;
  viewport: NamedViewport;
  status: "passed" | "failed" | "missing" | "error";
  /** For "error" and "missing": why, in plain words. */
  message?: string;
  width?: number;
  height?: number;
  diffPixels?: number;
  ratio?: number;
  allowed?: { pixels: number; ratio: number };
  baselineSize?: { width: number; height: number };
  regions?: DiffRegion[];
  /** Workspace-relative paths. */
  baseline: string;
  current?: string;
  diff?: string;
}

export interface VisualRun {
  status: "passed" | "failed" | "blocked";
  results: VisualResult[];
  /** Problems with the project file, or a server that would not start. */
  notes: string[];
}

/** Starts and stops a development server through the security core, like the agent's own commands. */
export interface VisualServerRunner {
  invoke(
    call: ToolCall,
    signal: AbortSignal,
    options?: { preapproved?: boolean; verification?: boolean },
  ): Promise<ToolOutcome>;
}

/** What the person is asked before baselines change. */
export interface BaselineRequest {
  /** The baseline files, workspace-relative. */
  files: string[];
  /** The agent's reason and what each file's change is. */
  reason: string;
}

export interface VisualOptions {
  /** The workspace root. */
  root: string;
  /** The agent's browser; checks restore its viewport afterwards. */
  browser: Browser;
  /** Puts every check and baseline change on the audit record. */
  record: (what: string, detail: string) => void;
  /**
   * Asks the person to confirm a baseline change, always; never answered by
   * an approval mode. Without it baselines cannot be changed from here.
   */
  approve?: (request: BaselineRequest, signal: AbortSignal) => Promise<boolean>;
  /** Runs the project's development server command when its pages do not answer. */
  runner?: VisualServerRunner;
  /** Whether results may carry images (the model reads them). Default true. */
  images?: () => boolean;
  fetch?: typeof fetch;
}

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const slash = (path: string) => path.split(sep).join("/");

/** Largest image handed to the model with a result. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * Runs visual checks for one agent run. Constructed when the run starts: it
 * notes every baseline as it is then, and a baseline that changes during the
 * run without going through `updateBaselines` fails its check.
 */
export class VisualChecker {
  readonly #options: VisualOptions;
  readonly #known = new Map<string, string>();
  #serverJob: string | undefined;

  constructor(options: VisualOptions) {
    this.#options = options;
    this.snapshot();
  }

  /**
   * Notes every baseline as it is now. A host that keeps one checker across
   * runs calls it as each run begins; changes between runs are the person's.
   */
  snapshot(): void {
    this.#known.clear();
    for (const file of this.#baselineFiles()) {
      try {
        this.#known.set(file, sha(readFileSync(join(this.#options.root, file))));
      } catch {
        // Unreadable now: it is treated as unknown if it is ever used.
      }
    }
  }

  get root(): string {
    return this.#options.root;
  }

  /** The project's file, read fresh: the agent may have just added a check. */
  config(): { config?: VisualConfig; problems: string[] } {
    return loadVisualConfig(this.#options.root);
  }

  /** Whether the project has visual checks the verification should run. */
  configured(): boolean {
    const { config } = this.config();
    return config?.verify === true && config.checks.length > 0;
  }

  #baselineFiles(): string[] {
    const dir = join(this.#options.root, VISUAL_DIR);
    const found: string[] = [];
    const walk = (at: string, depth: number) => {
      if (depth > 2) return;
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(at, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name === RESULTS) continue;
        const path = join(at, entry.name);
        if (entry.isDirectory()) walk(path, depth + 1);
        else if (entry.isFile() && entry.name.endsWith(".png")) {
          found.push(slash(relative(this.#options.root, path)));
        }
      }
    };
    walk(dir, 0);
    return found;
  }

  static baselinePath(check: string, viewport: string): string {
    return `${VISUAL_DIR}/${check}/${viewport}.png`;
  }

  /**
   * An absolute path inside `.kaelvik/visual/` for a workspace-relative one,
   * refusing anything a symbolic link would carry out of the workspace.
   */
  #inside(path: string, create: boolean): string {
    const root = realpathSync(this.#options.root);
    const absolute = resolve(root, path);
    const base = resolve(root, VISUAL_DIR);
    if (!absolute.startsWith(base + sep)) throw new Error(`${path} is outside ${VISUAL_DIR}`);
    let dir = dirname(absolute);
    if (create) mkdirSync(dir, { recursive: true });
    // Every existing directory on the way must really be inside the workspace.
    while (!existsSync(dir)) dir = dirname(dir);
    const real = realpathSync(dir);
    if (real !== root && !real.startsWith(root + sep)) {
      throw new Error(`${path} leads outside the workspace`);
    }
    // lstat, not exists: a dangling link does not "exist", and writing through it would land outside.
    let link = false;
    try {
      link = lstatSync(absolute).isSymbolicLink();
    } catch {
      // Not there yet.
    }
    if (link) throw new Error(`${path} is a symbolic link; baselines must be ordinary files`);
    return absolute;
  }

  #write(path: string, data: Buffer): void {
    writeFileSync(this.#inside(path, true), data);
  }

  #writeResult(path: string, data: Buffer): void {
    const ignore = `${VISUAL_DIR}/${RESULTS}/.gitignore`;
    this.#write(path, data);
    // Captures and diff images are for looking at, not for the repository.
    if (!existsSync(join(this.#options.root, ignore))) this.#write(ignore, Buffer.from("*\n"));
  }

  /** Makes sure the pages answer, starting the project's server if it has one. */
  async #ensureServer(
    config: VisualConfig | undefined,
    url: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const answers = async (target: string) => {
      try {
        const response = await (this.#options.fetch ?? fetch)(target, {
          signal: AbortSignal.timeout(3000),
        });
        await response.body?.cancel();
        return true;
      } catch {
        return false;
      }
    };
    if (await answers(url)) return undefined;
    const server = config?.server;
    if (server === undefined || this.#options.runner === undefined) {
      return `${url} does not answer; start the development server first${server === undefined ? ` or describe it under "server" in ${VISUAL_CONFIG_FILE}` : ""}.`;
    }
    if (this.#serverJob === undefined) {
      // The command is the project's: it is never pre-approved, the person sees it like any other.
      const started = await this.#options.runner.invoke(
        {
          id: "visual-server",
          name: "shell_run",
          arguments: { command: server.command, background: true },
        },
        signal,
        { verification: true },
      );
      if (started.isError)
        return `the development server did not start: ${started.content.split("\n")[0]}`;
      this.#serverJob = /job\D*(\d+)/i.exec(started.content)?.[1] ?? "";
      this.#options.record("visual: server", server.command);
    }
    const deadline = Date.now() + server.timeoutSeconds * 1000;
    while (Date.now() < deadline && !signal.aborted) {
      if (await answers(server.url))
        return (await answers(url)) ? undefined : `${url} does not answer.`;
      await new Promise((done) => setTimeout(done, 500));
    }
    return `the development server did not answer at ${server.url} within ${server.timeoutSeconds} seconds.`;
  }

  /** Stops a development server the checks started. */
  async stopServer(): Promise<void> {
    const job = this.#serverJob;
    this.#serverJob = undefined;
    if (job === undefined || job === "" || this.#options.runner === undefined) return;
    await this.#options.runner
      .invoke(
        { id: "visual-server-stop", name: "shell_stop", arguments: { job: Number(job) } },
        new AbortController().signal,
        { verification: true },
      )
      .catch(() => undefined);
  }

  /** Opens the page at a viewport, waits for it and captures it as PNG. */
  async #capture(
    check: VisualCheck,
    viewport: NamedViewport,
  ): Promise<{ shot: Capture; ignore: Comparison["boxes"] } | string> {
    const { browser } = this.#options;
    await browser.setViewport(viewport);
    const opened = await browser.open(check.url);
    if (opened.isError) return opened.content;
    if (check.waitFor !== undefined) {
      const waited = await browser.waitFor({ selector: check.waitFor, timeout_ms: 15_000 });
      if (waited.isError) return waited.content;
    }
    await browser.settle();
    // Measure the ignored elements before the capture, in the layout the
    // capture is about to use: measuring afterwards can already describe a
    // later, script-mutated layout.
    const selectors = check.ignore.flatMap((area) => ("selector" in area ? [area.selector] : []));
    const rects = [
      ...check.ignore.flatMap((area) => ("selector" in area ? [] : [area])),
      ...(await browser.rectsOf(selectors)),
    ];
    const shot = await browser.capture(
      check.selector === undefined ? { fullPage: check.fullPage } : { selector: check.selector },
      "png",
    );
    if (!("data" in shot)) return shot.content;
    // Page CSS pixels to image pixels of this capture.
    const ignore = rects.map((rect) => ({
      x: (rect.x - shot.origin.x) * shot.scale,
      y: (rect.y - shot.origin.y) * shot.scale,
      width: rect.width * shot.scale,
      height: rect.height * shot.scale,
      pixels: 0,
    }));
    return { shot, ignore };
  }

  /** Which checks a call names: all configured, some by name, or one described in full. */
  resolveChecks(args: {
    names?: string[];
    adhoc?: Record<string, unknown>;
    viewports?: string[];
  }): { checks: VisualCheck[]; problems: string[]; config?: VisualConfig } {
    const { config, problems } = this.config();
    let checks: VisualCheck[];
    if (args.adhoc !== undefined) {
      const check = parseCheck(
        args.adhoc,
        config === undefined ? {} : { viewports: config.checks[0]?.viewports ?? [] },
      );
      if (typeof check === "string") return { checks: [], problems: [...problems, check] };
      checks = [check];
    } else {
      checks = config?.checks ?? [];
      if (args.names !== undefined && args.names.length > 0) {
        const unknown = args.names.filter((name) => !checks.some((check) => check.name === name));
        if (unknown.length > 0)
          problems.push(`no visual check named ${unknown.map((name) => `"${name}"`).join(", ")}`);
        checks = checks.filter((check) => args.names?.includes(check.name));
      }
    }
    if (args.viewports !== undefined && args.viewports.length > 0) {
      const wanted = args.viewports;
      checks = checks.map((check) => {
        const named = wanted
          .map((name) => check.viewports.find((item) => item.name === name) ?? parseViewport(name))
          .filter((item): item is NamedViewport => item !== undefined);
        return { ...check, viewports: named };
      });
    }
    return { checks, problems, ...(config === undefined ? {} : { config }) };
  }

  /** Captures every check at every viewport and compares each with its baseline. */
  async run(
    checks: VisualCheck[],
    config: VisualConfig | undefined,
    signal: AbortSignal,
  ): Promise<VisualRun> {
    const { browser } = this.#options;
    const results: VisualResult[] = [];
    const notes: string[] = [];
    if (!browser.available) {
      return {
        status: "blocked",
        results,
        notes: ["no Chrome-family browser found on this machine"],
      };
    }
    const before = browser.viewport;
    try {
      for (const check of checks) {
        const unreachable = await this.#ensureServer(config, check.url, signal);
        if (unreachable !== undefined) {
          notes.push(unreachable);
          return { status: "blocked", results, notes };
        }
        for (const viewport of check.viewports) {
          if (signal.aborted) break;
          results.push(await this.#one(check, viewport));
        }
      }
    } finally {
      await browser.setViewport(before).catch(() => undefined);
    }
    const status = results.some((item) => item.status !== "passed")
      ? "failed"
      : results.length === 0
        ? "blocked"
        : "passed";
    if (results.length === 0 && notes.length === 0) notes.push("no visual checks to run");
    return { status, results, notes };
  }

  async #one(check: VisualCheck, viewport: NamedViewport): Promise<VisualResult> {
    const baseline = VisualChecker.baselinePath(check.name, viewport.name);
    const base: VisualResult = { check: check.name, viewport, status: "error", baseline };
    const captured = await this.#capture(check, viewport).catch(
      (error: unknown) => (error as Error).message,
    );
    if (typeof captured === "string") return { ...base, message: captured };
    const { shot, ignore } = captured;
    const current = `${VISUAL_DIR}/${RESULTS}/${check.name}/${viewport.name}.current.png`;
    this.#writeResult(current, shot.data);
    let stored: Buffer;
    try {
      stored = readFileSync(this.#inside(baseline, false));
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      return {
        ...base,
        status: missing ? "missing" : "error",
        current,
        width: shot.width,
        height: shot.height,
        message: missing
          ? "no baseline yet; if this capture is right, create it with visual_baseline (the person confirms)"
          : (error as Error).message,
      };
    }
    // A baseline changed during this run, other than through visual_baseline, is not trusted.
    const known = this.#known.get(baseline);
    if (known !== sha(stored)) {
      return {
        ...base,
        status: "error",
        current,
        message:
          known === undefined
            ? "this baseline appeared during the run without visual_baseline; it is not trusted until the person confirms it"
            : "this baseline was changed during the run without visual_baseline; restore it, or update it with visual_baseline (the person confirms)",
      };
    }
    let compared: Comparison;
    try {
      compared = compareImages(stored, shot.data, { threshold: check.threshold, ignore });
    } catch (error) {
      return { ...base, current, message: `could not compare: ${(error as Error).message}` };
    }
    const allowed = { pixels: check.maxDiffPixels, ratio: check.maxDiffRatio };
    const passed =
      compared.baselineSize === undefined &&
      (compared.diffPixels <= allowed.pixels || compared.ratio <= allowed.ratio);
    const result: VisualResult = {
      ...base,
      status: passed ? "passed" : "failed",
      current,
      width: compared.width,
      height: compared.height,
      diffPixels: compared.diffPixels,
      ratio: compared.ratio,
      allowed,
      ...(compared.baselineSize === undefined ? {} : { baselineSize: compared.baselineSize }),
    };
    if (compared.diffPixels > 0) {
      const diff = `${VISUAL_DIR}/${RESULTS}/${check.name}/${viewport.name}.diff.png`;
      this.#writeResult(diff, compared.diff);
      result.diff = diff;
      const regions: DiffRegion[] = compared.boxes.map((box) => ({
        x: Math.round(box.x / shot.scale + shot.origin.x),
        y: Math.round(box.y / shot.scale + shot.origin.y),
        width: Math.max(1, Math.round(box.width / shot.scale)),
        height: Math.max(1, Math.round(box.height / shot.scale)),
        pixels: box.pixels,
      }));
      const elements = await this.#options.browser
        .elementsAt(
          regions.map((region) => ({
            x: region.x + region.width / 2,
            y: region.y + region.height / 2,
          })),
        )
        .catch(() => [] as string[]);
      result.regions = regions.map((region, index) =>
        elements[index] ? { ...region, element: elements[index] } : region,
      );
    }
    this.#options.record(
      "visual: check",
      `${check.name}@${viewport.name} ${result.status}${result.diffPixels === undefined ? "" : `, ${result.diffPixels} px`}`,
    );
    return result;
  }

  /**
   * Captures the named checks and, once the person confirms, makes the
   * captures their baselines. Returns what was written.
   */
  async updateBaselines(
    checks: VisualCheck[],
    config: VisualConfig | undefined,
    reason: string,
    signal: AbortSignal,
  ): Promise<ToolOutcome> {
    const approve = this.#options.approve;
    if (approve === undefined) {
      return {
        content:
          "Baselines can only be changed with a person's confirmation, and nobody can confirm here. Report the differences instead.",
        isError: true,
      };
    }
    const { browser } = this.#options;
    if (!browser.available)
      return { content: "No Chrome-family browser found on this machine.", isError: true };
    const planned: { path: string; data: Buffer; summary: string }[] = [];
    const before = browser.viewport;
    try {
      for (const check of checks) {
        const unreachable = await this.#ensureServer(config, check.url, signal);
        if (unreachable !== undefined) return { content: unreachable, isError: true };
        for (const viewport of check.viewports) {
          const captured = await this.#capture(check, viewport);
          if (typeof captured === "string") {
            return { content: `${check.name}@${viewport.name}: ${captured}`, isError: true };
          }
          const path = VisualChecker.baselinePath(check.name, viewport.name);
          let summary = `create ${path} (${captured.shot.width}×${captured.shot.height})`;
          try {
            const old = readFileSync(this.#inside(path, false));
            const compared = compareImages(old, captured.shot.data, {
              threshold: check.threshold,
              ignore: captured.ignore,
            });
            summary =
              compared.diffPixels === 0
                ? `keep ${path} (unchanged)`
                : `replace ${path}: ${compared.diffPixels} pixels differ (${(compared.ratio * 100).toFixed(2)}%)`;
            if (compared.diffPixels === 0) continue;
          } catch (error) {
            // No baseline yet: it is created. Anything else (a link, unreadable) stops here, before asking.
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              return { content: `${path}: ${(error as Error).message}`, isError: true };
            }
          }
          planned.push({ path, data: captured.shot.data, summary });
        }
      }
    } finally {
      await browser.setViewport(before).catch(() => undefined);
    }
    if (planned.length === 0) {
      return {
        content: "Every baseline already matches the page; nothing to change.",
        isError: false,
      };
    }
    const asked = await approve(
      {
        files: planned.map((item) => item.path),
        reason: `${reason}\n${planned.map((item) => `- ${item.summary}`).join("\n")}`,
      },
      signal,
    ).catch(() => false);
    if (!asked || signal.aborted) {
      this.#options.record(
        "visual: baseline",
        `refused: ${planned.map((item) => item.path).join(", ")}`,
      );
      return {
        content:
          "The person did not approve the baseline change; nothing was written. Fix the page instead, or ask them.",
        isError: true,
      };
    }
    for (const item of planned) {
      this.#write(item.path, item.data);
      this.#known.set(item.path, sha(item.data));
    }
    this.#options.record(
      "visual: baseline",
      `approved: ${planned.map((item) => item.summary).join("; ")}`,
    );
    return {
      content: `Baselines written (approved by the person):\n${planned.map((item) => `- ${item.summary}`).join("\n")}`,
      isError: false,
      details: { changed: planned.map((item) => ({ path: item.path })) },
    };
  }

  /**
   * For the automatic verification: runs the named checks (all when none are
   * named) and says how it went in the verifier's terms.
   */
  async verify(
    names: string[] | undefined,
    changedConfig: boolean,
    signal: AbortSignal,
  ): Promise<{ status: "passed" | "failed" | "blocked"; output: string }> {
    const { checks, problems, config } = this.resolveChecks(names === undefined ? {} : { names });
    if (checks.length === 0) {
      return {
        status: "blocked",
        output: [...problems, `no visual checks in ${VISUAL_CONFIG_FILE}`].join("\n"),
      };
    }
    const run = await this.run(checks, config, signal);
    run.notes.unshift(...problems);
    return { status: run.status, output: formatVisualRun(run, changedConfig) };
  }

  /** The images a vision model looks at for the failing results: diff, then current capture. */
  imagesFor(run: VisualRun, limit = 4): { mediaType: string; data: string }[] {
    if (this.#options.images?.() === false) return [];
    const images: { mediaType: string; data: string }[] = [];
    for (const result of run.results) {
      if (result.status !== "failed") continue;
      for (const path of [result.diff, result.current]) {
        if (path === undefined || images.length >= limit) continue;
        try {
          const data = readFileSync(join(this.#options.root, path));
          if (data.length <= MAX_IMAGE_BYTES)
            images.push({ mediaType: "image/png", data: data.toString("base64") });
        } catch {
          // Gone already; the text still says where it was.
        }
      }
    }
    return images;
  }
}

const percent = (ratio: number) => `${(ratio * 100).toFixed(ratio < 0.001 ? 3 : 2)}%`;

/** A run as plain text: one line per capture, the regions that differ and where the images are. */
export function formatVisualRun(run: VisualRun, changedConfig = false): string {
  const lines: string[] = [];
  for (const result of run.results) {
    const vp = result.viewport;
    const where = `${result.check} @ ${vp.name} (${vp.width}×${vp.height}${vp.deviceScaleFactor === 1 ? "" : ` @${vp.deviceScaleFactor}x`}${vp.mobile ? " mobile" : ""})`;
    if (result.status === "passed") {
      lines.push(
        `✓ ${where}: matches the baseline${result.diffPixels ? ` (${result.diffPixels} px within the allowance)` : ""}`,
      );
      continue;
    }
    if (result.status === "missing" || result.status === "error") {
      lines.push(`✗ ${where}: ${result.message ?? result.status}`);
      if (result.current !== undefined) lines.push(`  current: ${result.current}`);
      continue;
    }
    const allowed = result.allowed;
    lines.push(
      `✗ ${where}: ${result.diffPixels} pixels differ (${percent(result.ratio ?? 0)}; allowed ${allowed?.pixels ?? 0} px or ${percent(allowed?.ratio ?? 0)})`,
    );
    if (result.baselineSize !== undefined) {
      lines.push(
        `  size changed: baseline ${result.baselineSize.width}×${result.baselineSize.height}, now ${result.width}×${result.height} image pixels`,
      );
    }
    if (result.regions !== undefined && result.regions.length > 0) {
      lines.push("  differing regions (page CSS pixels):");
      for (const [index, region] of result.regions.entries()) {
        lines.push(
          `   ${index + 1}. x ${region.x}–${region.x + region.width}, y ${region.y}–${region.y + region.height} (${region.width}×${region.height})${region.element ? `: ${region.element}` : ""}`,
        );
      }
    }
    lines.push(
      `  baseline: ${result.baseline}  current: ${result.current ?? "-"}  diff: ${result.diff ?? "-"}`,
    );
  }
  lines.push(...run.notes.map((note) => `! ${note}`));
  if (changedConfig) {
    lines.push(
      `! ${VISUAL_CONFIG_FILE} was changed in this run; loosening a check to make it pass is not a fix.`,
    );
  }
  if (run.status === "failed") {
    lines.push(
      "If the difference is a regression, fix the page. If it is the intended result of the task, say so: only the person can accept a new baseline (visual_baseline asks them).",
    );
  }
  return lines.join("\n");
}

export const VISUAL_CHECK_TOOL: ToolDefinition = {
  name: "visual_check",
  description: `Visual regression check: open pages in the agent's browser at fixed viewports, capture them and compare each pixel by pixel with its baseline image in ${VISUAL_DIR}/. Reports the regions that differ (with the element there) and attaches the diff image (differences in red) and the capture. Without arguments runs every check in ${VISUAL_CONFIG_FILE}; name picks checks; url (with name) checks a page not in the file. It never changes a baseline.`,
  parameters: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "A check's name; with url, the name for a page not in the project file.",
      },
      url: {
        type: "string",
        description: "Check this page instead of the project file's checks (needs name).",
      },
      viewports: {
        type: "array",
        items: { type: "string" },
        description: `Viewports to use: presets (${Object.keys(VIEWPORT_PRESETS).join(", ")}) or names from the project file.`,
      },
      selector: { type: "string", description: "With url: capture only this element." },
      full_page: { type: "boolean", description: "With url: capture the whole page." },
      ignore_selectors: {
        type: "array",
        items: { type: "string" },
        description: "With url: elements to leave out of the comparison (clocks, random content).",
      },
      threshold: {
        type: "number",
        minimum: 0,
        maximum: 1,
        description: "With url: per-pixel colour tolerance (default 0.1).",
      },
      max_diff_ratio: {
        type: "number",
        minimum: 0,
        maximum: 1,
        description: "With url: share of pixels allowed to differ (default 0).",
      },
    },
  },
};

export const VISUAL_BASELINE_TOOL: ToolDefinition = {
  name: "visual_baseline",
  description:
    "Ask the person to accept the current rendering as the new baseline for visual checks (creating missing baselines, or replacing ones that differ because the change was intended). Captures the pages, shows the person what would change and writes only if they approve. Never use it to make a failing visual check pass when the difference is a regression.",
  parameters: {
    type: "object",
    properties: {
      reason: {
        type: "string",
        description: "Why the new rendering is correct: what the task changed on purpose.",
      },
      name: {
        type: "string",
        description: "A check's name; omitted means every check in the project file.",
      },
      url: { type: "string", description: "A page not in the project file (needs name)." },
      viewports: { type: "array", items: { type: "string" } },
      selector: { type: "string" },
      full_page: { type: "boolean" },
    },
    required: ["reason"],
  },
};

export const VISUAL_TOOLS = [VISUAL_CHECK_TOOL, VISUAL_BASELINE_TOOL];

/** The checks a tool call names. */
function checksFor(checker: VisualChecker, args: Record<string, unknown>) {
  const name =
    typeof args.name === "string" && args.name.trim() !== "" ? args.name.trim() : undefined;
  const viewports = Array.isArray(args.viewports)
    ? args.viewports.filter((item): item is string => typeof item === "string")
    : undefined;
  if (typeof args.url === "string" && args.url !== "") {
    const ignore = Array.isArray(args.ignore_selectors)
      ? args.ignore_selectors.filter((item): item is string => typeof item === "string")
      : [];
    return checker.resolveChecks({
      adhoc: {
        name: name ?? "",
        url: args.url,
        ...(viewports === undefined ? {} : { viewports }),
        ...(typeof args.selector === "string" ? { selector: args.selector } : {}),
        fullPage: args.full_page === true,
        ignore,
        ...(typeof args.threshold === "number" ? { threshold: args.threshold } : {}),
        ...(typeof args.max_diff_ratio === "number" ? { maxDiffRatio: args.max_diff_ratio } : {}),
      },
    });
  }
  return checker.resolveChecks({
    ...(name === undefined ? {} : { names: [name] }),
    ...(viewports === undefined ? {} : { viewports }),
  });
}

/**
 * Adds `visual_check` and `visual_baseline`. The checker is made per run (it
 * remembers the baselines as they were when the run began).
 */
export function withVisual(
  gateway: ToolGateway,
  checker: VisualChecker,
  browser: Browser,
): ToolGateway {
  return {
    async list(): Promise<readonly ToolDefinition[]> {
      const tools = await gateway.list();
      return browser.available ? [...tools, ...VISUAL_TOOLS] : tools;
    },
    async invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
      if (call.name !== VISUAL_CHECK_TOOL.name && call.name !== VISUAL_BASELINE_TOOL.name) {
        return gateway.invoke(call, signal);
      }
      try {
        const { checks, problems, config } = checksFor(checker, call.arguments);
        if (checks.length === 0) {
          return {
            content: [
              ...problems,
              `No visual checks to run. Describe pages in ${VISUAL_CONFIG_FILE} ({"checks":[{"name":"home","url":"http://localhost:5173/","viewports":["desktop","tablet","mobile"]}]}) or pass url and name.`,
            ].join("\n"),
            isError: true,
          };
        }
        if (call.name === VISUAL_BASELINE_TOOL.name) {
          const reason =
            typeof call.arguments.reason === "string" ? call.arguments.reason.trim() : "";
          if (reason === "") return { content: "visual_baseline needs a reason.", isError: true };
          return await checker.updateBaselines(checks, config, reason, signal);
        }
        const run = await checker.run(checks, config, signal);
        run.notes.unshift(...problems);
        const images = checker.imagesFor(run);
        return {
          content:
            formatVisualRun(run) +
            (images.length === 0
              ? ""
              : "\nAttached: the diff image (red: changed or added, blue: darker in the new capture) and the current capture."),
          isError: run.status === "blocked",
          ...(images.length === 0 ? {} : { images }),
          details: {
            visual: run.results.map((item) => ({
              check: item.check,
              viewport: item.viewport.name,
              status: item.status,
              ...(item.diffPixels === undefined ? {} : { diffPixels: item.diffPixels }),
            })),
          },
        };
      } catch (error) {
        return { content: `The visual check failed: ${(error as Error).message}.`, isError: true };
      }
    },
  };
}
