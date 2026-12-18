import { useState } from "react";
import type { OrgProbe } from "../../shared.js";
import { useT } from "./i18n.js";

/**
 * Joining an organization in three steps: the address, then the policy key it
 * reports with a fingerprint to compare with the administrator's, then
 * signing in. Applies at once; no restart.
 */
export function OrgWizard({
  current,
  onChanged,
}: {
  current: { url: string; policyKey: string };
  onChanged: () => void;
}) {
  const t = useT();
  const [url, setUrl] = useState(current.url);
  const [probe, setProbe] = useState<OrgProbe>();
  const [busy, setBusy] = useState(false);
  const [matches, setMatches] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string }>();

  const step =
    current.url !== "" && result === undefined
      ? 3
      : probe !== undefined && !("error" in probe)
        ? 2
        : 1;

  const look = async () => {
    setBusy(true);
    setResult(undefined);
    setMatches(false);
    setProbe(await window.kaelvik.probeOrg(url));
    setBusy(false);
  };

  const join = async () => {
    if (probe === undefined || "error" in probe) return;
    setBusy(true);
    const problem = await window.kaelvik.connectOrg({ url: probe.url, policyKey: probe.publicKey });
    setBusy(false);
    if (problem !== undefined) {
      setResult({ ok: false, text: problem });
      return;
    }
    setResult({ ok: true, text: t("org.joined") });
    onChanged();
  };

  const leave = async () => {
    setBusy(true);
    const problem = await window.kaelvik.connectOrg({ url: "", policyKey: "" });
    setBusy(false);
    setProbe(undefined);
    setResult(
      problem === undefined ? { ok: true, text: t("org.left") } : { ok: false, text: problem },
    );
    onChanged();
  };

  return (
    <div className="card wizard">
      <ol className="wizard-steps">
        <li className={step === 1 ? "on" : "done"}>{t("org.step.url")}</li>
        <li className={step === 2 ? "on" : step > 2 ? "done" : ""}>{t("org.step.key")}</li>
        <li className={step === 3 ? "on" : ""}>{t("org.step.signin")}</li>
      </ol>
      {current.url !== "" && (
        <p className="sub">
          {t("org.current")}
          <code>{current.url}</code>
          <button type="button" className="link-btn" disabled={busy} onClick={() => void leave()}>
            {t("org.leave")}
          </button>
        </p>
      )}
      <div className="perm-add">
        <input
          aria-label={t("org.url")}
          value={url}
          placeholder={t("org.url.ph")}
          onChange={(event) => {
            setUrl(event.target.value);
            setProbe(undefined);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") void look();
          }}
        />
        <button
          type="button"
          className="btn"
          disabled={busy || url.trim() === ""}
          onClick={() => void look()}
        >
          {busy && probe === undefined ? t("org.connecting") : t("org.connect")}
        </button>
      </div>
      {probe !== undefined && "error" in probe && <p className="sub warn">{probe.error}</p>}
      {probe !== undefined && !("error" in probe) && (
        <div className="wizard-key">
          <p className="sub">{t("org.key.tip")}</p>
          <code className="fingerprint">{probe.fingerprint}</code>
          {probe.insecure === true && <p className="sub warn">{t("org.key.insecure")}</p>}
          {probe.mismatch !== undefined ? (
            <p className="sub warn">{probe.mismatch}</p>
          ) : (
            <>
              <label className="check">
                <input
                  type="checkbox"
                  checked={matches}
                  onChange={(event) => setMatches(event.target.checked)}
                />
                {t("org.key.matches")}
              </label>
              <button
                type="button"
                className="btn primary"
                disabled={!matches || busy}
                onClick={() => void join()}
              >
                {t("org.join")}
              </button>
            </>
          )}
        </div>
      )}
      {result !== undefined && <p className={result.ok ? "sub" : "sub warn"}>{result.text}</p>}
    </div>
  );
}
