import { useEffect, useRef, useState } from "react";
import type { HoronSyncAction, HoronSyncView } from "../../horon-sync.js";
import type { Attachment } from "../../shared.js";
import { useT } from "./i18n.js";

function useSync(
  sessionId: string | undefined,
  onReference?: (session: string, item: Attachment) => boolean,
) {
  const [state, setState] = useState<HoronSyncView>();
  const [busy, setBusy] = useState(false);
  const [limit, setLimit] = useState(false);
  const pending = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    pending.current = false;
    setBusy(false);
    let alive = true;
    setState(undefined);
    const poll = async () => {
      if (!sessionId || pending.current) return;
      const ticket = generation.current;
      try {
        const result = await window.kaelvik.horonSync(sessionId, "state");
        if (alive && ticket === generation.current && !pending.current) setState(result?.state);
      } catch {
        if (alive && ticket === generation.current && !pending.current) setState(undefined);
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 2500);
    return () => {
      alive = false;
      generation.current++;
      pending.current = false;
      clearInterval(timer);
    };
  }, [sessionId]);
  const action = async (command: HoronSyncAction, token?: string) => {
    if (!sessionId || pending.current) return;
    pending.current = true;
    const ticket = ++generation.current;
    setBusy(true);
    setLimit(false);
    try {
      const result = await window.kaelvik.horonSync(sessionId, command, token);
      if (ticket !== generation.current) return;
      setState(result?.state);
      if (result?.attachment && onReference && !onReference(sessionId, result.attachment))
        setLimit(true);
    } catch {
      if (ticket === generation.current)
        setState({ status: "stale", guard: state?.guard ?? false });
    } finally {
      if (ticket === generation.current) {
        pending.current = false;
        setBusy(false);
      }
    }
  };
  return { state, busy, limit, action };
}

/** Also available when the extension is unavailable but an old guard remains fail-closed. */
export function HoronStaleNotice({ sessionId }: { sessionId: string | undefined }) {
  const t = useT();
  const { state, busy, action } = useSync(sessionId);
  if (!state?.guard) return null;
  return (
    <section className="card market-runtime-card" data-horon-guard-notice="">
      <strong>
        {t(
          state.guardStale || state.status === "stale"
            ? "horon.sync.guardStaleTitle"
            : "horon.sync.guardActive",
        )}
      </strong>
      <p>
        {t(
          state.guardStale || state.status === "stale"
            ? "horon.sync.guardStale"
            : "horon.sync.guardHint",
        )}
      </p>
      <button
        type="button"
        className="btn"
        data-horon-guard-disconnect=""
        disabled={busy}
        onClick={() => void action("disconnect")}
      >
        {t("horon.sync.disconnect")}
      </button>
    </section>
  );
}

export function HoronSyncPanel({
  sessionId,
  onReference,
}: {
  sessionId: string | undefined;
  onReference: (session: string, item: Attachment) => boolean;
}) {
  const t = useT();
  const { state, busy, limit, action } = useSync(sessionId, onReference);
  const [confirmedToken, setConfirmedToken] = useState<string>();
  const selection = state?.status === "preview" || state?.status === "active" ? state : undefined;
  const confirmed = !!selection && confirmedToken === selection.token;
  const rules = selection?.data.kind === "rules" ? selection.data.snapshot : undefined;
  const output = selection?.data.kind === "output" ? selection.data.output : undefined;
  return (
    <section className="horon-panel" data-horon-sync="">
      <h3>{t("horon.sync.title")}</h3>
      <p className="sub">{t("horon.sync.hint")}</p>
      <div className="actions">
        <button
          type="button"
          className="btn"
          data-horon-sync-pick=""
          disabled={!sessionId || busy}
          onClick={() => void action("pick")}
        >
          {t("horon.sync.pick")}
        </button>
        {selection?.status === "active" && (
          <button
            type="button"
            className="btn"
            data-horon-sync-refresh=""
            disabled={busy}
            onClick={() => void action("refresh")}
          >
            {t("horon.sync.refresh")}
          </button>
        )}
        {state && state.status !== "idle" && (
          <button
            type="button"
            className="btn"
            data-horon-sync-disconnect=""
            disabled={busy}
            onClick={() => void action("disconnect")}
          >
            {t("horon.sync.disconnect")}
          </button>
        )}
      </div>
      {state?.guardStale && (
        <p role="status" className="warn">
          {t("horon.sync.guardStale")}
        </p>
      )}
      {state && ["denied", "invalid", "stale"].includes(state.status) && (
        <p role="status" className="warn" data-horon-sync-problem="">
          {t(`horon.sync.${state.status as "denied" | "invalid" | "stale"}`)}
        </p>
      )}
      {selection && (
        <div data-horon-sync-preview="">
          <p>
            {t("horon.sync.source")}: <code>{selection.source}</code>
          </p>
          <p data-horon-sync-status="">
            {t(selection.status === "preview" ? "horon.sync.preview" : "horon.sync.active")}
          </p>
          {rules && (
            <>
              <h4>{t("horon.sync.rules")}</h4>
              <p>
                {t("horon.sync.version")}: <code>{rules.version}</code>
              </p>
              <p>
                SHA-256: <code>{rules.digest}</code>
              </p>
              <ul>
                {rules.guards.map((g) => (
                  <li key={`${g.id}:${g.tool}`}>
                    <code>{g.tool}</code> · {t(g.deny ? "horon.sync.deny" : "horon.sync.notGrant")}
                  </li>
                ))}
              </ul>
              <p className="sub">{t("horon.sync.ruleWarning")}</p>
            </>
          )}
          {output && (
            <>
              <h4>{output.kind === "memory" ? t("horon.sync.memory") : output.event}</h4>
              {output.kind === "memory" && <p>{output.name}</p>}
              <pre>{output.text}</pre>
              <p className="sub">
                {t(
                  output.kind === "diagnostic"
                    ? "horon.sync.diagnostic"
                    : "horon.sync.contextWarning",
                )}
              </p>
            </>
          )}
          {selection.status === "preview" && (
            <>
              <label>
                <input
                  type="checkbox"
                  data-horon-sync-consent=""
                  checked={confirmed}
                  disabled={busy}
                  onChange={(e) =>
                    setConfirmedToken(e.target.checked ? selection.token : undefined)
                  }
                />
                {t(rules ? "horon.sync.consentRules" : "horon.sync.consent")}
              </label>
              <button
                className="btn primary"
                type="button"
                data-horon-sync-authorize=""
                disabled={!confirmed || busy}
                onClick={() => void action("authorize", selection.token)}
              >
                {t("horon.sync.authorize")}
              </button>
            </>
          )}
          {selection.status === "active" && output && output.kind !== "diagnostic" && (
            <button
              className="btn primary"
              type="button"
              data-horon-sync-reference=""
              disabled={busy}
              onClick={() => void action("reference", selection.token)}
            >
              {t("horon.reference")}
            </button>
          )}
        </div>
      )}
      {limit && (
        <p role="status" className="warn">
          {t("horon.limit")}
        </p>
      )}
    </section>
  );
}
