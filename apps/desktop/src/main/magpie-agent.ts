import { createHash } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { frontMatter } from "@kaelvik/agent-runtime";
import type { MagpieOptions } from "../shared.js";
import { t } from "./i18n.js";
import type { ModelProfile } from "./settings.js";

async function check(path: string, directory: boolean) {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return false;
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw Error();
  return true;
}

async function text(path: string, limit: number) {
  if (!(await check(path, false))) return "";
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    const original = await lstat(path);
    if (
      !original.isFile() ||
      relative(path, await realpath(path)) !== "" ||
      original.dev !== stat.dev ||
      original.ino !== stat.ino ||
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > limit
    )
      throw Error();
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== stat.size) throw Error();
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

function tokens(value: unknown) {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 100000000
  );
}

const keyPattern = /^[A-Za-z0-9._~+/-]{1,4096}={0,2}$/;

function router(
  raw: string,
  port: number,
): { url: string; headers: Record<string, string> } | undefined {
  if (!raw) return;
  const { mcpServers } = JSON.parse(raw);
  if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) throw Error();
  if (!Object.keys(mcpServers).length) return;
  const row = mcpServers.magpie;
  const url = `http://127.0.0.1:${port}/mcp/magpie/hub/kaelvik`;
  if (
    Object.keys(mcpServers).length !== 1 ||
    !row ||
    row.url !== url ||
    (row.type !== undefined && row.type !== "http") ||
    Object.keys(row).some((k) => !["url", "type", "headers"].includes(k))
  )
    throw Error();
  const headers: Record<string, string> = {};
  if (row.headers !== undefined) {
    if (!row.headers || typeof row.headers !== "object" || Array.isArray(row.headers))
      throw Error();
    for (const [key, value] of Object.entries(row.headers)) {
      if (
        key.toLowerCase() !== "authorization" ||
        headers.Authorization ||
        typeof value !== "string" ||
        !value.startsWith("Bearer ") ||
        !keyPattern.test(value.slice(7))
      )
        throw Error();
      headers.Authorization = value;
    }
  }
  return { url, headers };
}

export async function prepareAgent(home: string) {
  let dir = await realpath(home);
  for (const name of [".kaelvik", "magpie-agent", "credentials"]) {
    dir = join(dir, name);
    if (!(await check(dir, true))) {
      await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      if (!(await check(dir, true))) throw Error();
    }
  }
}

export async function readAgent(home: string, options: MagpieOptions, libraryDir: string) {
  const parent = join(await realpath(home), ".kaelvik");
  const dir = join(parent, "magpie-agent");
  const credentials = join(dir, "credentials");
  for (const path of [parent, dir, credentials]) {
    if (!(await check(path, true))) throw Error();
  }
  const raw = await text(join(credentials, "model.json"), 16384);
  const { endpoint, token: credential, model, context, output, images } = JSON.parse(raw);
  if (
    endpoint !== `http://127.0.0.1:${options.port}/v1` ||
    typeof credential !== "string" ||
    !keyPattern.test(credential) ||
    typeof model !== "string" ||
    !/^[^\s/]+\/[^\s]+$/u.test(model) ||
    model.length > 256 ||
    Array.from(model).some((c) => c.charCodeAt(0) < 32) ||
    model.includes(credential) ||
    (context != null && !tokens(context)) ||
    (output != null && !tokens(output)) ||
    typeof images !== "boolean"
  )
    throw Error();

  const mcp = options.mcp
    ? router(await text(join(credentials, "mcp.json"), 65536), options.port)
    : undefined;
  const instructions = options.instructions
    ? (await text(join(dir, "instructions.md"), 128000)).trim().slice(0, 16000)
    : "";
  const skills: { name: string; description: string; body: string; source: string }[] = [];
  const base = join(dir, "skills");
  if (options.skills && (await check(base, true))) {
    const entries = await readdir(base);
    if (entries.length > 128) throw Error();
    const allowed = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
    let totalBytes = 0;
    for (const entry of entries.sort()) {
      const path = join(base, entry);
      if (!allowed.test(entry)) continue;
      const stat = await lstat(path);
      let folder = path;
      if (stat.isSymbolicLink()) {
        folder = await realpath(path);
        const library = join(libraryDir, "library", "skills");
        if (
          relative(library, await realpath(library)) ||
          relative(library, dirname(folder)) ||
          !allowed.test(relative(library, folder))
        )
          throw Error();
      } else if (!stat.isDirectory()) continue;
      const content = await text(join(folder, "SKILL.md"), 256000);
      totalBytes += Buffer.byteLength(content);
      if (totalBytes > 2 * 1024 * 1024) throw Error();
      const { fields, body } = frontMatter(content);
      if (!body.trim()) continue;
      const name = fields.name && allowed.test(fields.name) ? fields.name : entry;
      if (skills.some((skill) => skill.name === name)) throw Error();
      skills.push({
        name,
        description: (fields.description ?? body.trim().split("\n")[0] ?? "").slice(0, 400),
        body: body.trim().slice(0, 40000),
        source: "Magpie",
      });
    }
  }
  const resources = JSON.stringify({ skills, instructions });
  const routerKey = mcp?.headers.Authorization?.slice(7);
  if (
    resources.includes(credential) ||
    (routerKey && (resources.includes(routerKey) || model.includes(routerKey)))
  )
    throw Error();
  const revision = createHash("sha256")
    .update(JSON.stringify([raw, resources, mcp ?? null, options]))
    .digest("hex");
  const profile: ModelProfile = {
    id: `magpie:agent:${model}`,
    name: `Magpie · ${model}`,
    model,
    baseUrl: endpoint,
    apiKey: "",
    contextTokens: context ?? 128000,
    ...(output == null ? {} : { maxOutputTokens: output }),
    vision: images,
  };
  return { revision, profile, skills, instructions, mcp, credential: credential as string };
}

export function agentTransport(endpoint: string, authorize: () => Promise<string>): typeof fetch {
  return async (url, init) => {
    try {
      if (url !== `${endpoint}/chat/completions` || init?.method !== "POST") throw Error();
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${await authorize()}`);
      const response = await fetch(url, { ...init, headers, redirect: "error" });
      if (response.ok) return response;
      await response.body?.cancel();
      return new Response(null, { status: response.status });
    } catch {
      throw Error(t("magpie.agentError"));
    }
  };
}
