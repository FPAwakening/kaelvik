import { useEffect, useRef, useState } from "react";
import {
  DEV_HOOK_EVENTS,
  type DevHookEvent,
  type DevLiveAction,
  type DevLiveState,
} from "../../market-dev.js";
import { useT } from "./i18n.js";

/** Live observation is separate from the unsigned, no-execution package workbench. */
export function MarketLiveDebugger() {
  const t = useT();
  const [state, setState] = useState<DevLiveState>();
  const [breakpoints, setBreakpoints] = useState<DevHookEvent[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const polling = useRef(false);
  const controlling = useRef(false);
  const sequence = useRef(0);
  const mounted = useRef(false);
  const initialized = useRef(false);
  useEffect(() => {
    mounted.current = true;
    async function refresh() {
      if (polling.current || controlling.current) return;
      polling.current = true;
      const request = ++sequence.current;
      try {
        const next = await window.kaelvik.marketDevLive("state");
        if (!mounted.current || request !== sequence.current) return;
        setState(next);
        if (!initialized.current) {
          setBreakpoints(next.breakpoints);
          initialized.current = true;
        }
      } catch {
        if (mounted.current) setFailed(true);
      } finally {
        polling.current = false;
      }
    }
    void refresh();
    const timer = setInterval(() => void refresh(), 400);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, []);
  async function act(action: DevLiveAction, input?: unknown) {
    if (controlling.current) return;
    // Invalidate any outstanding read; control clicks never disappear behind polling.
    controlling.current = true;
    const request = ++sequence.current;
    setBusy(true);
    setFailed(false);
    try {
      const next = await window.kaelvik.marketDevLive(action, input);
      if (mounted.current && request === sequence.current) setState(next);
    } catch {
      if (mounted.current) setFailed(true);
    } finally {
      controlling.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  const rows = [...(state?.traces ?? [])].reverse();
  const waiting = rows.filter((row) => row.status === "waiting");
  return (
    <section className="card market-dev-live">
      <h2>{t("market.dev.liveTitle")}</h2>
      <p>{t("market.dev.liveHelp")}</p>
      {failed && <p role="alert">{t("market.dev.invalid")}</p>}
      {state && !state.scopeReady && <p className="market-banner">{t("market.dev.liveScope")}</p>}
      {state?.ownedElsewhere && <p role="alert">{t("market.dev.liveOwner")}</p>}
      {state?.scopeReady && !state.allowed && !state.ownedElsewhere && (
        <p role="alert">{t("market.dev.blocked")}</p>
      )}
      <div className="market-dev-breakpoints">
        {DEV_HOOK_EVENTS.map((event) => (
          <label key={event}>
            <input
              type="checkbox"
              value={event}
              checked={breakpoints.includes(event)}
              disabled={busy || !state?.allowed}
              onChange={(e) =>
                setBreakpoints((old) =>
                  e.target.checked ? [...old, event] : old.filter((item) => item !== event),
                )
              }
            />{" "}
            {event}
          </label>
        ))}
      </div>
      <div className="market-dev-actions">
        <button
          type="button"
          className="btn primary"
          data-live="attach"
          disabled={busy || !state?.allowed}
          onClick={() => void act("attach", breakpoints)}
        >
          {t(state?.attached ? "market.dev.liveUpdate" : "market.dev.liveAttach")}
        </button>
        <button
          type="button"
          className="btn"
          data-live="detach"
          disabled={busy || !state?.attached}
          onClick={() => void act("detach")}
        >
          {t("market.dev.liveDetach")}
        </button>
        <button
          type="button"
          className="btn"
          data-live="clear"
          disabled={busy || !state?.attached}
          onClick={() => void act("clear")}
        >
          {t("market.dev.liveClear")}
        </button>
      </div>
      {state?.attached && (
        <>
          <p className="market-banner ok" role="status">
            {t("market.dev.liveAttached")}
          </p>
          <p className="sub">
            {t("market.dev.liveSafety")} {t("market.dev.liveNoUndo")}
          </p>
          {waiting.map((row) => (
            <div className="market-dev-paused" key={row.id}>
              <b>
                {t("market.dev.liveWaiting")} · {row.event}
              </b>
              <span>
                {t("market.dev.liveRemaining", {
                  n: Math.max(0, Math.ceil(((row.expiresAt ?? Date.now()) - Date.now()) / 1000)),
                })}
              </span>
              <div className="market-dev-actions">
                <button
                  type="button"
                  className="btn primary"
                  data-live="continue"
                  data-trace={row.id}
                  disabled={busy}
                  onClick={() => void act("continue", row.id)}
                >
                  {t("market.dev.liveContinue")}
                </button>
                <button
                  type="button"
                  className="btn"
                  data-live="stop"
                  data-trace={row.id}
                  disabled={busy}
                  onClick={() => void act("stop", row.id)}
                >
                  {t("market.dev.liveStop")}
                </button>
              </div>
            </div>
          ))}
          <h3>{t("market.dev.liveTrace")}</h3>
          {rows.length === 0 && <p className="sub">{t("market.dev.liveEmpty")}</p>}
          {rows.map((row) => (
            <details key={row.id} className="market-dev-live-row" data-status={row.status}>
              <summary>
                <b>{row.event}</b> <span>{t(`market.dev.status.${row.status}`)}</span>{" "}
                <span className="sub">
                  {row.durationMs === undefined ? "" : `${row.durationMs} ms`}
                </span>
              </summary>
              <div className="market-dev-live-data">
                <span>
                  {t(
                    row.source === "market" ? "market.dev.liveMarket" : "market.dev.liveConfigured",
                  )}{" "}
                  · {row.hookId}
                </span>
                <span className="sub">
                  {new Date(row.at).toLocaleTimeString()}
                  {row.waitMs === undefined
                    ? ""
                    : ` · ${t("market.dev.liveWait")}: ${row.waitMs} ms`}
                </span>
                <b>{t("market.dev.liveInput")}</b>
                <pre>{JSON.stringify(row.input, null, 2)}</pre>
                {row.output && (
                  <>
                    <b>{t("market.dev.liveOutput")}</b>
                    <pre>{JSON.stringify(row.output, null, 2)}</pre>
                  </>
                )}
                {row.replayOf && <span className="sub">{t("market.dev.liveReplayOnly")}</span>}
                {!["waiting", "running", "replayed"].includes(row.status) && (
                  <button
                    type="button"
                    className="btn"
                    data-live="replay"
                    data-trace={row.id}
                    disabled={busy}
                    onClick={() => void act("replay", row.id)}
                  >
                    {t("market.dev.liveReplay")}
                  </button>
                )}
              </div>
            </details>
          ))}
        </>
      )}
    </section>
  );
}
