import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { frontMatter } from "@kaelvik/agent-runtime";
import type { MagpieOptions, MagpieView, McpStatus } from "../shared.js";
import { t } from "./i18n.js";
import { agentTransport, prepareAgent, readAgent } from "./magpie-agent.js";
import type { Market } from "./market.js";
import type { McpServer, ModelProfile, SettingsStore } from "./settings.js";

const identity = "magpie-kaelvik";
const optionsDefault: MagpieOptions = {
  port: 3425,
  models: true,
  skills: false,
  instructions: false,
  mcp: false,
  auto: false,
};
function root() {
  const base = process.env.XDG_CONFIG_HOME;
  return join(base && isAbsolute(base) ? base : join(homedir(), ".config"), "magpie");
}
const address = (port: number) => `http://127.0.0.1:${port}`;
function valid(v: unknown): v is MagpieOptions {
  if (!v || typeof v !== "object") return false;
  const o = v as MagpieOptions;
  return (
    (o.agent === undefined || typeof o.agent === "boolean") &&
    Number.isInteger(o.port) &&
    o.port > 0 &&
    o.port < 65536 &&
    [o.skills, o.models, o.instructions, o.mcp, o.auto].every((f) => typeof f === "boolean")
  );
}
async function defaults() {
  try {
    const { port } = JSON.parse(await readFile(join(root(), "settings.json"), "utf8"));
    if (valid({ ...optionsDefault, port })) return { ...optionsDefault, port };
  } catch {}
  return optionsDefault;
}

async function request(port: number, path: string) {
  const res = await fetch(address(port) + path, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${identity}` },
  });
  if (!res.ok || !res.body) throw Error();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) throw Error();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function profiles(port: number, data: unknown): ModelProfile[] {
  if (!Array.isArray(data)) throw Error();
  const result = new Map<string, ModelProfile>();
  for (const item of data) {
    const model = item?.id;
    if (
      typeof model !== "string" ||
      !model.trim() ||
      model.length > 256 ||
      Array.from(model).some((ch) => ch.charCodeAt(0) < 32)
    )
      continue;
    const context = item.context_window;
    const max = item.max_output_tokens;
    const vision = item.modalities?.input ?? item.modalities;
    result.set(model, {
      id: `magpie:${port}:${model}`,
      name: `Magpie · ${model}`,
      model,
      apiKey: identity,
      baseUrl: `${address(port)}/v1`,
      contextTokens: Number.isSafeInteger(context) && context > 0 ? context : 128000,
      ...(Number.isSafeInteger(max) && max > 0 ? { maxOutputTokens: max } : {}),
      ...(Array.isArray(vision) && vision.includes("image") ? { vision: true } : {}),
    });
  }
  if (data.length && !result.size) throw Error();
  return [...result.values()];
}

type SharedSkill = { name: string; description: string; body: string; source: string };
async function library(options: MagpieOptions) {
  const dir = join(root(), "library");
  const skills: SharedSkill[] = [];
  let instructions = "";
  if (!options.skills && !options.instructions) return { skills, instructions };
  const folder = await realpath(dir).catch(missing);
  if (!folder) return { skills, instructions };
  if (options.instructions) {
    const file = join(folder, "instructions.md");
    const info = await lstat(file).catch(missing);
    if (info?.isFile() && info.size <= 128000)
      instructions = (await readFile(file, "utf8")).trim().slice(0, 16000);
  }
  if (options.skills) {
    const base = join(folder, "skills");
    const entries = await readdir(base, { withFileTypes: true }).catch(missing);
    const names = new Set<string>();
    const allowed = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
    for (const entry of entries ?? []) {
      if (!allowed.test(entry.name) || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      const file = await realpath(join(base, entry.name, "SKILL.md")).catch(missing);
      if (!file || dirname(dirname(file)) !== base) continue;
      const info = await lstat(file);
      if (!info.isFile() || info.size > 256000) continue;
      const { fields, body } = frontMatter(await readFile(file, "utf8"));
      const name = fields.name && allowed.test(fields.name) ? fields.name : entry.name;
      if (names.has(name) || !body.trim()) continue;
      names.add(name);
      skills.push({
        name,
        description: (fields.description ?? body.trim().split("\n")[0] ?? "").slice(0, 400),
        body: body.trim().slice(0, 40000),
        source: "Magpie",
      });
    }
  }
  return { skills, instructions };
}
function missing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  return undefined;
}

export class Magpie {
  skills: SharedSkill[] = [];
  instructions = "";
  servers: McpServer[] = [];
  #revision = "";
  #version = "";
  #synced = 0;
  #failure = "";
  #enabled = false;
  #generation = 0;
  #queue = Promise.resolve();
  constructor(
    private host: {
      home?: string;
      pluginFile?: string;
      settings: SettingsStore;
      market: Market;
      changed: () => Promise<void>;
      signed: () => boolean;
      status: () => McpStatus | undefined;
    },
  ) {}
  async view(): Promise<MagpieView> {
    const options = this.host.settings.magpie?.options ?? (await defaults());
    const status = this.host.status();
    const conflict = this.host.settings.mcpServers().some((s) => s.name.toLowerCase() === "magpie");
    return {
      options,
      ...(this.host.pluginFile ? { pluginFile: this.host.pluginFile } : {}),
      connected: !!this.#version,
      ...(this.#version ? { version: this.#version } : {}),
      ...(this.#synced ? { synced: this.#synced } : {}),
      ...(this.#failure ? { failure: this.#failure } : {}),
      models: this.host.settings.integrated.map((p) => p.model),
      skills: this.skills.map((s) => s.name),
      instructions: !!this.instructions,
      managed: this.host.signed(),
      mcp: this.servers.length ? (conflict ? "conflict" : (status?.state ?? "idle")) : "off",
      ...(status?.state === "ready" ? { tools: status.tools } : {}),
    };
  }
  async #revoke(next: MagpieOptions) {
    const { settings } = this.host;
    const old = settings.magpie?.options;
    if (!old) return;
    const kept = { ...old };
    let changed = false;
    for (const key of ["models", "mcp", "skills", "instructions", "auto"] as const) {
      if (old[key] && !next[key]) {
        kept[key] = false;
        changed = true;
      }
    }
    if (!changed) return;
    await settings.setMagpie(kept);
    if (!kept.models) settings.integrated = [];
    if (!kept.mcp) this.servers = [];
    if (!kept.skills) this.skills = [];
    if (!kept.instructions) this.instructions = "";
    await this.host.changed();
  }
  async #clear() {
    this.#generation++;
    this.#revision = "";
    this.#version = "";
    this.#synced = 0;
    this.#failure = "";
    this.host.settings.integrated = [];
    this.skills = [];
    this.instructions = "";
    this.servers = [];
    await this.host.changed();
  }
  async reconcile() {
    const enabled = await this.host.market.integrationAllowed().catch(() => false);
    if (!enabled) {
      this.host.settings.agentModelOnly = !!this.host.settings.magpie?.options.agent;
      if (this.#enabled) {
        this.#enabled = false;
        await this.#clear();
      }
      return;
    }
    if (this.#enabled && !this.host.settings.magpie?.options.agent) return;
    this.#enabled = true;
    if (this.host.settings.magpie) await this.run("sync");
  }
  async tick() {
    const wasEnabled = this.#enabled;
    await this.reconcile();
    const options = this.host.settings.magpie?.options;
    if (wasEnabled && this.#enabled && options?.auto && !options.agent) await this.run("sync");
  }
  async disabledByUser() {
    if (this.host.settings.magpie?.options.agent) await this.run("disconnect");
  }
  async run(action: unknown, input?: unknown): Promise<MagpieView | { error: string }> {
    const task = this.#queue.then(() => this.#run(action, input));
    this.#queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task.catch(() => ({ error: t("magpie.unavailable") }));
  }
  async #agent(options: MagpieOptions, save: boolean) {
    const { market, settings } = this.host;
    const home = this.host.home ?? homedir();
    const generation = this.#generation;
    try {
      if (save && settings.magpie && !settings.magpie.options.agent)
        return { error: t("magpie.agentDisconnect") };
      if (this.host.signed()) throw Error();
      if (save) {
        await settings.setMagpie(options);
        await prepareAgent(home);
      }
      settings.agentModelOnly = true;
      const { profile, skills, instructions, revision, mcp } = await readAgent(
        home,
        options,
        root(),
      );
      if (
        !(await market.integrationAllowed()) ||
        generation !== this.#generation ||
        this.host.signed()
      )
        throw Error();
      if (revision === this.#revision) {
        if (save) await this.host.changed();
        return this.view();
      }
      const active = ++this.#generation;
      const authorized = () =>
        active === this.#generation &&
        !this.host.signed() &&
        JSON.stringify(settings.magpie?.options) === JSON.stringify(options);
      const authorize = async () => {
        if (!authorized()) throw Error();
        const current = await readAgent(home, options, root());
        if (current.revision !== revision || !(await market.integrationAllowed()) || !authorized())
          throw Error();
        return current;
      };
      profile.transport = agentTransport(
        profile.baseUrl,
        async () => (await authorize()).credential,
      );
      this.#revision = revision;
      this.#version = "Agent";
      this.#synced = Date.now();
      this.#failure = "";
      settings.integrated = [profile];
      this.skills = skills;
      this.instructions = instructions;
      this.servers = mcp
        ? [
            {
              id: "kaelvik.magpie",
              name: "Magpie",
              command: mcp.url,
              args: [],
              env: {},
              enabled: true,
              revision,
              headers: async () => {
                try {
                  const checked = (await authorize()).mcp;
                  if (!checked) throw Error();
                  return checked.headers;
                } catch {
                  throw Error(t("magpie.agentError"));
                }
              },
            },
          ]
        : [];
      await this.host.changed();
      await market.reportSync("synced", t("magpie.summary", { models: 1, skills: skills.length }));
      return this.view();
    } catch {
      const error = t("magpie.agentError");
      if (settings.magpie?.options.agent && (this.#revision || !this.#failure)) {
        settings.agentModelOnly = true;
        await this.#clear();
        this.#failure = error;
        await market.reportSync("failed", error);
      }
      return { error };
    }
  }
  async #run(action: unknown, input: unknown): Promise<MagpieView | { error: string }> {
    const { market, settings } = this.host;
    if (action === "disconnect") {
      await this.#clear();
      await settings.setMagpie(undefined);
      settings.agentModelOnly = false;
      await this.host.changed();
      await market.reportSync("disconnected");
      return this.view();
    }
    if (!this.#enabled || !(await market.integrationAllowed())) return { error: t("magpie.off") };
    if (action === "view") {
      const saved = settings.magpie?.options;
      if (saved?.agent) await this.#agent(saved, false);
      return this.view();
    }
    if (action !== "sync" && action !== "detect") return { error: t("main.market.badRequest") };
    const given = input ?? settings.magpie?.options;
    if (!valid(given)) return { error: t("magpie.invalid") };
    const { port, models, skills, instructions, mcp, auto } = given;
    if (given.agent) {
      if (action !== "sync" || !models || auto) return { error: t("magpie.agentError") };
      return this.#agent(
        { agent: true, port, models, skills, instructions, mcp, auto },
        input !== undefined,
      );
    }
    if (settings.magpie?.options.agent) return { error: t("magpie.agentError") };
    const options = { port, models, skills, instructions, mcp, auto };
    if (mcp && this.host.signed() && input !== undefined && !settings.magpie?.options.mcp)
      return { error: t("magpie.policy") };
    const generation = this.#generation;
    let error = t("magpie.saveError");
    try {
      if (action === "sync" && input !== undefined) await this.#revoke(options);
      error = t("magpie.unavailable");
      const hello = await request(port, "/api/hello");
      if (hello?.name !== "magpie" || typeof hello.version !== "string" || !hello.version)
        throw Error();
      const version = hello.version.slice(0, 60);
      if (action === "detect") {
        await market.reportSync("tested");
        return { ...(await this.view()), version };
      }
      error = t("magpie.catalog");
      const list = models ? profiles(port, (await request(port, "/v1/models")).data) : [];
      error = t("magpie.library");
      const resources = await library(options);
      if (!(await market.integrationAllowed()) || generation !== this.#generation)
        return { error: t("magpie.off") };
      error = t("magpie.saveError");
      if (input !== undefined) await settings.setMagpie(options);
      if (generation !== this.#generation) return { error: t("magpie.off") };
      this.#version = version;
      this.#synced = Date.now();
      this.#failure = "";
      settings.integrated = list;
      this.skills = resources.skills;
      this.instructions = resources.instructions;
      this.servers = mcp
        ? [
            {
              id: "kaelvik.magpie",
              name: "Magpie",
              enabled: true,
              command: `${address(port)}/mcp/magpie/hub`,
              args: [],
              env: { Authorization: `Bearer ${identity}` },
            },
          ]
        : [];
      await this.host.changed();
      await market.reportSync(
        "synced",
        t("magpie.summary", { models: list.length, skills: resources.skills.length }),
      );
      return this.view();
    } catch {
      if (generation === this.#generation) {
        if (action !== "detect") this.#failure = error;
        await market.reportSync(action === "detect" ? "testFailed" : "failed", error);
      }
      return { error };
    }
  }
}
