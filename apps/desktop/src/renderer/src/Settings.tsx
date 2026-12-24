import type { MessageKey } from "@kaelvik/i18n";
import { BUILTIN_RULES } from "@kaelvik/protocol";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import type { McpStatus, ModelRole, PolicyInfo, SettingsView } from "../../shared.js";
import { fuzzyMatch } from "./fuzzy.js";
import { Hooks } from "./Hooks.js";
import { Icon, type IconName } from "./Icon.js";
import { useT } from "./i18n.js";
import { LanguageServers } from "./LanguageServers.js";
import { LinkedDirs } from "./LinkedDirs.js";
import { McpReferences } from "./McpReferences.js";
import { MemorySettings } from "./MemorySettings.js";
import { hasPlaceholder, MCP_TEMPLATES, templateName } from "./mcpTemplates.js";
import { OrgWizard } from "./OrgWizard.js";
import { Permissions } from "./Permissions.js";
import { PickMenu, PickSelect } from "./PickMenu.js";
import { SkillSettings } from "./SettingsSkills.js";
import { SubagentSettings } from "./SubagentSettings.js";
import { Verify } from "./Verify.js";

/** The settings centre's categories, with the words a search matches. */
export const SETTING_GROUPS = [
  { key: "model", label: "set.g.model", words: "set.g.model.words" },
  { key: "search", label: "set.g.search", words: "set.g.search.words" },
  { key: "org", label: "set.g.org", words: "set.g.org.words" },
  { key: "skills", label: "set.g.skills", words: "set.g.skills.words" },
  { key: "mcp", label: "set.g.mcp", words: "set.g.mcp.words" },
  { key: "automation", label: "set.g.automation", words: "set.g.automation.words" },
  { key: "permissions", label: "set.g.permissions", words: "set.g.permissions.words" },
  { key: "keys", label: "set.g.keys", words: "set.g.keys.words" },
] as const;
type GroupKey = (typeof SETTING_GROUPS)[number]["key"];
// Crash reporting lives under automation but is saved with the shared settings.
const SAVE_GROUPS: readonly GroupKey[] = ["model", "search", "org", "mcp", "automation"];

const GROUP_ICONS: Record<GroupKey, IconName> = {
  model: "spark",
  search: "search",
  org: "folder",
  skills: "grid",
  mcp: "terminal",
  automation: "clock",
  permissions: "lock",
  keys: "sliders",
};

const PROVIDER_PRESETS: readonly {
  id: string;
  label: MessageKey;
  name: string;
  baseUrl: string;
  model: string;
  protocol: "openai" | "anthropic" | "openai-responses";
  contextTokens: number;
  vision?: boolean;
}[] = [
  {
    id: "openai",
    label: "set.preset.openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1",
    protocol: "openai-responses",
    contextTokens: 400000,
    vision: true,
  },
  {
    id: "anthropic",
    label: "set.preset.anthropic",
    name: "Claude",
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-4-20250514",
    protocol: "anthropic",
    contextTokens: 200000,
    vision: true,
  },
  {
    id: "deepseek",
    label: "set.preset.deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    protocol: "openai",
    contextTokens: 128000,
  },
  {
    id: "qwen",
    label: "set.preset.qwen",
    name: "Qwen",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
    protocol: "openai",
    contextTokens: 128000,
  },
  {
    id: "glm",
    label: "set.preset.glm",
    name: "GLM",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-plus",
    protocol: "openai",
    contextTokens: 128000,
  },
  {
    id: "kimi",
    label: "set.preset.kimi",
    name: "Kimi",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "kimi-k2-0711-preview",
    protocol: "openai",
    contextTokens: 128000,
  },
  {
    id: "openrouter",
    label: "set.preset.openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "anthropic/claude-sonnet-4",
    protocol: "openai",
    contextTokens: 200000,
    vision: true,
  },
  {
    id: "ollama",
    label: "set.preset.ollama",
    name: "Local",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5-coder:14b",
    protocol: "openai",
    contextTokens: 64000,
  },
];

function trimEndpointSuffix(url: string): string | undefined {
  const trimmed = url.trim();
  const match = /^(https?:\/\/.+?)\/(?:chat\/completions|messages|responses)\/?$/i.exec(trimmed);
  return match?.[1];
}

/** The keyboard shortcuts the app answers to, shown on the settings page. */
export const SHORTCUTS: [string, MessageKey][] = [
  ["Ctrl/⌘ + K", "set.sc.palette"],
  ["Ctrl/⌘ + N", "set.sc.new"],
  ["Ctrl/⌘ + O", "app.pal.projects"],
  ["Ctrl/⌘ + L", "panel.preview.focus"],
  ["Ctrl/⌘ + Shift + L", "set.sc.composer"],
  ["Ctrl/⌘ + ,", "set.sc.settings"],
  ["Esc", "set.sc.esc"],
  ["Enter", "set.sc.enter"],
  ["/", "set.sc.slash"],
  ["@", "set.sc.mention"],
];

/** A short explanation behind a "?" so the page stays compact. */
export function Tip({ children }: { children: React.ReactNode }) {
  const t = useT();
  const id = useId();
  return (
    <button type="button" className="tip" aria-label={t("set.help")} aria-describedby={id}>
      ?
      <span className="tip-bubble" id={id} role="tooltip">
        {children}
      </span>
    </button>
  );
}

/**
 * A model card's advanced section. It opens by itself once the card carries an
 * advanced value, and after that stays however the person left it — clearing
 * the last advanced value must not fold the section around the checkbox they
 * are looking at.
 */
function AdvancedDetails({ autoOpen, children }: { autoOpen: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(autoOpen);
  useEffect(() => {
    if (autoOpen) setOpen(true);
  }, [autoOpen]);
  return (
    <details
      className="model-advanced"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      {children}
    </details>
  );
}

/** Context sizes offered in the picker; anything else stays possible as a custom number. */
const CONTEXT_SIZES = [32000, 64000, 128000, 200000, 256000, 400000, 1000000, 2000000];
const formatTokens = (tokens: number) =>
  tokens >= 1000000 ? `${tokens / 1000000}M` : `${tokens / 1000}K`;

/** A model as it is being edited. `key` is only what was typed now; a stored key is never shown. */
interface Draft {
  /** The stored profile's id, or a placeholder for one not saved yet. */
  ref: string;
  stored: boolean;
  name: string;
  baseUrl: string;
  model: string;
  key: string;
  hasKey: boolean;
  contextTokens: number;
  effort?: "" | "low" | "medium" | "high";
  vision?: boolean;
  protocol?: "openai" | "anthropic" | "openai-responses";
  maxOutputTokens?: number | undefined;
  inputPrice?: number | undefined;
  outputPrice?: number | undefined;
  cacheReadPrice?: number | undefined;
  cacheWritePrice?: number | undefined;
  /** The outcome of the last connection test, if one was run. */
  test?: { ok: boolean; text: string };
  /** Model ids fetched from the service, or why they could not be fetched. */
  catalog?: { models?: string[]; error?: string };
  /** The context window is a number typed by hand rather than a preset. */
  contextCustom?: boolean;
}

const ROLES: { role: ModelRole; label: MessageKey; hint: MessageKey }[] = [
  { role: "main", label: "set.role.main", hint: "set.role.main.hint" },
  { role: "summary", label: "set.role.summary", hint: "set.role.summary.hint" },
  { role: "explore", label: "set.role.explore", hint: "set.role.explore.hint" },
  { role: "quick", label: "set.role.quick", hint: "set.role.quick.hint" },
  { role: "embedding", label: "set.role.embedding", hint: "set.role.embedding.hint" },
];

/** An external tool server as it is being edited. */
interface ServerDraft {
  ref: string;
  stored: boolean;
  name: string;
  commandLine: string;
  env: string;
  envKeys: string[];
  enabled: boolean;
  /** The workspace subdirectory the server is confined to; "" means the whole workspace. */
  dir: string;
  /** The server's own network allowlist, one destination per line; "" means the command rules. */
  network: string;
  status: McpStatus;
  tools?: { name: string; description: string }[];
  /** What a template said it needs, until saved. */
  note?: string;
}

let fresh = 0;
const blank = (): Draft => ({
  ref: `new:${fresh++}`,
  stored: false,
  name: "",
  baseUrl: "",
  model: "",
  key: "",
  hasKey: false,
  contextTokens: 128000,
});

/** The person's own models and which does what. Saved encrypted on this machine. */
export function Settings({
  viaGateway,
  onSaved,
  focus,
}: {
  viaGateway: boolean;
  onSaved: () => void;
  /** A group to bring into view, from the command palette; a new object each time. */
  focus?: { key: string } | undefined;
}) {
  const t = useT();
  const page = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState("");
  const [selectedGroup, setSelectedGroup] = useState<GroupKey | null>(null);
  const [collapsedModels, setCollapsedModels] = useState<Record<string, boolean>>({});
  const selectGroup = useCallback((key: GroupKey | null) => {
    setFilter("");
    setSelectedGroup(key);
    page.current?.scrollTo(0, 0);
  }, []);
  useEffect(() => {
    if (focus === undefined) return;
    const mapped = focus.key === "tools" ? "mcp" : focus.key;
    const group = SETTING_GROUPS.find(({ key }) => key === mapped);
    if (group !== undefined) selectGroup(group.key);
  }, [focus, selectGroup]);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [roles, setRoles] = useState<Record<ModelRole, string>>({
    main: "",
    summary: "",
    explore: "",
    quick: "",
    embedding: "",
  });
  const [backups, setBackups] = useState<Record<ModelRole, string[]>>({
    main: [],
    summary: [],
    explore: [],
    quick: [],
    embedding: [],
  });
  const [servers, setServers] = useState<ServerDraft[]>([]);
  const [search, setSearch] = useState({ provider: "", url: "", key: "", hasKey: false });
  const [budgets, setBudgets] = useState({
    sessionTokens: 0,
    dailyTokens: 0,
    sessionCost: 0,
    dailyCost: 0,
  });
  const [crash, setCrash] = useState({ enabled: false, url: "" });
  const [dlp, setDlp] = useState<SettingsView["dlp"]>({
    scope: "full",
    restore: true,
    rules: { disabled: [], custom: [], domains: [] },
  });
  /** Set while a signed policy fixes the rule: the mode control is shown read-only, and its `rules.combine` decides how much of the rules editor stays editable. */
  const [dlpManaged, setDlpManaged] = useState<PolicyInfo["dlp"]>();
  const [dlpNotice, setDlpNotice] = useState<string>();
  const [dlpSample, setDlpSample] = useState("");
  const [dlpPreview, setDlpPreview] = useState<{ text: string; count: number } | string>();
  const [hotkey, setHotkey] = useState({ enabled: false, accelerator: "" });
  const [hotkeyNotice, setHotkeyNotice] = useState<string>();
  const [browser, setBrowser] = useState({ persist: true, openAgent: false, openHuman: false });
  /** The organization's pin per dimension: enforced or open locks the toggle, member leaves it. */
  const [browserNetPin, setBrowserNetPin] = useState<PolicyInfo["browserNetwork"]>();
  const [browserNotice, setBrowserNotice] = useState<string>();
  const [networkAllow, setNetworkAllow] = useState("");
  const [networkNotice, setNetworkNotice] = useState<string>();
  const [networkSigned, setNetworkSigned] = useState(false);
  const [server, setServer] = useState({ url: "", policyKey: "" });
  const [restart, setRestart] = useState(false);
  const [persistent, setPersistent] = useState(true);
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();
  const [saving, setSaving] = useState(false);
  const query = filter.trim().toLowerCase();
  const shown = SETTING_GROUPS.filter(
    (group) => query === "" || fuzzyMatch(`${t(group.label)} ${t(group.words)}`, query),
  );
  const visible = (key: GroupKey) =>
    query === ""
      ? selectedGroup === null || selectedGroup === key
      : shown.some((g) => g.key === key);

  const show = useCallback((view: SettingsView) => {
    setDrafts(view.models.map((model) => ({ ...model, ref: model.id, stored: true, key: "" })));
    setRoles(view.roles);
    setBackups(view.backups);
    setServers(view.mcp.map((server) => ({ ...server, ref: server.id, stored: true, env: "" })));
    setSearch({ ...view.search, key: "" });
    setBudgets(view.budgets);
    setCrash(view.crash);
    setDlp(view.dlp);
    setHotkey(view.hotkey);
    setBrowser(view.browser);
    setNetworkAllow(view.networkAllow);
    setServer(view.server);
    setRestart(view.restartNeeded === true);
    setPersistent(view.persistent);
  }, []);
  useEffect(() => {
    void window.kaelvik.settings().then(show);
    void window.kaelvik.policy().then((info) => {
      setDlpManaged(info.dlp);
      setNetworkSigned(info.signed);
      setBrowserNetPin(info.browserNetwork);
    });
  }, [show]);
  // A tool server's start settles after the save that launched it: its status
  // arrives through the info event and is merged without touching the drafts
  // being edited.
  useEffect(
    () =>
      window.kaelvik.onEvent((event) => {
        if (event.type !== "info") return;
        void window.kaelvik.settings().then((view) => {
          const live = new Map(view.mcp.map((server) => [server.id, server.status]));
          setServers((held) =>
            held.map((server) =>
              server.stored ? { ...server, status: live.get(server.ref) ?? server.status } : server,
            ),
          );
        });
      }),
    [],
  );

  const change = (ref: string, patch: Partial<Draft>) =>
    setDrafts((held) =>
      held.map((draft) => {
        if (draft.ref !== ref) return draft;
        const next = { ...draft, ...patch };
        // Results describe the configuration they were produced with: editing the
        // address, key or protocol invalidates the pulled catalog, and editing
        // anything invalidates the connection test, so neither may stay on screen.
        const editsConnection = "baseUrl" in patch || "key" in patch || "protocol" in patch;
        const editsAnything = Object.keys(patch).some((key) => key !== "catalog" && key !== "test");
        if (editsConnection && !("catalog" in patch)) delete next.catalog;
        if (editsAnything && !("test" in patch)) delete next.test;
        return next;
      }),
    );

  const input = (draft: Draft) => ({
    ...(draft.stored ? { id: draft.ref } : {}),
    name: draft.name,
    baseUrl: draft.baseUrl,
    model: draft.model,
    apiKey: draft.key,
    contextTokens: draft.contextTokens,
    effort: draft.effort ?? "",
    vision: draft.vision === true,
    protocol: draft.protocol ?? "openai",
    ...(draft.maxOutputTokens === undefined ? {} : { maxOutputTokens: draft.maxOutputTokens }),
    ...(draft.inputPrice === undefined ? {} : { inputPrice: draft.inputPrice }),
    ...(draft.outputPrice === undefined ? {} : { outputPrice: draft.outputPrice }),
    ...(draft.cacheReadPrice === undefined ? {} : { cacheReadPrice: draft.cacheReadPrice }),
    ...(draft.cacheWritePrice === undefined ? {} : { cacheWritePrice: draft.cacheWritePrice }),
  });

  const save = async () => {
    const unfinished = servers.find(
      (server) =>
        server.enabled && (hasPlaceholder(server.commandLine) || hasPlaceholder(server.env)),
    );
    if (unfinished !== undefined) {
      setNotice({ ok: false, text: t("set.mcp.unfinished", { name: unfinished.name }) });
      return;
    }
    // Positions stand in for models that have no id yet.
    const refs = drafts.map((draft, index) => (draft.stored ? draft.ref : `new:${index}`));
    const at = (ref: string) => refs[drafts.findIndex((draft) => draft.ref === ref)] ?? "";
    setSaving(true);
    const result = await window.kaelvik
      .saveSettings({
        models: drafts.map(input),
        search: { provider: search.provider, apiKey: search.key, url: search.url },
        budgets,
        crash,
        server,
        mcp: servers.map((server) => ({
          ...(server.stored ? { id: server.ref } : {}),
          name: server.name,
          commandLine: server.commandLine,
          env: server.env,
          enabled: server.enabled,
          dir: server.dir,
          network: server.network,
        })),
        roles: {
          main: at(roles.main),
          summary: at(roles.summary),
          explore: at(roles.explore),
          quick: at(roles.quick),
          embedding: at(roles.embedding),
        },
        backups: {
          main: backups.main.map(at).filter((id) => id !== ""),
          summary: backups.summary.map(at).filter((id) => id !== ""),
          explore: backups.explore.map(at).filter((id) => id !== ""),
          quick: backups.quick.map(at).filter((id) => id !== ""),
          embedding: backups.embedding.map(at).filter((id) => id !== ""),
        },
      })
      .finally(() => setSaving(false));
    if (typeof result === "string") {
      setNotice({ ok: false, text: result });
      return;
    }
    show(result);
    setNotice({ ok: true, text: t("set.save.done") });
    onSaved();
  };

  const listModels = async (draft: Draft) => {
    change(draft.ref, { catalog: { error: t("set.model.catalog.loading") } });
    change(draft.ref, { catalog: await window.kaelvik.listModels(input(draft)) });
  };

  const test = async (draft: Draft) => {
    change(draft.ref, { test: { ok: true, text: t("set.model.test.loading") } });
    const problem = await window.kaelvik.testModel(input(draft));
    change(draft.ref, {
      test:
        problem === null
          ? { ok: true, text: t("set.model.test.ok") }
          : { ok: false, text: problem },
    });
  };

  return (
    <div className="settings-scroll" ref={page}>
      <nav className="settings-nav" aria-label={t("set.nav")}>
        <input
          className="settings-filter"
          type="search"
          aria-label={t("set.filter")}
          placeholder={t("set.filter")}
          value={filter}
          onChange={(event) => {
            setFilter(event.target.value);
            page.current?.scrollTo(0, 0);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.key !== "Enter") return;
            if (shown[0] !== undefined && query !== "") selectGroup(shown[0].key);
          }}
        />
        {shown.map((group) => (
          <button
            key={group.key}
            type="button"
            aria-controls="settings-sections"
            aria-pressed={query === "" && selectedGroup === group.key}
            onClick={() =>
              selectGroup(query === "" && selectedGroup === group.key ? null : group.key)
            }
          >
            <Icon name={GROUP_ICONS[group.key]} />
            {t(group.label)}
          </button>
        ))}
        {shown.length === 0 && <span className="sub">{t("set.filter.empty")}</span>}
      </nav>
      <div className="settings" id="settings-sections">
        <h2>{t("set.title")}</h2>
        {viaGateway && <p className="sub">{t("set.gateway")}</p>}
        {!persistent && <p className="sub warn">{t("set.ephemeral")}</p>}

        <section
          className="set-group"
          data-group="model"
          data-category="model"
          hidden={!visible("model")}
        >
          <h4>
            {t("set.model.h4")}
            <Tip>{t("set.model.tip")}</Tip>
          </h4>
          {drafts.map((draft) => {
            const isCollapsed = draft.stored && collapsedModels[draft.ref] === true;
            const trimmedUrl = trimEndpointSuffix(draft.baseUrl);
            const hasAdvanced =
              draft.maxOutputTokens !== undefined ||
              draft.inputPrice !== undefined ||
              draft.outputPrice !== undefined ||
              draft.cacheReadPrice !== undefined ||
              draft.cacheWritePrice !== undefined ||
              (draft.effort !== undefined && draft.effort !== "") ||
              draft.vision === true;
            const protocolLabel =
              draft.protocol === "anthropic"
                ? t("set.model.protocol.anthropic")
                : draft.protocol === "openai-responses"
                  ? t("set.model.protocol.responses")
                  : t("set.model.protocol.openai");
            return (
              <div className={`card model${isCollapsed ? " collapsed" : ""}`} key={draft.ref}>
                <div className="model-card-head">
                  <div className="model-card-summary">
                    <b>{draft.name || t("set.model.unnamed")}</b>
                    {draft.model !== "" && <code>{draft.model}</code>}
                    <span className="pill">{protocolLabel}</span>
                    <span className="pill">{formatTokens(draft.contextTokens)}</span>
                    <span className={`tag ${draft.hasKey || draft.key !== "" ? "ok" : "ask"}`}>
                      {t(
                        draft.hasKey || draft.key !== ""
                          ? "set.model.keyReady"
                          : "set.model.keyMissing",
                      )}
                    </span>
                  </div>
                  {draft.stored && (
                    <button
                      type="button"
                      className="link-btn model-fold-btn"
                      aria-expanded={!isCollapsed}
                      onClick={() =>
                        setCollapsedModels((prev) => ({
                          ...prev,
                          [draft.ref]: !isCollapsed,
                        }))
                      }
                    >
                      {t(isCollapsed ? "set.model.expand" : "set.model.collapse")}
                    </button>
                  )}
                </div>
                <div className="model-card-body" hidden={isCollapsed}>
                  {!draft.stored && (
                    <div className="preset-strip">
                      <span className="sub">{t("set.preset.label")}</span>
                      <div className="preset-pills">
                        {PROVIDER_PRESETS.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            className="opt preset-pill"
                            onClick={() =>
                              change(draft.ref, {
                                name: draft.name.trim() === "" ? preset.name : draft.name,
                                baseUrl: preset.baseUrl,
                                model: preset.model,
                                protocol: preset.protocol,
                                contextTokens: preset.contextTokens,
                                contextCustom: false,
                                ...(preset.vision === undefined ? {} : { vision: preset.vision }),
                              })
                            }
                          >
                            {t(preset.label)}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="grid">
                    <label>
                      {t("common.name")}
                      <input
                        value={draft.name}
                        placeholder={t("set.model.name.ph")}
                        onChange={(event) => change(draft.ref, { name: event.target.value })}
                      />
                    </label>
                    <label>
                      {t("set.model.id")}
                      <span className="model-name-row">
                        <input
                          value={draft.model}
                          placeholder={t("set.model.id.ph")}
                          onChange={(event) => change(draft.ref, { model: event.target.value })}
                        />
                        {draft.catalog?.models !== undefined && (
                          <PickMenu
                            ariaLabel={t("set.model.catalog.aria")}
                            className="model-catalog"
                            label={t("set.model.catalog.count", {
                              n: draft.catalog.models.length,
                            })}
                            title={t("set.model.catalog.tip")}
                            value={draft.catalog.models.includes(draft.model) ? draft.model : ""}
                            options={draft.catalog.models.map((id) => ({ id, label: id }))}
                            onPick={(id) => change(draft.ref, { model: id })}
                          />
                        )}
                      </span>
                    </label>
                    {/* biome-ignore lint/a11y/noLabelWithoutControl: the caption pairs with a PickSelect button, not a form control */}
                    <label>
                      {t("set.model.protocol")}
                      <PickSelect
                        ariaLabel={t("set.model.protocol")}
                        value={draft.protocol ?? "openai"}
                        options={[
                          { id: "openai", label: t("set.model.protocol.openai") },
                          { id: "anthropic", label: t("set.model.protocol.anthropic") },
                          { id: "openai-responses", label: t("set.model.protocol.responses") },
                        ]}
                        onPick={(id) =>
                          change(draft.ref, {
                            protocol: id as "openai" | "anthropic" | "openai-responses",
                          })
                        }
                      />
                    </label>
                    {/* biome-ignore lint/a11y/noLabelWithoutControl: the caption pairs with a PickSelect button, not a form control */}
                    <label>
                      {t("set.model.context")}
                      <PickSelect
                        ariaLabel={t("set.model.context")}
                        value={
                          draft.contextCustom === true ||
                          !CONTEXT_SIZES.includes(draft.contextTokens)
                            ? "custom"
                            : String(draft.contextTokens)
                        }
                        options={[
                          ...CONTEXT_SIZES.map((size) => ({
                            id: String(size),
                            label: formatTokens(size),
                          })),
                          {
                            id: "custom",
                            label:
                              draft.contextCustom === true ||
                              !CONTEXT_SIZES.includes(draft.contextTokens)
                                ? t("set.model.context.customAt", {
                                    size: formatTokens(draft.contextTokens),
                                  })
                                : t("set.model.context.custom"),
                          },
                        ]}
                        onPick={(id) =>
                          change(
                            draft.ref,
                            id === "custom"
                              ? { contextCustom: true }
                              : { contextCustom: false, contextTokens: Number(id) },
                          )
                        }
                      />
                      {(draft.contextCustom === true ||
                        !CONTEXT_SIZES.includes(draft.contextTokens)) && (
                        <input
                          type="number"
                          min={8000}
                          step={1000}
                          value={draft.contextTokens}
                          onChange={(event) =>
                            change(draft.ref, { contextTokens: Number(event.target.value) })
                          }
                        />
                      )}
                    </label>
                    <label className="wide">
                      {t("set.model.baseUrl")}
                      <input
                        value={draft.baseUrl}
                        placeholder={t("set.model.baseUrl.ph")}
                        onChange={(event) => change(draft.ref, { baseUrl: event.target.value })}
                      />
                      {trimmedUrl !== undefined && (
                        <span className="url-hint">
                          <span className="sub">{t("set.model.urlHint.trim")}</span>
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => change(draft.ref, { baseUrl: trimmedUrl })}
                          >
                            {t("set.model.urlHint.fix")}
                          </button>
                        </span>
                      )}
                    </label>
                    <label className="wide">
                      API Key
                      <input
                        type="password"
                        value={draft.key}
                        autoComplete="off"
                        placeholder={
                          draft.hasKey ? t("common.apikey.saved") : t("common.apikey.new")
                        }
                        onChange={(event) => change(draft.ref, { key: event.target.value })}
                      />
                    </label>
                  </div>
                  <AdvancedDetails autoOpen={hasAdvanced}>
                    <summary>{t("set.model.advanced")}</summary>
                    <div className="grid">
                      <label title={t("set.model.maxOut.tip")}>
                        {t("set.model.maxOut")}
                        <input
                          type="number"
                          min={256}
                          step={1024}
                          placeholder={t("set.model.maxOut.ph")}
                          value={draft.maxOutputTokens ?? ""}
                          onChange={(event) =>
                            change(draft.ref, {
                              maxOutputTokens:
                                event.target.value === "" ? undefined : Number(event.target.value),
                            })
                          }
                        />
                      </label>
                      {/* biome-ignore lint/a11y/noLabelWithoutControl: the caption pairs with a PickSelect button, not a form control */}
                      <label>
                        {t("set.effort")}
                        <PickSelect
                          ariaLabel={t("set.effort")}
                          value={draft.effort ?? ""}
                          options={[
                            { id: "", label: t("set.effort.auto") },
                            { id: "low", label: t("set.effort.low") },
                            { id: "medium", label: t("set.effort.mid") },
                            { id: "high", label: t("set.effort.high") },
                          ]}
                          onPick={(id) =>
                            change(draft.ref, {
                              effort: id as NonNullable<Draft["effort"]>,
                            })
                          }
                        />
                      </label>
                      <label title={t("set.model.inputPrice.tip")}>
                        {t("set.model.inputPrice")}
                        <input
                          type="number"
                          min={0}
                          step="any"
                          placeholder="—"
                          value={draft.inputPrice ?? ""}
                          onChange={(event) =>
                            change(draft.ref, {
                              inputPrice:
                                event.target.value === "" ? undefined : Number(event.target.value),
                            })
                          }
                        />
                      </label>
                      <label title={t("set.model.outputPrice.tip")}>
                        {t("set.model.outputPrice")}
                        <input
                          type="number"
                          min={0}
                          step="any"
                          placeholder="—"
                          value={draft.outputPrice ?? ""}
                          onChange={(event) =>
                            change(draft.ref, {
                              outputPrice:
                                event.target.value === "" ? undefined : Number(event.target.value),
                            })
                          }
                        />
                      </label>
                      <label title={t("set.model.cacheReadPrice.tip")}>
                        {t("set.model.cacheReadPrice")}
                        <input
                          type="number"
                          min={0}
                          step="any"
                          placeholder="—"
                          value={draft.cacheReadPrice ?? ""}
                          onChange={(event) =>
                            change(draft.ref, {
                              cacheReadPrice:
                                event.target.value === "" ? undefined : Number(event.target.value),
                            })
                          }
                        />
                      </label>
                      <label title={t("set.model.cacheWritePrice.tip")}>
                        {t("set.model.cacheWritePrice")}
                        <input
                          type="number"
                          min={0}
                          step="any"
                          placeholder="—"
                          value={draft.cacheWritePrice ?? ""}
                          onChange={(event) =>
                            change(draft.ref, {
                              cacheWritePrice:
                                event.target.value === "" ? undefined : Number(event.target.value),
                            })
                          }
                        />
                      </label>
                      <label className="check wide" title={t("set.model.vision.tip")}>
                        <input
                          type="checkbox"
                          checked={draft.vision === true}
                          onChange={(event) => change(draft.ref, { vision: event.target.checked })}
                        />
                        {t("set.model.vision")}
                      </label>
                    </div>
                  </AdvancedDetails>
                </div>
                <div className="actions">
                  <button type="button" className="btn" onClick={() => void test(draft)}>
                    {t("set.model.test")}
                  </button>
                  <button type="button" className="btn" onClick={() => void listModels(draft)}>
                    {t("set.model.catalog.fetch")}
                  </button>
                  {draft.catalog !== undefined &&
                    (draft.catalog.error !== undefined ? (
                      <span
                        className={
                          draft.catalog.error === t("set.model.catalog.loading")
                            ? "sub"
                            : "sub warn"
                        }
                      >
                        {draft.catalog.error}
                      </span>
                    ) : (
                      <span className="sub">
                        {t("set.model.catalog.done", {
                          n: draft.catalog.models?.length ?? 0,
                        })}
                      </span>
                    ))}
                  {draft.test !== undefined && (
                    <span className={draft.test.ok ? "sub" : "sub warn"}>{draft.test.text}</span>
                  )}
                  <button
                    type="button"
                    className="btn end"
                    onClick={() => setDrafts(drafts.filter((other) => other.ref !== draft.ref))}
                  >
                    {t("common.delete")}
                  </button>
                </div>
              </div>
            );
          })}
          <button type="button" className="btn" onClick={() => setDrafts([...drafts, blank()])}>
            {t("set.model.add")}
          </button>
        </section>
        <section className="set-group" data-group="roles" hidden={!visible("model")}>
          <h4>
            {t("set.roles.h4")}
            <Tip>{t("set.roles.tip")}</Tip>
          </h4>
          {ROLES.map(({ role, label, hint }) => (
            <div className="role" key={role}>
              {/* biome-ignore lint/a11y/noLabelWithoutControl: the caption pairs with a PickSelect button, not a form control */}
              <label>
                {t(label)}
                <PickSelect
                  ariaLabel={t(label)}
                  value={drafts.some((draft) => draft.ref === roles[role]) ? roles[role] : ""}
                  options={[
                    ...(role === "embedding"
                      ? [{ id: "", label: t("set.role.embedNone") }]
                      : role !== "main"
                        ? [{ id: "", label: t("set.role.same") }]
                        : []),
                    ...drafts.map((draft) => ({
                      id: draft.ref,
                      label: draft.name || t("set.model.unnamed"),
                    })),
                  ]}
                  onPick={(id) => setRoles({ ...roles, [role]: id })}
                />
              </label>
              <span className="sub">{t(hint)}</span>
              {role === "main" && (
                /* biome-ignore lint/a11y/noLabelWithoutControl: the caption pairs with a PickSelect button, not a form control */
                <label className="backup">
                  {t("set.role.backup")}
                  {Array.from({ length: Math.min(backups.main.length + 1, 3) }, (_, slot) => (
                    <PickSelect
                      // biome-ignore lint/suspicious/noArrayIndexKey: the slot is the order in the fallback chain, order is the identity
                      key={slot}
                      ariaLabel={t("set.role.backup")}
                      value={
                        drafts.some((draft) => draft.ref === backups.main[slot])
                          ? (backups.main[slot] ?? "")
                          : ""
                      }
                      options={[
                        { id: "", label: t("set.role.noBackup") },
                        ...drafts
                          .filter(
                            (draft) =>
                              draft.ref !== roles.main &&
                              !backups.main.some(
                                (picked, at) => at !== slot && picked === draft.ref,
                              ),
                          )
                          .map((draft) => ({
                            id: draft.ref,
                            label: draft.name || t("set.model.unnamed"),
                          })),
                      ]}
                      onPick={(id) => {
                        const next = [...backups.main];
                        if (id === "") next.splice(slot, 1);
                        else next[slot] = id;
                        setBackups({ ...backups, main: next.filter((pick) => pick !== "") });
                      }}
                    />
                  ))}
                </label>
              )}
            </div>
          ))}
        </section>
        <section
          className="set-group"
          data-group="model"
          data-category="model"
          hidden={!visible("model")}
        >
          <h4>
            {t("set.budget.h4")}
            <Tip>{t("set.budget.tip")}</Tip>
          </h4>
          <div className="card model">
            <div className="grid">
              <label>
                {t("set.budget.session")}
                <input
                  type="number"
                  min={0}
                  value={budgets.sessionTokens === 0 ? "" : budgets.sessionTokens}
                  placeholder={t("set.budget.off")}
                  onChange={(event) =>
                    setBudgets({
                      ...budgets,
                      sessionTokens: Math.max(0, Math.floor(Number(event.target.value) || 0)),
                    })
                  }
                />
              </label>
              <label>
                {t("set.budget.daily")}
                <input
                  type="number"
                  min={0}
                  value={budgets.dailyTokens === 0 ? "" : budgets.dailyTokens}
                  placeholder={t("set.budget.off")}
                  onChange={(event) =>
                    setBudgets({
                      ...budgets,
                      dailyTokens: Math.max(0, Math.floor(Number(event.target.value) || 0)),
                    })
                  }
                />
              </label>
              <label>
                {t("set.budget.sessionCost")}
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={budgets.sessionCost === 0 ? "" : budgets.sessionCost}
                  placeholder={t("set.budget.off")}
                  onChange={(event) =>
                    setBudgets({
                      ...budgets,
                      sessionCost: Math.max(0, Number(event.target.value) || 0),
                    })
                  }
                />
              </label>
              <label>
                {t("set.budget.dailyCost")}
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={budgets.dailyCost === 0 ? "" : budgets.dailyCost}
                  placeholder={t("set.budget.off")}
                  onChange={(event) =>
                    setBudgets({
                      ...budgets,
                      dailyCost: Math.max(0, Number(event.target.value) || 0),
                    })
                  }
                />
              </label>
            </div>
          </div>
        </section>
        <section
          className="set-group"
          data-group="search"
          data-category="search"
          hidden={!visible("search")}
        >
          <h4>
            {t("set.search.h4")}
            <Tip>{t("set.search.tip")}</Tip>
          </h4>
          {search.provider === "" && <p className="sub">{t("set.search.empty")}</p>}
          <div className="card model">
            <div className="grid">
              {/* biome-ignore lint/a11y/noLabelWithoutControl: the caption pairs with a PickSelect button, not a form control */}
              <label>
                {t("set.search.provider")}
                <PickSelect
                  ariaLabel={t("set.search.provider")}
                  value={search.provider}
                  options={[
                    { id: "", label: t("common.none") },
                    { id: "tavily", label: "Tavily" },
                    { id: "brave", label: "Brave Search" },
                    { id: "searxng", label: t("set.search.searxng") },
                  ]}
                  onPick={(id) => setSearch({ ...search, provider: id })}
                />
              </label>
              {search.provider === "searxng" && (
                <label>
                  {t("set.search.url")}
                  <input
                    value={search.url}
                    placeholder={t("set.search.url.ph")}
                    onChange={(event) => setSearch({ ...search, url: event.target.value })}
                  />
                </label>
              )}
              {(search.provider === "tavily" || search.provider === "brave") && (
                <label>
                  API Key
                  <input
                    type="password"
                    autoComplete="off"
                    value={search.key}
                    placeholder={search.hasKey ? t("common.apikey.saved") : t("common.apikey.new")}
                    onChange={(event) => setSearch({ ...search, key: event.target.value })}
                  />
                </label>
              )}
            </div>
          </div>
        </section>
        <section
          className="set-group"
          data-group="org"
          data-category="org"
          hidden={!visible("org")}
        >
          <h4>
            {t("set.org.h4")}
            <Tip>{t("set.org.tip")}</Tip>
          </h4>
          <OrgWizard
            current={{ url: server.url, policyKey: server.policyKey }}
            onChanged={() => {
              void window.kaelvik.settings().then(show);
              onSaved();
            }}
          />
          <details className="manual">
            <summary>{t("set.org.manual")}</summary>
            <div className="card model">
              <div className="grid">
                <label className="wide">
                  {t("set.org.url")}
                  <input
                    value={server.url}
                    placeholder={t("set.org.url.ph")}
                    onChange={(event) => setServer({ ...server, url: event.target.value })}
                  />
                </label>
                <label className="wide">
                  {t("set.org.key")}
                  <input
                    value={server.policyKey}
                    placeholder={t("set.org.key.ph")}
                    onChange={(event) => setServer({ ...server, policyKey: event.target.value })}
                  />
                </label>
              </div>
            </div>
          </details>
        </section>
        <section
          className="set-group"
          data-group="dlp"
          data-category="org"
          hidden={!visible("org")}
        >
          <h4>
            {t("set.dlp.h4")}
            <Tip>{t("set.dlp.tip")}</Tip>
          </h4>
          <div className="card model">
            <div className="grid">
              <label className="wide">
                {t("set.dlp.mode")}
                <select
                  disabled={dlpManaged !== undefined}
                  value={
                    (dlpManaged ?? dlp).scope === "off"
                      ? "off"
                      : `${(dlpManaged ?? dlp).scope}${(dlpManaged ?? dlp).restore ? "-mapped" : ""}`
                  }
                  onChange={(event) => {
                    const next: SettingsView["dlp"] = {
                      ...dlp,
                      scope:
                        event.target.value === "off"
                          ? "off"
                          : event.target.value.startsWith("secrets")
                            ? "secrets"
                            : "full",
                      restore: event.target.value.endsWith("-mapped"),
                    };
                    setDlp(next);
                    void window.kaelvik.setDlp(next).then((result) => {
                      setDlpNotice(typeof result === "string" ? result : undefined);
                    });
                  }}
                >
                  <option value="full-mapped">{t("set.dlp.fullMapped")}</option>
                  <option value="full">{t("set.dlp.full")}</option>
                  <option value="secrets-mapped">{t("set.dlp.secretsMapped")}</option>
                  <option value="secrets">{t("set.dlp.secrets")}</option>
                  <option value="off">{t("set.dlp.off")}</option>
                </select>
              </label>
              {dlpManaged !== undefined && <span className="sub">{t("set.dlp.managed")}</span>}
              {dlpNotice !== undefined && <span className="sub warn">{dlpNotice}</span>}
            </div>
            {(dlpManaged ?? dlp).scope !== "off" && (
              <DlpRules
                dlp={dlp}
                managed={dlpManaged}
                onChange={(next) => {
                  setDlp(next);
                  void window.kaelvik.setDlp(next).then((result) => {
                    setDlpNotice(typeof result === "string" ? result : undefined);
                  });
                }}
                onDraft={setDlp}
                onPersist={() => {
                  void window.kaelvik.setDlp(dlp).then((result) => {
                    setDlpNotice(typeof result === "string" ? result : undefined);
                  });
                }}
                sample={dlpSample}
                onSample={setDlpSample}
                preview={dlpPreview}
                onPreview={() => {
                  void window.kaelvik
                    .previewDlp({
                      text: dlpSample,
                      scope: dlp.scope,
                      restore: dlp.restore,
                      rules: dlp.rules,
                    })
                    .then((result) => setDlpPreview(result));
                }}
              />
            )}
          </div>
        </section>
        <SkillSettings hidden={!visible("skills")} />
        <MemorySettings hidden={!visible("skills")} />
        <section
          className="set-group"
          data-group="mcp"
          data-category="mcp"
          hidden={!visible("mcp")}
        >
          <h4>
            {t("set.mcp.h4")}
            <Tip>{t("set.mcp.tip")}</Tip>
          </h4>
          <McpReferences />
          {servers.length === 0 && <p className="sub">{t("set.mcp.empty")}</p>}
          {servers.map((server) => {
            const edit = (patch: Partial<ServerDraft>) =>
              setServers((held) =>
                held.map((other) => (other.ref === server.ref ? { ...other, ...patch } : other)),
              );
            return (
              <div className="card model" key={server.ref}>
                <div className="grid">
                  <label>
                    {t("common.name")}
                    <input
                      value={server.name}
                      placeholder={t("set.mcp.name.ph")}
                      onChange={(event) => edit({ name: event.target.value })}
                    />
                  </label>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={server.enabled}
                      onChange={(event) => edit({ enabled: event.target.checked })}
                    />
                    {t("set.mcp.enabled")}
                  </label>
                  <label className="wide">
                    {t("set.mcp.command")}
                    <input
                      value={server.commandLine}
                      placeholder={t("set.mcp.command.ph")}
                      onChange={(event) => edit({ commandLine: event.target.value })}
                    />
                  </label>
                  <label className="wide">
                    {/^https?:/i.test(server.commandLine.trim())
                      ? t("set.mcp.env.headers")
                      : t("set.mcp.env.vars")}
                    <textarea
                      rows={2}
                      value={server.env}
                      placeholder={
                        server.envKeys.length > 0
                          ? t("set.mcp.env.saved", {
                              keys: server.envKeys.join(t("common.listSep")),
                            })
                          : t("set.mcp.env.ph")
                      }
                      onChange={(event) => edit({ env: event.target.value })}
                    />
                  </label>
                  {!/^https?:/i.test(server.commandLine.trim()) && (
                    <>
                      <label>
                        {t("set.mcp.dir")}
                        <input
                          value={server.dir}
                          placeholder={t("set.mcp.dir.ph")}
                          onChange={(event) => edit({ dir: event.target.value })}
                        />
                      </label>
                      <label>
                        {t("set.mcp.network")}
                        <textarea
                          rows={2}
                          value={server.network}
                          placeholder={t("set.mcp.network.ph")}
                          onChange={(event) => edit({ network: event.target.value })}
                        />
                      </label>
                    </>
                  )}
                </div>
                {server.note !== undefined && <p className="sub mcp-note">{server.note}</p>}
                {server.tools !== undefined && server.tools.length > 0 && (
                  <details className="mcp-tools">
                    <summary>{t("set.mcp.tools", { n: server.tools.length })}</summary>
                    <ul>
                      {server.tools.map((tool) => (
                        <li key={tool.name}>
                          <code>{tool.name}</code>
                          {tool.description !== "" && (
                            <span className="sub"> {tool.description}</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                <div className="actions">
                  {server.stored && (
                    <span className={server.status.state === "failed" ? "sub warn" : "sub"}>
                      {server.status.state === "ready"
                        ? t("set.mcp.status.ready", { n: server.status.tools })
                        : server.status.state === "failed"
                          ? t("set.mcp.status.failed", { detail: server.status.detail })
                          : t(
                              (
                                {
                                  idle: "set.mcp.status.idle",
                                  off: "set.mcp.status.off",
                                  policy: "set.mcp.status.policy",
                                  starting: "set.mcp.status.starting",
                                } as const
                              )[server.status.state],
                            )}
                    </span>
                  )}
                  <button
                    type="button"
                    className="btn end"
                    onClick={() => setServers(servers.filter((other) => other.ref !== server.ref))}
                  >
                    {t("common.delete")}
                  </button>
                </div>
              </div>
            );
          })}
          <button
            type="button"
            className="btn"
            onClick={() =>
              setServers([
                ...servers,
                {
                  ref: `new:${fresh++}`,
                  stored: false,
                  name: "",
                  commandLine: "",
                  env: "",
                  envKeys: [],
                  enabled: true,
                  dir: "",
                  network: "",
                  status: { state: "idle" },
                },
              ])
            }
          >
            {t("set.mcp.add")}
          </button>
          <PickMenu
            className="mcp-template"
            ariaLabel={t("set.mcp.template.aria")}
            label={t("set.mcp.template")}
            title={undefined}
            value=""
            options={MCP_TEMPLATES.map((template) => ({
              id: template.id,
              label: t(template.label),
            }))}
            onPick={(id) => {
              const template = MCP_TEMPLATES.find((item) => item.id === id);
              if (template === undefined) return;
              setServers([
                ...servers,
                {
                  ref: `new:${fresh++}`,
                  stored: false,
                  name: templateName(
                    template,
                    servers.map((server) => server.name),
                  ),
                  commandLine: t(template.commandLine),
                  env: template.env === "" ? "" : t(template.env),
                  envKeys: [],
                  enabled: true,
                  dir: "",
                  network: "",
                  status: { state: "idle" },
                  note: t(template.note),
                },
              ]);
            }}
          />
        </section>
        <section
          className="set-group"
          data-group="permissions"
          data-category="permissions"
          hidden={!visible("permissions")}
        >
          <h4>
            {t("set.perms.h4")}
            <Tip>{t("set.perms.tip")}</Tip>
          </h4>
          <Permissions />
        </section>
        <section
          className="set-group"
          data-group="network"
          data-category="permissions"
          hidden={!visible("permissions")}
        >
          <h4>
            {t("set.net.h4")}
            <Tip>{t("set.net.tip")}</Tip>
          </h4>
          <div className="card model">
            <div className="grid">
              {networkSigned && <span className="sub wide">{t("set.net.signed")}</span>}
              <label className="wide">
                {t("set.net.list")}
                <textarea
                  className="mono"
                  rows={4}
                  value={networkAllow}
                  placeholder={t("set.net.ph")}
                  spellCheck={false}
                  onChange={(event) => setNetworkAllow(event.target.value)}
                  onBlur={() => {
                    void window.kaelvik.setNetworkAllow({ text: networkAllow }).then((result) => {
                      setNetworkNotice(typeof result === "string" ? result : undefined);
                    });
                  }}
                />
              </label>
              {networkNotice !== undefined && <span className="sub warn">{networkNotice}</span>}
              {(["agent", "human"] as const).map((dim) => {
                // A signed bundle's silence on a dimension means enforced, as pages always were; unsigned means the choice is the person's.
                const pin = browserNetPin?.[dim] ?? (networkSigned ? "enforced" : "member");
                const open = dim === "agent" ? browser.openAgent : browser.openHuman;
                const locked = pin === "enforced" || pin === "open";
                const checked = pin === "enforced" ? true : pin === "open" ? false : !open;
                return (
                  <label className="check wide" key={dim}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={locked}
                      onChange={(event) => {
                        const open = {
                          agent: dim === "agent" ? !event.target.checked : browser.openAgent,
                          human: dim === "human" ? !event.target.checked : browser.openHuman,
                        };
                        setBrowser({
                          ...browser,
                          openAgent: open.agent,
                          openHuman: open.human,
                        });
                        void window.kaelvik
                          .setBrowser({ persist: browser.persist, open })
                          .then((result) => {
                            setNetworkNotice(typeof result === "string" ? result : undefined);
                          });
                      }}
                    />
                    {t(dim === "agent" ? "set.net.browser.agent" : "set.net.browser.human")}
                    {locked && (
                      <span className="sub">
                        {t(pin === "enforced" ? "set.net.browser.pinOn" : "set.net.browser.pinOff")}
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
          </div>
        </section>
        <section
          className="set-group"
          data-group="linked"
          data-category="permissions"
          hidden={!visible("permissions")}
        >
          <h4>
            {t("set.linked.h4")}
            <Tip>{t("set.linked.tip")}</Tip>
          </h4>
          <LinkedDirs />
        </section>
        <section
          className="set-group"
          data-group="hooks"
          data-category="automation"
          hidden={!visible("automation")}
        >
          <h4>
            {t("set.hooks.h4")}
            <Tip>{t("set.hooks.tip")}</Tip>
          </h4>
          <Hooks />
        </section>
        <section
          className="set-group"
          data-group="subagents"
          data-category="automation"
          hidden={!visible("automation")}
        >
          <h4>
            {t("set.subagents.h4")}
            <Tip>{t("set.subagents.tip")}</Tip>
          </h4>
          <SubagentSettings />
        </section>
        <section
          className="set-group"
          data-group="verify"
          data-category="automation"
          hidden={!visible("automation")}
        >
          <h4>
            {t("set.verify.h4")}
            <Tip>{t("set.verify.tip")}</Tip>
          </h4>
          <Verify />
        </section>
        <section
          className="set-group"
          data-group="language-servers"
          data-category="automation"
          hidden={!visible("automation")}
        >
          <h4>
            {t("set.lsp.h4")}
            <Tip>{t("set.lsp.tip")}</Tip>
          </h4>
          <LanguageServers />
        </section>
        <section
          className="set-group"
          data-group="crash"
          data-category="automation"
          hidden={!visible("automation")}
        >
          <h4>
            {t("set.crash.h4")}
            <Tip>{t("set.crash.tip")}</Tip>
          </h4>
          <div className="card model">
            <div className="grid">
              <label className="check wide">
                <input
                  type="checkbox"
                  checked={crash.enabled}
                  onChange={(event) => setCrash({ ...crash, enabled: event.target.checked })}
                />
                {t("set.crash.enabled")}
              </label>
              <label>
                {t("set.crash.url")}
                <input
                  value={crash.url}
                  placeholder={t("set.crash.url.ph")}
                  onChange={(event) => setCrash({ ...crash, url: event.target.value })}
                />
              </label>
            </div>
          </div>
        </section>
        <section
          className="set-group"
          data-group="browser"
          data-category="automation"
          hidden={!visible("automation")}
        >
          <h4>
            {t("set.browser.h4")}
            <Tip>{t("set.browser.tip")}</Tip>
          </h4>
          <div className="card model">
            <div className="grid">
              <label className="check wide">
                <input
                  type="checkbox"
                  checked={browser.persist}
                  onChange={(event) => {
                    const persist = event.target.checked;
                    setBrowser({ ...browser, persist });
                    void window.kaelvik.setBrowser({ persist }).then((result) => {
                      setBrowserNotice(typeof result === "string" ? result : undefined);
                    });
                  }}
                />
                {t("set.browser.persist")}
              </label>
              {browserNotice !== undefined && <span className="sub warn">{browserNotice}</span>}
            </div>
          </div>
        </section>
        <section
          className="set-group"
          data-group="keys"
          data-category="keys"
          hidden={!visible("keys")}
        >
          <h4>
            {t("set.keys.h4")}
            <Tip>{t("set.hotkey.tip")}</Tip>
          </h4>
          <div className="card keys">
            {SHORTCUTS.map(([keys, what]) => (
              <div className="key-row" key={keys}>
                <kbd>
                  {keys.replace("Ctrl/⌘", window.kaelvik.platform === "darwin" ? "⌘" : "Ctrl")}
                </kbd>
                <span>{t(what)}</span>
              </div>
            ))}
          </div>
          <div className="card model">
            <div className="grid">
              <label className="check wide">
                <input
                  type="checkbox"
                  checked={hotkey.enabled}
                  onChange={(event) => {
                    const next = { ...hotkey, enabled: event.target.checked };
                    setHotkey(next);
                    void window.kaelvik.setHotkey(next).then((result) => {
                      setHotkeyNotice(typeof result === "string" ? result : undefined);
                    });
                  }}
                />
                {t("set.hotkey.enabled")}
              </label>
              <label>
                {t("set.hotkey.accel")}
                <input
                  value={hotkey.accelerator}
                  placeholder={t("set.hotkey.accel.ph")}
                  onChange={(event) => setHotkey({ ...hotkey, accelerator: event.target.value })}
                  onBlur={() => {
                    void window.kaelvik.setHotkey(hotkey).then((result) => {
                      setHotkeyNotice(typeof result === "string" ? result : undefined);
                    });
                  }}
                />
              </label>
              {hotkeyNotice !== undefined && <span className="sub warn">{hotkeyNotice}</span>}
            </div>
          </div>
        </section>
        <div className="actions save" hidden={!SAVE_GROUPS.some(visible)}>
          <button
            type="button"
            className="btn primary"
            disabled={saving}
            onClick={() => void save()}
          >
            {t(saving ? "set.saving" : "common.save")}
          </button>
          {notice !== undefined && (
            <span className={notice.ok ? "sub" : "sub warn"}>{notice.text}</span>
          )}
          {restart && (
            <>
              <span className="sub warn">{t("set.restart")}</span>
              <button type="button" className="btn" onClick={() => void window.kaelvik.relaunch()}>
                {t("set.relaunch")}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

type DlpView = SettingsView["dlp"];
type DlpCustom = DlpView["rules"]["custom"][number];

/**
 * The masking-rule editor: built-in switches, the person's own patterns and a
 * sample preview. How much is editable depends on the policy's `rules.combine`
 * — "only" makes the whole block read-only at the organization's own switches,
 * "merge" locks on every built-in the organization keeps enabled and leaves
 * the rest (and the person's extra rules) open, and "off" or no rules section
 * at all leaves it entirely to the person.
 */
function DlpRules({
  dlp,
  managed,
  onChange,
  onDraft,
  onPersist,
  sample,
  onSample,
  preview,
  onPreview,
}: {
  dlp: DlpView;
  managed: PolicyInfo["dlp"];
  /** Edit and save right away (toggles, adds, deletes). */
  onChange: (next: DlpView) => void;
  /** Edit without saving yet (text fields save on blur). */
  onDraft: (next: DlpView) => void;
  /** Save the draft as it stands. */
  onPersist: () => void;
  sample: string;
  onSample: (text: string) => void;
  preview: { text: string; count: number } | string | undefined;
  onPreview: () => void;
}) {
  const t = useT();
  const orgRules = managed?.rules;
  const combine = orgRules?.combine ?? "only";
  const orgDisabled = new Set(orgRules?.disabled ?? []);
  const orgCustom = orgRules?.custom ?? [];
  const orgDomains = orgRules?.domains ?? [];
  const personalDisabled = new Set(dlp.rules.disabled);
  const personalEditable = orgRules === undefined || combine !== "only";

  const ruleState = (id: string): { checked: boolean; locked: boolean } => {
    if (orgRules !== undefined && combine === "only") {
      return { checked: !orgDisabled.has(id), locked: true };
    }
    // A merged rule stays on unless BOTH sides switched it off — so anything
    // the organization keeps enabled is pinned on here.
    if (combine === "merge" && orgRules !== undefined && !orgDisabled.has(id)) {
      return { checked: true, locked: true };
    }
    return { checked: !personalDisabled.has(id), locked: false };
  };

  const toggle = (id: string, on: boolean) =>
    onChange({
      ...dlp,
      rules: {
        ...dlp.rules,
        disabled: on
          ? dlp.rules.disabled.filter((item) => item !== id)
          : [...dlp.rules.disabled, id],
      },
    });

  const setCustom = (at: number, patch: Partial<DlpCustom>, persist: boolean) => {
    const next: DlpView = {
      ...dlp,
      rules: {
        ...dlp.rules,
        custom: dlp.rules.custom.map((rule, at2) => (at2 === at ? { ...rule, ...patch } : rule)),
      },
    };
    if (persist) onChange(next);
    else onDraft(next);
  };

  return (
    <div className="dlp-rules">
      {orgRules !== undefined && (
        <span className="sub">
          {combine === "merge"
            ? t("set.dlp.rulesMerged")
            : combine === "off"
              ? t("set.dlp.rulesOrgOff")
              : t("set.dlp.rulesManaged")}
        </span>
      )}
      <span className="sub">{t("set.dlp.builtin")}</span>
      <div className="dlp-builtin">
        {BUILTIN_RULES.map((rule) => {
          const state = ruleState(rule.id);
          return (
            <label className="check" key={rule.id}>
              <input
                type="checkbox"
                checked={state.checked}
                disabled={state.locked}
                onChange={(event) => toggle(rule.id, event.target.checked)}
              />
              {t(`dlp.rule.${rule.id}` as MessageKey)}
              {combine === "merge" && state.locked && (
                <span className="sub">（{t("set.dlp.org")}）</span>
              )}
            </label>
          );
        })}
      </div>
      {orgCustom.length > 0 && combine !== "off" && (
        <>
          <span className="sub">
            {t("set.dlp.custom")} · {t("set.dlp.org")}
          </span>
          {orgCustom.map((rule, at) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rules carry no id; rows are keyed by position
            <div className="dlp-custom" key={`${rule.name}-${rule.pattern}-${at}`}>
              <span className="clip">{rule.name}</span>
              <code className="clip">{rule.pattern}</code>
            </div>
          ))}
        </>
      )}
      {orgDomains.length > 0 && combine !== "off" && (
        <>
          <span className="sub">
            {t("set.dlp.domains")} · {t("set.dlp.org")}
          </span>
          <span className="sub mono">{orgDomains.join(", ")}</span>
        </>
      )}
      {personalEditable && (
        <>
          <span className="sub">
            {t("set.dlp.domains")}
            <Tip>{t("set.dlp.domainsTip")}</Tip>
          </span>
          <input
            className="mono"
            defaultValue={dlp.rules.domains.join(", ")}
            placeholder={t("set.dlp.domainsPh")}
            onBlur={(event) =>
              onChange({
                ...dlp,
                rules: {
                  ...dlp.rules,
                  domains: [
                    ...new Set(
                      event.target.value
                        .split(/[,，\s]+/)
                        .map((host) => host.trim().toLowerCase())
                        .filter((host) => host !== ""),
                    ),
                  ],
                },
              })
            }
          />
          <div className="dlp-custom-head">
            <span className="sub">
              {t("set.dlp.custom")}
              <Tip>{t("set.dlp.customTip")}</Tip>
            </span>
            <button
              type="button"
              className="btn"
              onClick={() =>
                onChange({
                  ...dlp,
                  rules: {
                    ...dlp.rules,
                    custom: [...dlp.rules.custom, { name: "", pattern: "" }],
                  },
                })
              }
            >
              {t("set.dlp.customAdd")}
            </button>
          </div>
          {dlp.rules.custom.map((rule, at) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rules carry no id; rows are edited and removed by position
            <div className="dlp-custom" key={`${rule.name}-${rule.pattern}-${at}`}>
              <input
                value={rule.name}
                placeholder={t("set.dlp.ruleName")}
                onChange={(event) => setCustom(at, { name: event.target.value }, false)}
                onBlur={onPersist}
              />
              <input
                className="mono"
                value={rule.pattern}
                placeholder={t("set.dlp.rulePattern")}
                onChange={(event) => setCustom(at, { pattern: event.target.value }, false)}
                onBlur={onPersist}
              />
              <input
                className="dlp-group"
                type="number"
                min={0}
                title={t("set.dlp.ruleGroup")}
                value={rule.group ?? 0}
                onChange={(event) =>
                  setCustom(at, { group: Math.max(0, Number(event.target.value) || 0) }, true)
                }
              />
              <label className="check">
                <input
                  type="checkbox"
                  checked={rule.insensitive === true}
                  onChange={(event) => setCustom(at, { insensitive: event.target.checked }, true)}
                />
                {t("set.dlp.ruleInsensitive")}
              </label>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  onChange({
                    ...dlp,
                    rules: {
                      ...dlp.rules,
                      custom: dlp.rules.custom.filter((_, at2) => at2 !== at),
                    },
                  })
                }
              >
                ✕
              </button>
            </div>
          ))}
          <textarea
            value={sample}
            placeholder={t("set.dlp.previewPh")}
            rows={3}
            onChange={(event) => onSample(event.target.value)}
          />
          <div className="dlp-custom-head">
            <button type="button" className="btn" onClick={onPreview}>
              {t("set.dlp.preview")}
            </button>
          </div>
          {typeof preview === "string" ? (
            <span className="sub warn">{preview}</span>
          ) : preview !== undefined ? (
            <>
              <span className="sub">{t("set.dlp.previewResult", { count: preview.count })}</span>
              <pre className="dlp-preview">{preview.text}</pre>
            </>
          ) : null}
        </>
      )}
    </div>
  );
}
