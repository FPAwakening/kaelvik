import { useEffect, useState } from "react";
import type { InstalledView, MarketState } from "../../shared.js";
import { HoronStaleNotice } from "./HoronSyncPanel.js";
import { useT } from "./i18n.js";

export function MarketSessionRuntime({
  sessionId,
  sessionLabel,
  onOpenSession,
  state,
  selected,
}: {
  sessionId: string | undefined;
  sessionLabel: string | undefined;
  onOpenSession: (id: string) => void;
  state: MarketState;
  selected: InstalledView | undefined;
}) {
  const t = useT();
  const [choice, setChoice] = useState<{ id: string; active: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [feedback, setFeedback] = useState<
    "done" | "busy" | "unavailable" | "inactive" | "no-session"
  >();
  useEffect(() => {
    let current = true;
    if (sessionId)
      void window.kaelvik
        .marketRuntimeSelection(sessionId)
        .then((next) => {
          if (current) setChoice(next);
        })
        .catch(() => {
          if (current) setFeedback("unavailable");
        });
    return () => {
      current = false;
    };
  }, [sessionId]);
  const eligible = selected?.type === "mcp" || selected?.type === "sop";
  if (!eligible && !choice) return <HoronStaleNotice sessionId={sessionId} />;
  const use = async (id: string | null) => {
    if (!sessionId || busy) return;
    setBusy(true);
    setConfirm(false);
    try {
      const result = await window.kaelvik.marketUseRuntime(id, sessionId);
      if (result.ok && id !== null && selected?.type === "sop") {
        onOpenSession(sessionId);
        return;
      }
      setChoice(await window.kaelvik.marketRuntimeSelection(sessionId));
      setFeedback(
        result.ok
          ? "done"
          : result.code === "no-session" || result.code === "busy" || result.code === "inactive"
            ? result.code
            : "unavailable",
      );
    } catch {
      setFeedback("unavailable");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <HoronStaleNotice sessionId={sessionId} />
      <section
        className="card market-runtime-card"
        data-market-runtime=""
        aria-label={t("market.runtime.session")}
      >
        <div className="row">
          <h3>{t("market.runtime.session")}</h3>
          {sessionId && <span className="tag">{sessionLabel || sessionId}</span>}
        </div>
        {!sessionId && <p>{t("market.runtime.no-session")}</p>}
        {choice && (
          <>
            <p>
              {t(choice.active ? "market.runtime.selected" : "market.runtime.lost", {
                id: choice.id,
              })}
            </p>
            {confirm && <p>{t("market.runtime.confirm")}</p>}
            <div className="row ext-actions">
              <button
                type="button"
                className="btn"
                data-reset-mcp=""
                disabled={busy}
                onClick={() => (confirm ? void use(null) : setConfirm(true))}
              >
                {t(confirm ? "market.runtime.restore" : "market.runtime.reset")}
              </button>
              {confirm && (
                <button type="button" className="btn" onClick={() => setConfirm(false)}>
                  {t("common.cancel")}
                </button>
              )}
            </div>
          </>
        )}
        {eligible && (
          <>
            <p className="sub">
              {t(selected.type === "mcp" ? "market.runtime.mcpHint" : "market.runtime.sopHint")}
            </p>
            {(!choice?.active || choice.id !== selected.id) && (
              <button
                className="btn primary"
                data-use-runtime={selected.id}
                type="button"
                disabled={
                  busy ||
                  state.disabled ||
                  !sessionId ||
                  selected.status !== "active" ||
                  (choice?.active && choice.id === selected.id)
                }
                onClick={() => void use(selected.id)}
              >
                {t(selected.type === "mcp" ? "market.runtime.mcpUse" : "market.runtime.sopUse")}
              </button>
            )}
          </>
        )}
        {feedback && (
          <p className="sub" role="status">
            {t(`market.runtime.${feedback}`)}
          </p>
        )}
      </section>
    </>
  );
}
