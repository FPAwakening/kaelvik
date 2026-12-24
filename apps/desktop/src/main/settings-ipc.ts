import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  type CoreGateway,
  frontMatter,
  type Hook,
  loadCommands,
  loadHooks,
  loadProjectVerify,
  mergeStatus,
  parseLanguageServers,
  readMemoryRules,
  saveLanguageServers,
  saveMemoryRules,
} from "@kaelvik/agent-runtime";
import { Redactor } from "@kaelvik/protocol";
import { app, dialog } from "electron";
import type { ExtensionInput, ExtensionItem } from "../shared.js";
import { EXTENSION_NAME } from "../skill-source.js";
import { ctx, emit, handle } from "./context.js";
import type { Host } from "./host.js";
import { t } from "./i18n.js";
import type { ModelProfileInput, SettingsStore } from "./settings.js";
import { resolveDlp } from "./settings.js";
import { exportSkillSource } from "./skill-export.js";

export { EXTENSION_NAME };

/** Settings, extensions, verification, hooks, language servers and permissions — the pages under 设置. */
export function registerSettingsIpc(host: Host): void {
  const { settings } = host;

  /** The skills and `/commands` on disk, each tagged with where it was found. Earlier directories win, like at run time. */
  async function listExtensions(): Promise<ExtensionItem[]> {
    const items: ExtensionItem[] = [];
    for (const kind of ["skills", "commands", "agents"] as const) {
      const singular =
        kind === "skills"
          ? ("skill" as const)
          : kind === "commands"
            ? ("command" as const)
            : ("agent" as const);
      for (const dir of host.extensionDirs(kind)) {
        const scope = dir.source === "project" ? ("project" as const) : ("personal" as const);
        for (const entry of await readdir(dir.path, { withFileTypes: true }).catch(() => [])) {
          const file =
            kind === "skills"
              ? entry.isDirectory() && EXTENSION_NAME.test(entry.name)
                ? join(dir.path, entry.name, "SKILL.md")
                : undefined
              : entry.isFile() && entry.name.endsWith(".md")
                ? join(dir.path, entry.name)
                : undefined;
          if (file === undefined) continue;
          const name = kind === "skills" ? entry.name : entry.name.replace(/\.md$/i, "");
          if (!EXTENSION_NAME.test(name) || items.some((item) => item.name === name)) continue;
          const text = await readFile(file, "utf8").catch(() => undefined);
          if (text === undefined) continue;
          const { fields, body } = frontMatter(text);
          items.push({
            kind: singular,
            name,
            description: (fields.description ?? body.trim().split("\n")[0] ?? "").slice(0, 400),
            body: body.trim().slice(0, 40_000),
            scope,
            dir: dir.path,
            ...(singular === "agent" && fields.tools !== undefined ? { tools: fields.tools } : {}),
          });
        }
      }
    }
    return items;
  }

  /** The directory of a scope a file may be written to: `.kaelvik` in the project, or the app's own data directory. */
  function extensionBase(scope: "project" | "personal"): string | undefined {
    return scope === "project"
      ? ctx().workspace === undefined
        ? undefined
        : join(ctx().workspace ?? "", ".kaelvik")
      : app.getPath("userData");
  }

  /** The file a saved extension lives at, under its scope's canonical directory. */
  function extensionFile(
    kind: "skill" | "command" | "agent",
    scope: "project" | "personal",
    name: string,
  ): string | undefined {
    const base = extensionBase(scope);
    if (base === undefined) return undefined;
    return kind === "skill"
      ? join(base, "skills", name, "SKILL.md")
      : join(base, kind === "agent" ? "agents" : "commands", `${name}.md`);
  }

  /** Removes `<dir>/<name>(/SKILL)?.md` when `dir` is one of the directories extensions are read from. */
  async function removeExtension(
    kind: "skill" | "command" | "agent",
    name: string,
    dir: string,
  ): Promise<void> {
    const known = host
      .extensionDirs(kind === "skill" ? "skills" : kind === "agent" ? "agents" : "commands")
      .map((each) => resolve(each.path));
    if (!EXTENSION_NAME.test(name) || !known.includes(resolve(dir))) return;
    const file = kind === "skill" ? join(dir, name, "SKILL.md") : join(dir, `${name}.md`);
    await rm(file, { force: true });
    // A skill is its own directory; leave it empty and it still counts.
    if (kind === "skill") await rm(dirname(file), { force: true }).catch(() => {});
  }

  handle("settings:get", () => host.settingsView());
  const memoryRoots = () => {
    const root = ctx().workspace;
    return root === undefined ? [] : [root, ...host.linked.of(root)];
  };
  handle("memory:rules", async () =>
    readMemoryRules(app.getPath("userData"), memoryRoots()).catch(() =>
      t("set.memRule.unreadable"),
    ),
  );
  handle("memory:saveRules", async (revision: unknown, draft: unknown) => {
    try {
      return await saveMemoryRules(app.getPath("userData"), memoryRoots(), revision, draft);
    } catch (error) {
      return t(
        error instanceof Error && error.message === "stale"
          ? "set.memRule.stale"
          : "set.memRule.invalid",
      );
    }
  });
  handle("memory:get", async () => {
    const file = host.userMemoryPath();
    const text = await readFile(file, "utf8").catch(() => "");
    return { file, text };
  });
  handle("memory:save", async (raw: unknown) => {
    const text = typeof raw === "string" ? raw : "";
    const file = host.userMemoryPath();
    try {
      if (text.trim() === "") await rm(file, { force: true });
      else await writeFile(file, text, "utf8");
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  });
  handle("commands:list", async () =>
    (await loadCommands(host.extensionDirs("commands"))).map(({ name, description }) => ({
      name,
      description,
    })),
  );

  handle("extensions:list", listExtensions);
  handle("extensions:exportSkillSource", (raw: unknown) =>
    exportSkillSource(raw, async (id) => {
      const shown = ctx().window;
      if (shown === undefined || shown.isDestroyed()) return undefined;
      const picked = await dialog.showOpenDialog(shown, {
        title: t("set.skillSource.choose", { id }),
        properties: ["openDirectory", "createDirectory"],
      });
      return picked.canceled ? undefined : picked.filePaths[0];
    }),
  );
  handle("extensions:save", async (raw: unknown) => {
    const given = raw as ExtensionInput;
    const name = given.name.trim();
    if (!EXTENSION_NAME.test(name)) {
      return t("main.ext.nameRule");
    }
    if (given.body.trim() === "") return t("main.ext.bodyEmpty");
    const file = extensionFile(given.kind, given.scope, name);
    if (file === undefined) return t("main.ext.noProject");
    // A specialist's tools: names only, as the loader accepts them.
    const tools =
      given.kind === "agent" && typeof given.tools === "string"
        ? given.tools
            .split(",")
            .map((tool) => tool.trim())
            .filter((tool) => /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(tool) || tool === "*")
            .join(", ")
        : "";
    const description = given.description.replace(/[\r\n]+/g, " ").trim();
    const text = `---\ndescription: ${description}\n${tools === "" ? "" : `tools: ${tools}\n`}---\n\n${given.body.trim()}\n`;
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, text, "utf8");
      if (given.previous !== undefined) {
        const old =
          given.kind === "skill"
            ? join(given.previous.dir, given.previous.name, "SKILL.md")
            : join(given.previous.dir, `${given.previous.name}.md`);
        if (resolve(old) !== resolve(file)) {
          await removeExtension(given.kind, given.previous.name, given.previous.dir);
        }
      }
      return await listExtensions();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  });
  handle("extensions:delete", async (raw: unknown) => {
    const { kind, name, dir } = raw as {
      kind: "skill" | "command" | "agent";
      name: string;
      dir: string;
    };
    await removeExtension(kind, name, dir);
    return listExtensions();
  });
  handle("settings:save", async (input: unknown) => {
    try {
      const given = input as Parameters<SettingsStore["save"]>[0] & {
        server?: { url: string; policyKey: string };
      };
      await settings.save(given);
      await host.syncMcp();
      if (given.server !== undefined) {
        const problem = host.writeServer(given.server);
        if (problem !== undefined) return problem;
      }
      const view = host.settingsView();
      host.applyCrashUploads();
      host.applyHotkey();
      emit({ type: "info", info: host.info() });
      const changed =
        view.server.url !== host.serverAtStart.url ||
        view.server.policyKey !== host.serverAtStart.policyKey ||
        view.crash.url !== host.crashUrlAtStart();
      return { ...view, ...(changed ? { restartNeeded: true } : {}) };
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  });
  handle("dlp:set", async (input: unknown) => {
    try {
      const given = input as {
        scope?: unknown;
        restore?: unknown;
        rules?: { disabled?: string[]; custom?: unknown[]; domains?: unknown };
      };
      await settings.saveDlp({
        scope: typeof given.scope === "string" ? given.scope : "",
        restore: given.restore === true,
        ...(given.rules === undefined
          ? {}
          : {
              rules: {
                ...(given.rules.disabled === undefined ? {} : { disabled: given.rules.disabled }),
                ...(given.rules.custom === undefined ? {} : { custom: given.rules.custom }),
                ...(given.rules.domains === undefined ? {} : { domains: given.rules.domains }),
              },
            }),
      });
      return host.settingsView();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  });
  // The rules editor's live check: run a sample through a throwaway redactor
  // built from the candidate mode — nothing is saved or sent anywhere.
  handle("dlp:preview", (input: unknown) => {
    try {
      const given = input as {
        text?: unknown;
        scope?: unknown;
        restore?: unknown;
        rules?: { disabled?: string[]; custom?: unknown[]; domains?: string[] };
      };
      const scope =
        given.scope === "off" || given.scope === "secrets" || given.scope === "full"
          ? given.scope
          : "full";
      const custom = (Array.isArray(given.rules?.custom) ? given.rules.custom : []).flatMap(
        (entry) => {
          if (typeof entry !== "object" || entry === null) return [];
          const rule = entry as {
            name?: unknown;
            pattern?: unknown;
            group?: unknown;
            insensitive?: unknown;
          };
          if (typeof rule.name !== "string" || typeof rule.pattern !== "string") return [];
          return [
            {
              name: rule.name,
              pattern: rule.pattern,
              ...(typeof rule.group === "number" ? { group: rule.group } : {}),
              ...(rule.insensitive === true ? { insensitive: true } : {}),
            },
          ];
        },
      );
      // The preview shows what a run would actually do: the signed policy's
      // combine mode is applied on top of the candidate personal rules.
      const mode = resolveDlp(host.policy().dlp, {
        scope,
        restore: given.restore === true,
        rules: {
          disabled: Array.isArray(given.rules?.disabled)
            ? given.rules.disabled.filter((id): id is string => typeof id === "string")
            : [],
          custom,
          domains: Array.isArray(given.rules?.domains)
            ? given.rules.domains.filter((host): host is string => typeof host === "string")
            : [],
        },
      });
      const redactor = new Redactor(mode);
      const masked = redactor.mask(
        typeof given.text === "string" ? given.text : "",
        mode.domains ?? [],
      );
      return { text: masked.text, count: masked.count };
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  });
  handle("hotkey:set", async (input: unknown) => {
    try {
      const given = input as { enabled?: unknown; accelerator?: unknown };
      await settings.saveHotkey({
        enabled: given.enabled === true,
        accelerator: typeof given.accelerator === "string" ? given.accelerator : "",
      });
      host.applyHotkey();
      return host.settingsView();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  });
  handle("network:set", async (input: unknown) => {
    try {
      const given = input as { text?: unknown };
      await settings.saveNetworkAllow(typeof given.text === "string" ? given.text : "");
      await host.spreadNetworkAllowance();
      return host.settingsView();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  });
  handle("browser:set", async (input: unknown) => {
    try {
      const given = input as {
        persist?: unknown;
        open?: { agent?: unknown; human?: unknown };
      };
      // Partial updates: either side absent keeps what is stored.
      const patch: {
        persist?: boolean;
        open?: { agent?: boolean; human?: boolean };
      } = {};
      if (typeof given.persist === "boolean") patch.persist = given.persist;
      if (typeof given.open === "object" && given.open !== null) {
        patch.open = {
          ...(typeof given.open.agent === "boolean" ? { agent: given.open.agent } : {}),
          ...(typeof given.open.human === "boolean" ? { human: given.open.human } : {}),
        };
      }
      const changed = patch.persist !== undefined && settings.browserPersist !== patch.persist;
      await settings.saveBrowser(patch);
      if (changed) host.resetAgentBrowser();
      if (patch.open !== undefined) await host.spreadNetworkAllowance();
      return host.settingsView();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  });
  handle("settings:use", async (id: unknown) => {
    if (host.orgModel() !== undefined && host.account.token !== undefined) {
      // Under the gateway the choice is among the organization's models; the server checks it again.
      if (typeof id === "string" && host.orgModel()?.models.some((item) => item.id === id)) {
        host.setGatewayChoice(id);
      }
    } else if (typeof id === "string") {
      // The client for the run in progress has already been created, so changing
      // the assignment cannot disturb it; the choice takes effect on the next message.
      if (id === "auto") await settings.setAuto(true);
      else await settings.assign("main", id);
    }
    const fresh = host.info();
    emit({ type: "info", info: fresh });
    return fresh;
  });
  handle("settings:test", async (input: unknown) => {
    const given = input as ModelProfileInput;
    // A key left blank means the one already stored for this profile.
    const apiKey =
      given.apiKey?.trim() ||
      (given.id === undefined ? "" : (settings.byId(given.id)?.apiKey ?? ""));
    if (!given.baseUrl?.trim() || !given.model?.trim() || apiKey === "") {
      return t("main.model.needFields");
    }
    const client = host.clientFor({
      baseUrl: given.baseUrl.trim(),
      model: given.model.trim(),
      apiKey,
      // Tested the way it will be used.
      ...(given.protocol === "anthropic" || given.protocol === "openai-responses"
        ? { protocol: given.protocol }
        : {}),
    });
    try {
      const request = {
        system: "Reply with the single word: ok",
        messages: [{ role: "user" as const, content: "ping" }],
        tools: [],
      };
      for await (const event of client.stream(request, AbortSignal.timeout(30_000))) {
        if (event.type === "finish") break;
      }
      return null;
    } catch (error) {
      return error instanceof Error ? error.message.slice(0, 300) : String(error);
    }
  });
  // The model picker lists what the service offers, so nobody has to type ids.
  handle("settings:listModels", async (input: unknown) => {
    const given = input as ModelProfileInput;
    const apiKey =
      given.apiKey?.trim() ||
      (given.id === undefined ? "" : (settings.byId(given.id)?.apiKey ?? ""));
    if (!given.baseUrl?.trim() || apiKey === "") {
      return { error: t("main.model.testNeed") };
    }
    // Both protocols answer `GET {baseUrl}/models` with `{data: [{id}]}`, only the headers differ.
    const url = `${given.baseUrl.trim().replace(/\/+$/, "")}/models`;
    const headers: Record<string, string> =
      given.protocol === "anthropic"
        ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
        : { authorization: `Bearer ${apiKey}` };
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        return { error: t("main.model.listStatus", { status: response.status }) };
      }
      const body = (await response.json()) as { data?: { id?: string }[] };
      const models = (body.data ?? [])
        .map((entry) => entry.id ?? "")
        .filter((id) => id !== "")
        .sort();
      return models.length > 0 ? { models } : { error: t("main.model.noList") };
    } catch (error) {
      return { error: error instanceof Error ? error.message.slice(0, 300) : String(error) };
    }
  });
  handle("verify:get", async () => {
    const project =
      ctx().workspace === undefined ? undefined : loadProjectVerify(ctx().workspace ?? "");
    return {
      settings: await host.verifyStore.get(),
      ...(project === undefined ? {} : { project }),
    };
  });
  handle("verify:save", async (raw: unknown) => host.verifyStore.save(raw));
  handle("hooks:get", async () => {
    const policy = await ctx()
      .gateway?.policy()
      .catch(() => undefined);
    return { own: await loadHooks(app.getPath("userData")), org: policy?.hooks ?? [] };
  });
  handle("hooks:save", async (raw: unknown) => {
    if (!Array.isArray(raw) || raw.length > 20) return t("main.hooks.max");
    const hooks: Hook[] = [];
    for (const item of raw as { event?: unknown; match?: unknown; command?: unknown }[]) {
      if (
        ![
          "before_tool",
          "after_tool",
          "stop",
          "prompt",
          "session_start",
          "pre_compact",
          "subagent_stop",
        ].includes(item.event as string)
      )
        return t("main.hooks.badEvent");
      if (
        typeof item.command !== "string" ||
        item.command.trim() === "" ||
        item.command.length > 1000
      ) {
        return t("main.hooks.needCommand");
      }
      if (item.match !== undefined && (typeof item.match !== "string" || item.match.length > 200)) {
        return t("main.hooks.matchTooLong");
      }
      hooks.push({
        event: item.event as Hook["event"],
        ...(typeof item.match === "string" && item.match.trim() !== ""
          ? { match: item.match.trim() }
          : {}),
        command: item.command.trim(),
      });
    }
    await writeFile(
      join(app.getPath("userData"), "hooks.json"),
      JSON.stringify({ hooks }, null, 2),
      "utf8",
    );
    await ctx()
      .gateway?.recordExtension("hooks.json", "updated", `${hooks.length} hooks`)
      .catch(() => undefined);
    return undefined;
  });
  handle("lsp:get", async () => {
    const reports = await Promise.all(
      host.cores().map((core) => core.lspStatus().catch(() => undefined)),
    );
    return {
      settings: await host.languageServers(),
      servers: mergeStatus(reports.filter((report) => report !== undefined)),
    };
  });
  handle("lsp:save", async (raw: unknown) => {
    const parsed = parseLanguageServers(raw);
    if (typeof parsed === "string") return parsed;
    await saveLanguageServers(host.languageServersFile, parsed);
    host.setLanguageServers(Promise.resolve(parsed));
    await Promise.all(host.cores().map((core) => host.giveLanguageServers(core)));
    await ctx()
      .gateway?.recordExtension(
        "language-servers.json",
        "updated",
        `${parsed.enabled ? "on" : "off"}, ${parsed.servers.length} override(s)`,
      )
      .catch(() => undefined);
    return undefined;
  });
  handle("permissions:get", async () => {
    await host.permissions.load();
    const inForce = await ctx()
      .gateway?.rules()
      .catch(() => undefined);
    return {
      workspace: ctx().workspace ?? "",
      user: host.permissions.user(),
      project: host.permissions.project(ctx().workspace ?? ""),
      org: {
        rules: (inForce?.rules ?? []).filter((rule) => rule.layer === "org"),
        protected: (inForce?.protected ?? []).filter((entry) => entry.layer === "org"),
        localAllow: inForce?.localAllow ?? true,
      },
    };
  });
  handle("permissions:save", async (scope: unknown, layer: unknown, change: unknown) => {
    if (scope !== "user" && scope !== "project") return "unknown layer";
    if (scope === "project" && ctx().workspace === undefined) return "no project is open";
    const problem = await host.permissions.set(
      scope === "user" ? "user" : { project: ctx().workspace ?? "" },
      layer,
    );
    if (problem !== undefined) return problem;
    await host.spreadRules(
      `${scope === "user" ? "personal" : "project"} rules: ${typeof change === "string" ? change.slice(0, 200) : "edited"}`,
    );
    return undefined;
  });
  handle("permissions:explain", async (kind: unknown, value: unknown) => {
    if (ctx().gateway === undefined || typeof value !== "string")
      return { error: "no project is open" };
    const known = ["command", "path", "tool", "mcp"] as const;
    const which = known.find((name) => name === kind) ?? "command";
    try {
      return await (ctx().gateway as CoreGateway).explainRules(which, value.slice(0, 2000));
    } catch (error) {
      return { error: (error as Error).message };
    }
  });
  handle("permissions:preview", async (pattern: unknown) => {
    if (ctx().gateway === undefined || typeof pattern !== "string") return { files: [], total: 0 };
    try {
      return await (ctx().gateway as CoreGateway).previewProtected(pattern.slice(0, 300));
    } catch (error) {
      return { files: [], total: 0, error: (error as Error).message };
    }
  });
  handle("policy:get", () => host.policy());
}
