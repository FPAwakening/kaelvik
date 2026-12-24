import { lstat, open, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  createSubmission,
  decodeSubmission,
  EXTENSION_POINTS,
  evaluateMarketHook,
  type MarketHookEntry,
  SUBMISSION_MAX_BYTES,
} from "@kaelvik/extensions";
import { TOOL_NAMES } from "@kaelvik/protocol";
import {
  DEV_HOOK_EVENTS,
  type DevHookEvent,
  type MarketDevAction,
  type MarketDevFixture,
  type MarketDevLog,
  type MarketDevResult,
  type MarketDevState,
} from "../market-dev.js";

type Selection = { path: string; kind: "directory" | "package" };
type Bundle = Awaited<ReturnType<typeof createSubmission>>;
type Checked = ReturnType<typeof decodeSubmission>;
const BOUND = Math.ceil(SUBMISSION_MAX_BYTES / 3) * 4 + 1024 * 1024;
const local = (path: string) => isAbsolute(path) && !/^[\\/]{2}/.test(path);
const tools = new Set<string>(TOOL_NAMES);

function fixture(value: unknown): MarketDevFixture | undefined {
  if (typeof value === "string") value = { event: "before_tool", tool: value };
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some((key) => !["event", "tool", "isError"].includes(key))) return;
  if (!DEV_HOOK_EVENTS.includes(row.event as DevHookEvent)) return;
  const event = row.event as DevHookEvent;
  if (event === "before_tool" || event === "after_tool") {
    if (typeof row.tool !== "string" || !tools.has(row.tool)) return;
    if (event === "before_tool") {
      if (row.isError !== undefined) return;
      return { event, tool: row.tool };
    }
    if (typeof row.isError !== "boolean") return;
    return { event, tool: row.tool, isError: row.isError };
  }
  if (row.tool !== undefined || row.isError !== undefined) return;
  return { event };
}

async function readBundle(path: string): Promise<Bundle> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > BOUND) throw new Error("Invalid package");
  const handle = await open(path, "r");
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.dev !== stat.dev ||
      opened.ino !== stat.ino ||
      opened.size !== stat.size
    )
      throw new Error("Package changed");
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new Error("Package changed");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
  } finally {
    await handle.close();
  }
}

export interface DevBenchHost {
  allowed(): Promise<boolean>;
  pick(kind: Selection["kind"]): Promise<string | undefined>;
  save(defaultName: string): Promise<string | undefined>;
  version: string;
}

/** A throwaway, window-owned extension installation. It never reaches the active extension manager. */
export class DevelopmentBench {
  #enabled = false;
  #busy = false;
  #selection: Selection | undefined;
  #loaded: { checked: Checked; bundle: Bundle } | undefined;
  #logs: MarketDevLog[] = [];
  #sequence = 0;
  constructor(readonly host: DevBenchHost) {}

  #reset() {
    this.#enabled = false;
    this.#selection = undefined;
    this.#loaded = undefined;
    this.#logs = [];
  }

  async #allowed() {
    let allowed = false;
    try {
      allowed = await this.host.allowed();
    } catch {}
    if (!allowed) this.#reset();
    return allowed;
  }

  #view(allowed: boolean): MarketDevState {
    const checked = this.#loaded?.checked;
    const selected = checked?.manifest;
    return {
      allowed,
      enabled: this.#enabled,
      ...(checked && selected && this.#selection
        ? {
            loaded: {
              kind: this.#selection.kind,
              id: selected.id,
              version: selected.version,
              type: selected.type,
              permissions: selected.permissions,
              files: selected.files,
              digest: checked.packageDigest,
            },
          }
        : {}),
      logs: [...this.#logs],
    };
  }

  async run(action: MarketDevAction, tool?: unknown): Promise<MarketDevState> {
    if (!(await this.#allowed())) return this.#view(false);
    if (action === "disable") {
      this.#reset();
      return this.#view(true);
    }
    if (this.#busy || action === "state") return this.#view(true);
    if (action === "enable") {
      this.#enabled = true;
      return this.#view(true);
    }
    if (!this.#enabled) return this.#view(true);
    if (action === "clear") {
      this.#selection = undefined;
      this.#loaded = undefined;
      this.#logs = [];
      return this.#view(true);
    }
    this.#busy = true;
    const started = performance.now();
    let result: MarketDevResult | undefined;
    let stage: MarketDevLog["error"] = "sourceError";
    let error: MarketDevLog["error"];
    let input: MarketDevLog["input"];
    const prior = this.#loaded?.checked.manifest.id;
    const alive = async () => (await this.#allowed()) && this.#enabled;
    try {
      if (["loadDir", "loadPack", "reload"].includes(action)) {
        if (action !== "reload") {
          const kind = action === "loadDir" ? "directory" : "package";
          const path = await this.host.pick(kind);
          if (!path || !(await alive())) return this.#view(await this.#allowed());
          this.#selection = { path, kind };
        }
        this.#loaded = undefined;
        const selection = this.#selection;
        if (
          !selection ||
          !local(selection.path) ||
          relative(resolve(selection.path), await realpath(selection.path)) !== ""
        )
          throw new Error("Invalid source");
        const bundle =
          selection.kind === "directory"
            ? await createSubmission(selection.path)
            : await readBundle(selection.path);
        stage = "packageError";
        const checked = decodeSubmission(bundle, this.host.version);
        if (!EXTENSION_POINTS[checked.manifest.type].available)
          throw new Error("Unsupported extension");
        if (!(await alive())) return this.#view(await this.#allowed());
        this.#loaded = { checked, bundle };
        result = "valid";
      } else if (action === "save" && this.#loaded) {
        stage = "destinationError";
        const snapshot = this.#loaded;
        const { id, version } = snapshot.checked.manifest;
        const path = await this.host.save(`${id}-${version}.submission.json`);
        if (!path || !(await alive())) return this.#view(await this.#allowed());
        if (!local(path) || !path.toLowerCase().endsWith(".json"))
          throw new Error("Invalid destination");
        const output = join(await realpath(dirname(path)), basename(path));
        if (!local(output) || relative(resolve(path), output) !== "")
          throw new Error("Invalid destination");
        if (this.#selection?.kind === "directory") {
          const source = await realpath(this.#selection.path);
          const rel = relative(source, output);
          if (!isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel))
            throw new Error("Invalid destination");
        }
        if (!(await alive()) || this.#loaded !== snapshot) return this.#view(await this.#allowed());
        stage = "writeError";
        await writeFile(output, `${JSON.stringify(snapshot.bundle)}\n`, {
          flag: "wx",
          mode: 0o600,
        });
        result = "saved";
      } else if (action === "simulate" && this.#loaded?.checked.manifest.type === "hook") {
        input = fixture(tool);
        result = !input
          ? "unsupported"
          : input.event === "before_tool" && input.tool !== undefined
            ? evaluateMarketHook(this.#loaded.checked.content as MarketHookEntry, {
                event: input.event,
                tool: input.tool,
              })
            : "noRule";
      } else result = "unsupported";
    } catch {
      // Errors are codes: filesystem names, credentials and user inputs cannot enter the trace.
      result = "invalid";
      error = stage;
    } finally {
      // Keep the operation locked through policy recheck and trace insertion.
      try {
        const allowed = await this.#allowed();
        if (allowed && this.#enabled && result) {
          const target = this.#loaded?.checked.manifest.id ?? prior;
          this.#logs.unshift({
            sequence: ++this.#sequence,
            at: Date.now(),
            durationMs: Math.round((performance.now() - started) * 100) / 100,
            action,
            result,
            ...(target ? { target } : {}),
            ...(input ? { input } : {}),
            ...(error ? { error } : {}),
          });
          this.#logs = this.#logs.slice(0, 50);
        }
      } finally {
        this.#busy = false;
      }
    }
    return this.#view(await this.#allowed());
  }
}
