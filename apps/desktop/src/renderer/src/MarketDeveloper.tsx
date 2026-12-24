import { TOOL_NAMES } from "@kaelvik/protocol";
import { useEffect, useState } from "react";
import {
  DEV_HOOK_EVENTS,
  type DevHookEvent,
  type MarketDevAction,
  type MarketDevFixture,
  type MarketDevState,
} from "../../market-dev.js";
import { useT } from "./i18n.js";
import { MarketLiveDebugger } from "./MarketLiveDebugger.js";

export function MarketDeveloper() {
  const t = useT();
  const [state, setState] = useState<MarketDevState>();
  const [busy, setBusy] = useState(false);
  const [tool, setTool] = useState<string>("file_delete");
  const [event, setEvent] = useState<DevHookEvent>("before_tool");
  const [toolError, setToolError] = useState(false);
  const [failed, setFailed] = useState(false);
  async function act(action: MarketDevAction) {
    setBusy(true);
    setFailed(false);
    try {
      const input: MarketDevFixture =
        event === "before_tool"
          ? { event, tool }
          : event === "after_tool"
            ? { event, tool, isError: toolError }
            : { event };
      setState(await window.kaelvik.marketDev(action, action === "simulate" ? input : undefined));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    let active = true;
    void window.kaelvik
      .marketDev("state")
      .then((next) => {
        if (active) setState(next);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, []);
  const loaded = state?.loaded;
  const log = state?.logs[0];
  const result = log?.result;
  return (
    <div className="market-author market-dev">
      <section className="card">
        <h2>{t("market.dev.title")}</h2>
        <p>{t("market.dev.workbenchHelp")}</p>
        {state && !state.allowed && (
          <p className="market-banner deny" role="alert">
            {t("market.dev.blocked")}
          </p>
        )}
        {failed && <p role="alert">{t("market.dev.invalid")}</p>}
        <label className="market-dev-toggle">
          <input
            type="checkbox"
            checked={state?.enabled ?? false}
            disabled={!state?.allowed || busy}
            onChange={(e) => void act(e.target.checked ? "enable" : "disable")}
          />
          {t("market.dev.toggle")}
        </label>
      </section>
      {state?.enabled && (
        <>
          <section className="card">
            <h2>{t("market.dev.install")}</h2>
            <p>{t("market.dev.installHelp")}</p>
            <div className="market-dev-actions">
              {(["loadDir", "loadPack", "reload", "save", "clear"] as const).map((action) => (
                <button
                  type="button"
                  data-action={action}
                  className="btn"
                  key={action}
                  disabled={
                    busy ||
                    (action === "save" && !loaded) ||
                    (action === "reload" &&
                      !loaded &&
                      !state.logs.some((row) =>
                        ["loadDir", "loadPack", "reload"].includes(row.action),
                      ))
                  }
                  onClick={() => void act(action)}
                >
                  {t(`market.dev.${action}`)}
                </button>
              ))}
            </div>
            {log && ["loadDir", "loadPack", "reload", "save"].includes(log.action) && (
              <p role="status" className={`market-banner ${result === "invalid" ? "deny" : "ok"}`}>
                {t(`market.dev.${log.result}`)}
                {log.error && ` · ${t(`market.dev.${log.error}`)}`}
              </p>
            )}
            {loaded && (
              <div className="market-dev-loaded">
                <b>
                  {loaded.id}@{loaded.version}
                </b>
                <p>
                  {loaded.type} · {t("market.dev.fixtureOnly")}
                </p>
                <p>
                  {t("market.fact.perms")}: <code>{loaded.permissions.join(", ")}</code>
                </p>
                <p className="sub">{loaded.digest}</p>
                <details>
                  <summary>{t("market.fact.files", { n: loaded.files.length })}</summary>
                  <ul>
                    {loaded.files.map((file) => (
                      <li key={file.path}>
                        {file.path} · {file.size} B
                      </li>
                    ))}
                  </ul>
                </details>
              </div>
            )}
          </section>
          <section className="card">
            <h2>{t("market.dev.simulate")}</h2>
            <p>{t("market.dev.simulateAll")}</p>
            <div className="market-dev-actions">
              <label>
                {t("market.dev.event")}{" "}
                <select
                  className="market-dev-event"
                  aria-label={t("market.dev.event")}
                  disabled={busy || loaded?.type !== "hook"}
                  value={event}
                  onChange={(e) => setEvent(e.target.value as DevHookEvent)}
                >
                  {DEV_HOOK_EVENTS.map((name) => (
                    <option value={name} key={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t("market.dev.tool")}{" "}
                <select
                  className="market-dev-tool"
                  aria-label={t("market.dev.tool")}
                  disabled={
                    busy ||
                    loaded?.type !== "hook" ||
                    (event !== "before_tool" && event !== "after_tool")
                  }
                  value={tool}
                  onChange={(e) => setTool(e.target.value)}
                >
                  {TOOL_NAMES.map((name) => (
                    <option value={name} key={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              {event === "after_tool" && (
                <label>
                  <input
                    type="checkbox"
                    checked={toolError}
                    disabled={busy || loaded?.type !== "hook"}
                    onChange={(e) => setToolError(e.target.checked)}
                  />{" "}
                  {t("market.dev.fixtureError")}
                </label>
              )}
              <button
                className="btn primary"
                type="button"
                data-action="simulate"
                disabled={busy || loaded?.type !== "hook"}
                onClick={() => void act("simulate")}
              >
                {t("market.dev.run")}
              </button>
            </div>
          </section>
          <MarketLiveDebugger />
          <section className="card">
            <h2>{t("market.dev.trace")}</h2>
            <p>{t("market.dev.traceHelp")}</p>
            {state.logs.map((row) => (
              <div className="market-dev-log" key={row.sequence} data-result={row.result}>
                <b>{t(`market.dev.${row.action}`)}</b>
                <span className="sub">
                  {new Date(row.at).toLocaleTimeString()} · {row.durationMs} ms
                </span>
                {row.target && <code>{row.target}</code>}
                {row.input && <code>{JSON.stringify(row.input)}</code>}
                <span className="market-dev-result">
                  {t(`market.dev.${row.result}`)}
                  {row.error && ` · ${t(`market.dev.${row.error}`)}`}
                </span>
              </div>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
