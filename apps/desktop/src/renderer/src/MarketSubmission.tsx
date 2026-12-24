import { useState } from "react";
import type { SubmissionDraft } from "../../shared.js";
import { useT } from "./i18n.js";

const form =
  "https://github.com/FPAwakening/kaelvik-market/issues/new?template=extension-submission.yml";

export function MarketSubmission() {
  const t = useT();
  const [draft, setDraft] = useState<SubmissionDraft>();
  const [confirmed, setConfirmed] = useState(false);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pick = async () => {
    setBusy(true);
    setDraft(undefined);
    setConfirmed(false);
    setSaved("");
    setError("");
    try {
      const result = await window.kaelvik.marketSubmissionDraft();
      if (result && "error" in result) setError(result.error);
      else setDraft(result);
    } catch {
      setError(t("market.submission.failed"));
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (!draft || !confirmed) return;
    setBusy(true);
    setError("");
    try {
      const result = await window.kaelvik.marketSubmissionSave(draft.packageDigest);
      if (result && "error" in result) setError(result.error);
      else if (result) setSaved(result.name);
    } catch {
      setError(t("market.submission.failed"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card market-submission">
      <h2>{t("market.submission.title")}</h2>
      <p>{t("market.submission.help")}</p>
      <p className="sub">{t("market.submission.require")}</p>
      <button className="btn sub-pick" type="button" disabled={busy} onClick={pick}>
        {t("market.submission.pick")}
      </button>
      {draft && (
        <>
          <p>
            <strong>
              {draft.id}@{draft.version}
            </strong>{" "}
            · {draft.type}
          </p>
          <p>
            {t("market.fact.perms")}：<code>{draft.permissions.join(", ") || "∅"}</code>
          </p>
          <p className="sub-channel">
            {t(
              draft.channel === "stable" ? "market.submission.stable" : "market.submission.runtime",
            )}
          </p>
          <p>
            SHA-256 · <code className="sub-digest">{draft.packageDigest}</code>
          </p>
          <details>
            <summary>{t("market.fact.files", { n: draft.files.length })}</summary>
            <pre>{draft.files.map((f) => `${f.path} · ${f.size} B\n${f.sha256}`).join("\n\n")}</pre>
          </details>
          {!saved && (
            <>
              <label>
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />{" "}
                {t("market.submission.confirm")}
              </label>
              <button
                type="button"
                className="btn primary sub-save"
                onClick={save}
                disabled={busy || !confirmed}
              >
                {t("market.submission.save")}
              </button>
            </>
          )}
        </>
      )}
      {saved && (
        <>
          <div role="status" className="market-banner ok">
            {t("market.submission.saved", { name: saved })}
          </div>
          <p>{t("market.submission.next")}</p>
          <a className="sub-form" href={form} target="_blank" rel="noreferrer">
            {t("market.submission.form")}
          </a>
        </>
      )}
      {error && (
        <p role="alert" className="market-banner deny">
          {error}
        </p>
      )}
    </section>
  );
}
