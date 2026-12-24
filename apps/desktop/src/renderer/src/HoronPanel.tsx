import { useEffect, useRef, useState } from "react";
import type { Attachment, HoronPreview } from "../../shared.js";
import { HoronSyncPanel } from "./HoronSyncPanel.js";
import { useT } from "./i18n.js";

export function HoronPanel({
  sessionId,
  sessionLabel,
  onReference,
}: {
  sessionId: string | undefined;
  sessionLabel: string | undefined;
  onReference: (sessionId: string, item: Attachment) => boolean;
}) {
  const t = useT();
  const [raw, setRaw] = useState("");
  const [preview, setPreview] = useState<HoronPreview>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<"invalid" | "stale" | "limit">();
  const owner = useRef(true);
  useEffect(() => {
    owner.current = true;
    return () => {
      owner.current = false;
    };
  }, []);
  const token = preview?.token;
  useEffect(
    () => () => {
      if (token) void window.kaelvik.horonCancel(token).catch(() => undefined);
    },
    [token],
  );
  const inspect = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      const next = await window.kaelvik.horonPreview(sessionId, raw);
      if (!owner.current) {
        if (next) void window.kaelvik.horonCancel(next.token);
        return;
      }
      setPreview(next ?? undefined);
      if (next) setRaw("");
      else setFeedback("invalid");
    } catch {
      if (owner.current) setFeedback("stale");
    } finally {
      if (owner.current) setBusy(false);
    }
  };
  const reference = async () => {
    if (!sessionId || !preview || busy) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      const item = await window.kaelvik.horonReference(sessionId, preview.token);
      if (!owner.current) return;
      if (!item) {
        setFeedback("stale");
        setPreview(undefined);
      } else if (!onReference(sessionId, item)) {
        setFeedback("limit");
        setPreview(undefined);
      }
    } catch {
      if (owner.current) setFeedback("stale");
    } finally {
      if (owner.current) setBusy(false);
    }
  };
  return (
    <>
      <section className="horon-panel" data-horon-panel="">
        <h3 className="wide">{t("horon.title")}</h3>
        <p className="sub wide">{t("horon.hint")}</p>
        <p className="wide">
          {sessionId
            ? t("horon.session", { session: sessionLabel || sessionId })
            : t("horon.noSession")}
        </p>
        {!preview && (
          <label className="wide">
            {t("horon.output")}
            <textarea
              rows={6}
              maxLength={65536}
              data-horon-output=""
              value={raw}
              disabled={!sessionId || busy}
              onChange={(e) => setRaw(e.target.value)}
              placeholder={'{"hookSpecificOutput": {...}}'}
            />
          </label>
        )}
        {preview && (
          <div className="wide" data-horon-preview="">
            <p>
              <strong>{preview.output.event}</strong>
            </p>
            <p>
              {t(preview.output.kind === "diagnostic" ? "horon.diagnostic" : "horon.referenceHint")}
            </p>
            <pre>{preview.output.text}</pre>
          </div>
        )}
        <div className="actions wide">
          {!preview && (
            <button
              type="button"
              className="btn"
              data-horon-inspect=""
              disabled={!sessionId || !raw.trim() || busy}
              onClick={() => void inspect()}
            >
              {t("horon.inspect")}
            </button>
          )}
          {preview?.output.kind === "context" && (
            <button
              type="button"
              className="btn primary"
              data-horon-reference=""
              disabled={busy}
              onClick={() => void reference()}
            >
              {t("horon.reference")}
            </button>
          )}
          {preview && (
            <button
              type="button"
              className="btn"
              data-horon-discard=""
              disabled={busy}
              onClick={() => setPreview(undefined)}
            >
              {t("common.close")}
            </button>
          )}
        </div>
        {feedback && (
          <p role="status" className="sub warn wide">
            {t(`horon.${feedback}`)}
          </p>
        )}
      </section>
      <HoronSyncPanel key={sessionId} sessionId={sessionId} onReference={onReference} />
    </>
  );
}
