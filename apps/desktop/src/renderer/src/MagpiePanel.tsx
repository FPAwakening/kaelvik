import { useEffect, useState } from "react";
import type { MagpieOptions, MagpieView } from "../../shared.js";
import { Icon } from "./Icon.js";
import { useLocale, useT } from "./i18n.js";

export function MagpiePanel({ changed }: { changed: () => void }) {
  const t = useT();
  const locale = useLocale();
  const [view, setView] = useState<MagpieView>();
  const [options, setOptions] = useState<MagpieOptions>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string }>();
  useEffect(() => {
    let live = true;
    const read = async () => {
      const data = await window.kaelvik
        .magpie("view")
        .catch(() => ({ error: t("magpie.unavailable") }));
      if (!live) return;
      if ("error" in data) {
        setNotice({ error: true, text: data.error });
        return;
      }
      setView(data);
      setOptions((o) => o ?? data.options);
    };
    void read();
    const timer = setInterval(() => void read(), 5000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [t]);
  const run = async (action: "sync" | "detect" | "disconnect") => {
    setBusy(true);
    setNotice(undefined);
    const data = await window.kaelvik
      .magpie(action, options)
      .catch(() => ({ error: t("magpie.unavailable") }));
    setBusy(false);
    if ("error" in data) {
      setNotice({ error: true, text: data.error });
      const current = await window.kaelvik.magpie("view").catch(() => undefined);
      if (current && !("error" in current)) setView(current);
    } else if (action === "detect")
      setNotice({ error: false, text: t("magpie.detected", { version: data.version ?? "" }) });
    else {
      setView(data);
      setOptions(data.options);
      setNotice({
        error: false,
        text: t(action === "sync" ? "market.log.synced" : "market.log.disconnected"),
      });
    }
    changed();
  };
  const message = notice && (
    <div role="status" className={notice.error ? "market-banner deny" : "market-banner ok"}>
      {notice.text}
    </div>
  );
  if (!view || !options) return message ?? <p className="sub">{t("common.loading")}</p>;
  const dirty = Object.keys(options).some(
    (key) => options[key as keyof MagpieOptions] !== view.options[key as keyof MagpieOptions],
  );
  const mcp =
    view.mcp === "conflict"
      ? t("magpie.conflict")
      : view.mcp === "ready"
        ? t("set.mcp.status.ready", { n: view.tools ?? 0 })
        : view.mcp === "failed"
          ? t("magpie.failed")
          : view.mcp === "off"
            ? options.agent
              ? t("magpie.empty")
              : ""
            : t("magpie.wait");
  const row = (
    key: Exclude<keyof MagpieOptions, "port">,
    label: string,
    items?: string[] | string,
  ) => (
    <div className="mp-feature">
      <label>
        <input
          type="checkbox"
          data-option={key}
          disabled={
            busy ||
            (key === "models" && options.agent) ||
            (key === "mcp" && view.managed) ||
            (key === "agent" && (view.managed || view.connected || !!view.failure))
          }
          checked={options[key] ?? false}
          onChange={(e) => {
            setNotice(undefined);
            setOptions({
              ...options,
              ...(key === "agent" ? { models: true, mcp: false, auto: false } : {}),
              [key]: e.target.checked,
            });
          }}
        />
        {label}
      </label>
      {view.connected &&
        view.options[key] &&
        (typeof items === "string" ? (
          <span className={key === "mcp" && view.mcp === "failed" ? "sub warn" : "sub"}>
            {items}
          </span>
        ) : (
          items &&
          (items.length ? (
            <details>
              <summary>{items.length}</summary>
              <div>
                {items.map((item) => (
                  <code key={item}>{item}</code>
                ))}
              </div>
            </details>
          ) : (
            <span className="sub">{t("magpie.empty")}</span>
          ))
        ))}
    </div>
  );
  return (
    <div className="mp-panel">
      <div className="row">
        <Icon name="globe" />
        <b>127.0.0.1</b>
        <input
          className="mp-port"
          type="number"
          aria-label={t("magpie.port")}
          value={options.port || ""}
          min={1}
          max={65535}
          disabled={busy}
          onChange={(e) => {
            setNotice(undefined);
            setOptions({ ...options, port: Number(e.target.value) });
          }}
        />
        <button
          type="button"
          className="btn mp-detect"
          disabled={busy || options.agent}
          onClick={() => void run("detect")}
        >
          {t("magpie.detect")}
        </button>
        <span className={view.failure ? "tag deny" : view.connected ? "tag ok" : "tag"}>
          {view.failure
            ? t("market.log.failed")
            : view.connected
              ? view.options.agent
                ? t("magpie.agentLoaded")
                : `${t("magpie.connected")} · ${view.version}`
              : t("magpie.idle")}
        </span>
      </div>
      <p className="sub">{t(options.agent ? "magpie.agentScope" : "magpie.scope")}</p>
      {options.agent && view.pluginFile && (
        <code className="mp-plugin-path">magpie plugin add "{view.pluginFile}"</code>
      )}
      <div className="mp-options">
        {row("agent", t("magpie.agent"))}
        {row("models", t("magpie.models"), view.models)}
        {row("skills", t("magpie.skills"), view.skills)}
        {row(
          "instructions",
          t("magpie.instructions"),
          view.instructions ? t("magpie.ready") : t("magpie.empty"),
        )}
        {row("mcp", "MCP Router", view.managed ? t("magpie.policy") : mcp)}
        {!options.agent && row("auto", t("magpie.auto"))}
      </div>
      {view.managed && <p className="sub">{t("magpie.policy")}</p>}
      {dirty && !notice && <span className="sub">{t("magpie.scopeChanged")}</span>}
      {message ?? (view.failure && <div className="market-banner deny">{view.failure}</div>)}
      <div className="row mp-controls">
        <button
          type="button"
          className="btn primary mp-sync"
          disabled={busy}
          onClick={() => void run("sync")}
        >
          {busy
            ? t("common.loading")
            : t(view.connected && !dirty ? "magpie.syncNow" : "magpie.sync")}
        </button>
        {(view.connected || view.failure) && (
          <button
            type="button"
            className="btn mp-disconnect"
            disabled={busy}
            onClick={() => void run("disconnect")}
          >
            {t("magpie.disconnect")}
          </button>
        )}
        {view.synced && (
          <span className="sub">
            {t("magpie.last", { at: new Date(view.synced).toLocaleString(locale) })}
          </span>
        )}
      </div>
    </div>
  );
}
