import type { MessageKey } from "@kaelvik/i18n";
import { useCallback, useEffect, useState } from "react";
import type {
  LanguageServerSettings,
  LanguageServersView,
  LanguageServerView,
} from "../../shared.js";
import { useT } from "./i18n.js";

/** What each state means to the person, and how it is coloured. */
const STATE: Record<
  LanguageServerView["state"],
  { text: MessageKey; tone: "ok" | "ask" | "deny" | "" }
> = {
  running: { text: "lsp.state.running", tone: "ok" },
  indexing: { text: "lsp.state.indexing", tone: "ask" },
  idle: { text: "lsp.state.idle", tone: "" },
  available: { text: "lsp.state.available", tone: "" },
  missing: { text: "lsp.state.missing", tone: "deny" },
  crashed: { text: "lsp.state.crashed", tone: "deny" },
  failed: { text: "lsp.state.failed", tone: "deny" },
  disabled: { text: "lsp.state.disabled", tone: "" },
};

/**
 * Language servers: whether the agent may use them, the command for each
 * language, and what each is doing now in the open conversations.
 */
export function LanguageServers() {
  const t = useT();
  const [view, setView] = useState<LanguageServersView>();
  const [draft, setDraft] = useState<LanguageServerSettings>();
  const [dirty, setDirty] = useState(false);
  /** Languages whose start command the person asked to set although the server is missing. */
  const [custom, setCustom] = useState<Record<string, boolean>>({});
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();

  const refresh = useCallback(async (keepDraft: boolean) => {
    const loaded = await window.kaelvik.languageServers();
    setView(loaded);
    if (!keepDraft) setDraft(loaded.settings);
  }, []);

  useEffect(() => {
    void refresh(false);
  }, [refresh]);

  if (view === undefined || draft === undefined)
    return <p className="sub">{t("common.loading")}</p>;

  const override = (language: string) =>
    draft.servers.find((server) => server.language === language) ?? {
      language,
      command: "",
      enabled: true,
    };
  const edit = (patch: Partial<LanguageServerSettings>) => {
    setDraft({ ...draft, ...patch });
    setDirty(true);
    setNotice(undefined);
  };
  const editServer = (language: string, patch: { command?: string; enabled?: boolean }) => {
    const next = { ...override(language), ...patch };
    edit({
      servers: [...draft.servers.filter((server) => server.language !== language), next],
    });
  };
  const save = async () => {
    const problem = await window.kaelvik.saveLanguageServers(draft);
    setNotice(
      problem === undefined ? { ok: true, text: t("lsp.saved") } : { ok: false, text: problem },
    );
    if (problem === undefined) {
      setDirty(false);
      await refresh(false);
    }
  };

  return (
    <div className="language-servers">
      <div className="card lsp">
        <label className="check">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(event) => edit({ enabled: event.target.checked })}
          />
          {t("lsp.enable")}
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={draft.diagnosticsOnEdit}
            disabled={!draft.enabled}
            onChange={(event) => edit({ diagnosticsOnEdit: event.target.checked })}
          />
          {t("lsp.diag")}
        </label>
        <p className="sub">{t("lsp.note")}</p>
      </div>
      {view.servers.map((server) => {
        const own = override(server.language);
        const state = STATE[server.state];
        return (
          <div
            className={
              server.state === "missing" && own.command.trim() === "" && !custom[server.language]
                ? "card lsp compact"
                : "card lsp"
            }
            key={server.language}
            data-language={server.language}
          >
            <div className="grid">
              <span>
                <strong>{server.label}</strong>{" "}
                <span className="sub">{server.extensions.map((ext) => `.${ext}`).join(" ")}</span>
              </span>
              <span>
                <span className={`tag ${state.tone}`} data-state={server.state}>
                  {t(state.text)}
                </span>
                {server.running > 1 && (
                  <span className="sub"> {t("lsp.inUse", { n: server.running })}</span>
                )}
                {server.restarts > 0 && (
                  <span className="sub"> {t("lsp.restarts", { n: server.restarts })}</span>
                )}
              </span>
              <label className="check">
                <input
                  type="checkbox"
                  checked={own.enabled}
                  disabled={!draft.enabled}
                  onChange={(event) =>
                    editServer(server.language, { enabled: event.target.checked })
                  }
                />
                {t("market.action.enable")}
              </label>
              <label className="wide">
                {t("lsp.command")}
                <input
                  value={own.command}
                  placeholder={server.defaults.join(`  ${t("common.or")}  `)}
                  disabled={!draft.enabled || !own.enabled}
                  onChange={(event) => editServer(server.language, { command: event.target.value })}
                />
              </label>
            </div>
            {server.program !== undefined && server.state !== "missing" && (
              <p className="sub">{t("lsp.program", { program: server.program })}</p>
            )}
            {server.state === "missing" &&
              own.command.trim() === "" &&
              !custom[server.language] && (
                <button
                  type="button"
                  className="link-btn lsp-custom"
                  onClick={() => setCustom({ ...custom, [server.language]: true })}
                >
                  {t("lsp.custom")}
                </button>
              )}
            {server.state === "missing" && (
              <p className="sub lsp-missing" title={server.problem}>
                {t("lsp.missing", {
                  names: (own.command.trim() === "" ? server.defaults : [own.command.trim()])
                    .map((command) => command.split(" ")[0])
                    .join(" / "),
                })}{" "}
                {t("lsp.install", {
                  how: t(
                    (
                      {
                        typescript: "lsp.install.typescript",
                        python: "lsp.install.python",
                        rust: "lsp.install.rust",
                        go: "lsp.install.go",
                        java: "lsp.install.java",
                      } as const
                    )[server.language as "typescript" | "python" | "rust" | "go" | "java"] ??
                      "lsp.install.other",
                  ),
                })}
              </p>
            )}
            {server.lastError !== undefined && (
              <p className="sub warn">{t("lsp.lastError", { error: server.lastError })}</p>
            )}
          </div>
        );
      })}
      {view.servers.length === 0 && <p className="sub">{t("lsp.empty")}</p>}
      <div className="actions">
        <button type="button" className="btn" onClick={() => void refresh(dirty)}>
          {t("lsp.refresh")}
        </button>
        <button type="button" className="btn primary" disabled={!dirty} onClick={() => void save()}>
          {t("lsp.save")}
        </button>
        {notice !== undefined && (
          <span className={notice.ok ? "sub" : "sub warn"}>{notice.text}</span>
        )}
      </div>
    </div>
  );
}
