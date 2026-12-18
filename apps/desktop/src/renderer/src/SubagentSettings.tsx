import { useEffect, useState } from "react";
import { useT } from "./i18n.js";

/**
 * Whether the agent may hand changes to writable subagents, each working in a
 * git worktree of its own, and how many at once. Read-only investigations are
 * always available. Saved as soon as it changes; applies from the next message.
 */
export function SubagentSettings() {
  const t = useT();
  const [prefs, setPrefs] = useState<{ writable: boolean; max: number }>();
  useEffect(() => {
    void window.kaelvik.subagentPrefs().then(setPrefs);
  }, []);
  if (prefs === undefined) return null;
  const save = async (next: { writable?: boolean; max?: number }) =>
    setPrefs(await window.kaelvik.setSubagentPrefs(next));
  return (
    <div className="card sa-settings">
      <label className="check">
        <input
          type="checkbox"
          aria-label={t("sub.writable.aria")}
          checked={prefs.writable}
          onChange={(event) => void save({ writable: event.target.checked })}
        />
        {t("sub.writable")}
      </label>
      <label className="sa-max">
        {t("sub.max")}
        <input
          type="number"
          min={1}
          max={8}
          aria-label={t("sub.maxAria")}
          value={prefs.max}
          disabled={!prefs.writable}
          onChange={(event) => void save({ max: Number(event.target.value) })}
        />
      </label>
      <p className="sub">
        {t("sub.note1")}
        <code>delegate</code>
        {t("sub.note2")}
        <code>file_edit</code>
        {t("sub.note3")}
      </p>
    </div>
  );
}
