import { localText } from "@kaelvik/extensions/local";
import { useMemo, useState } from "react";
import type { ExtensionInput } from "../../shared.js";
import {
  defaultSkillId,
  type SkillDraft,
  type SkillExport,
  skillSource,
} from "../../skill-source.js";
import { useLocale, useT } from "./i18n.js";

export function SkillAuthoring({
  skill,
  demo,
}: {
  skill: Pick<ExtensionInput, "name" | "description" | "body">;
  demo: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const [meta, setMeta] = useState({
    title: demo ? t("set.skillSource.demoTitle") : "",
    author: "",
    id: "",
    version: "1.0.0",
  });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ draft: SkillDraft; result: SkillExport }>();
  const draft = useMemo(
    () => ({ ...meta, name: skill.name, description: skill.description, body: skill.body }),
    [meta, skill],
  );
  const preview = skillSource(draft);
  const result = notice?.draft === draft ? notice.result : undefined;
  const exportSource = async () => {
    if (busy || !preview.ok) return;
    setBusy(true);
    setNotice(undefined);
    try {
      setNotice({ draft, result: await window.kaelvik.exportSkillSource(draft) });
    } catch {
      setNotice({ draft, result: { status: "error", problem: "set.skillSource.failed" } });
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="model-advanced skill-source" open={demo}>
      <summary>{t("set.skillSource.preview")}</summary>
      <div className="skill-author">
        <span className="sub">{t("set.skillSource.scope")}</span>
        {preview.ok && (
          <div className="preset-strip skill-preview">
            <div className="model-card-summary">
              <b>{localText(preview.manifest.name, locale)}</b>
              <span className="pill">{preview.manifest.version}</span>
              <span className="sub">{preview.manifest.author.name}</span>
            </div>
            <span>{localText(preview.manifest.description, locale)}</span>
            <pre>{draft.body.trim()}</pre>
            <span className="sub">
              {t("ext.perm.agentSkill")} · <code>agent.skill</code>
            </span>
            <code className="sub">{preview.manifest.id}/ · extension.json · SKILL.md</code>
          </div>
        )}
        <details className="model-advanced">
          <summary>{t("set.skillSource.metadata")}</summary>
          <div className="grid">
            <label>
              {t("set.skillSource.title")}
              <input
                value={meta.title}
                placeholder={skill.name.trim().slice(0, 40)}
                maxLength={40}
                onChange={(event) => setMeta({ ...meta, title: event.target.value })}
              />
            </label>
            <label>
              {t("set.skillSource.author")}
              <input
                value={meta.author}
                placeholder={meta.id.split(".")[0] || "local"}
                maxLength={60}
                onChange={(event) => setMeta({ ...meta, author: event.target.value })}
              />
            </label>
            <label>
              {t("set.skillSource.id")}
              <input
                value={meta.id}
                placeholder={defaultSkillId(skill.name)}
                spellCheck={false}
                onChange={(event) => setMeta({ ...meta, id: event.target.value })}
              />
            </label>
            <label>
              {t("set.skillSource.version")}
              <input
                value={meta.version}
                spellCheck={false}
                onChange={(event) => setMeta({ ...meta, version: event.target.value })}
              />
            </label>
          </div>
        </details>
        <div className="actions">
          <button
            className="btn skill-export"
            type="button"
            disabled={busy || !preview.ok}
            onClick={() => void exportSource()}
          >
            {t("set.skillSource.export")}
          </button>
          {!preview.ok && <span className="sub warn">{t(preview.problem)}</span>}
          {result?.status === "error" && (
            <span className="sub warn" role="alert">
              {t(result.problem)}
            </span>
          )}
          {result?.status === "saved" && (
            <span className="sub" role="status">
              {t("set.skillSource.saved", { path: result.path })}
            </span>
          )}
        </div>
      </div>
    </details>
  );
}
