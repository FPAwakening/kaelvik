import { useCallback, useEffect, useState } from "react";
import type { MemoryRule, MemoryRulesView } from "../../shared.js";
import { tNow, useT } from "./i18n.js";

const tools: MemoryRule["tool"][] = [
  "file_write",
  "file_edit",
  "file_delete",
  "shell_run",
  "remember",
];

export function MemoryRules() {
  const t = useT();
  const [saved, setSaved] = useState<MemoryRulesView>();
  const [rules, setRules] = useState<MemoryRule[]>([]);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const load = useCallback(async () => {
    setBusy(true);
    try {
      const got = await window.kaelvik.memoryRules();
      if (typeof got === "string") {
        setSaved(undefined);
        setNotice(got);
        return;
      }
      setSaved(got);
      setRules(got.rules);
      setReview(false);
      setNotice("");
    } catch {
      setSaved(undefined);
      setNotice(tNow("set.memRule.unreadable"));
    } finally {
      setBusy(false);
    }
  }, []);
  // Initial read only. Language changes do not overwrite a draft.
  useEffect(() => {
    void load();
  }, [load]);
  const change = (id: string, diff: Partial<MemoryRule>) =>
    setRules((prev) => prev.map((rule) => (rule.id === id ? { ...rule, ...diff } : rule)));
  const save = async () => {
    if (!saved || !review || busy) return;
    setBusy(true);
    try {
      const next = await window.kaelvik.saveMemoryRules(saved.revision, rules);
      if (typeof next === "string") {
        setNotice(next);
        return;
      }
      setSaved(next);
      setRules(next.rules);
      setNotice(t("set.memRule.saved"));
    } catch {
      setNotice(t("set.memRule.invalid"));
    } finally {
      setBusy(false);
      setReview(false);
    }
  };
  const dirty = saved !== undefined && JSON.stringify(rules) !== JSON.stringify(saved.rules);
  return (
    <details className="card model" data-memory-rules="">
      <summary>{t("set.memRule.title")}</summary>
      <p className="sub">{t("set.memRule.hint")}</p>
      {rules.map((rule) => (
        <fieldset
          key={rule.id}
          className="grid"
          data-memory-rule={rule.id}
          disabled={review || busy || !saved}
        >
          <label>
            <input
              type="checkbox"
              checked={rule.enabled}
              onChange={(e) => change(rule.id, { enabled: e.target.checked })}
            />
            {t("set.memRule.enabled")}
          </label>
          <label>
            {t("set.memRule.tool")}
            <select
              value={rule.tool}
              onChange={(e) => change(rule.id, { tool: e.target.value as MemoryRule["tool"] })}
            >
              {tools.map((tool) => (
                <option key={tool} value={tool}>
                  {tool}
                </option>
              ))}
            </select>
          </label>
          <label className="wide">
            {t("set.memRule.value")}
            <input
              data-rule-value=""
              maxLength={2048}
              value={rule.equals}
              onChange={(e) => change(rule.id, { equals: e.target.value })}
            />
          </label>
          <label className="wide">
            {t("set.memRule.reason")}
            <input
              data-rule-reason=""
              maxLength={240}
              value={rule.reason}
              onChange={(e) => change(rule.id, { reason: e.target.value })}
            />
          </label>
          <span className="sub">{rule.id}</span>
          <button
            type="button"
            className="btn"
            onClick={() => setRules((old) => old.filter((item) => item.id !== rule.id))}
          >
            {t("set.memRule.remove")}
          </button>
        </fieldset>
      ))}
      {review && <p role="status">{t("set.memRule.confirm")}</p>}
      <div className="actions">
        {!review && saved && (
          <button
            className="btn"
            type="button"
            data-rule-add=""
            disabled={busy || rules.length >= 64}
            onClick={() => {
              setNotice("");
              setRules((prev) => [
                ...prev,
                {
                  id: `r-${crypto.randomUUID()}`,
                  enabled: true,
                  tool: "file_edit",
                  equals: "",
                  reason: "",
                },
              ]);
            }}
          >
            {t("set.memRule.add")}
          </button>
        )}
        {dirty && !review && (
          <button
            className="btn primary"
            type="button"
            data-rule-review=""
            disabled={busy || rules.some((rule) => !rule.equals.trim() || !rule.reason.trim())}
            onClick={() => {
              setNotice("");
              setReview(true);
            }}
          >
            {t("set.memRule.review")}
          </button>
        )}
        {review && (
          <>
            <button
              className="btn primary"
              type="button"
              data-rule-confirm=""
              disabled={busy}
              onClick={() => void save()}
            >
              {t("set.memRule.apply")}
            </button>
            <button className="btn" type="button" disabled={busy} onClick={() => setReview(false)}>
              {t("common.cancel")}
            </button>
          </>
        )}
        {!review && (dirty || !saved || notice) && (
          <button className="btn" type="button" disabled={busy} onClick={() => void load()}>
            {t("set.memRule.reload")}
          </button>
        )}
      </div>
      {notice && (
        <p role="status" data-rule-notice="">
          {notice}
        </p>
      )}
    </details>
  );
}
