import { useEffect, useState } from "react";
import type { VerifyProjectView, VerifySettingsView } from "../../shared.js";
import { useT } from "./i18n.js";
import { PickSelect } from "./PickMenu.js";

/** How the agent's edits are checked once it says it is done, as a form. */
export function Verify() {
  const t = useT();
  const [draft, setDraft] = useState<VerifySettingsView>();
  const [project, setProject] = useState<VerifyProjectView>();
  const [commands, setCommands] = useState("");
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();

  useEffect(() => {
    void window.kaelvik.verifySettings().then((view) => {
      setDraft(view.settings);
      setCommands(view.settings.commands.join("\n"));
      setProject(view.project);
    });
  }, []);
  if (draft === undefined) return null;

  const change = (patch: Partial<VerifySettingsView>) => {
    setDraft({ ...draft, ...patch });
    setDirty(true);
    setNotice(undefined);
  };
  const save = async () => {
    const problem = await window.kaelvik.saveVerifySettings({
      ...draft,
      commands: commands
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== ""),
    });
    setNotice(
      problem === undefined ? { ok: true, text: t("verify.saved") } : { ok: false, text: problem },
    );
    if (problem === undefined) setDirty(false);
  };

  return (
    <div className="verify-settings">
      <div className="card verify-form">
        <div className="grid">
          <label className="check wide">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(event) => change({ enabled: event.target.checked })}
            />
            {t("verify.enable")}
          </label>
          <label>
            {t("verify.rounds")}
            <input
              type="number"
              min={0}
              max={10}
              value={draft.maxRounds}
              onChange={(event) => change({ maxRounds: Number(event.target.value) })}
            />
          </label>
          <label>
            {t("verify.timeout")}
            <input
              type="number"
              min={5}
              max={3600}
              value={draft.timeoutSeconds}
              onChange={(event) => change({ timeoutSeconds: Number(event.target.value) })}
            />
          </label>
          {/* biome-ignore lint/a11y/noLabelWithoutControl: the caption pairs text with a PickSelect button, not a form control */}
          <label>
            {t("verify.scope")}
            <PickSelect
              ariaLabel={t("verify.scope.aria")}
              value={draft.scope}
              options={[
                { id: "affected", label: t("verify.scope.affected") },
                { id: "all", label: t("verify.scope.all") },
              ]}
              onPick={(id) => change({ scope: id === "all" ? "all" : "affected" })}
            />
          </label>
          <label className="check" title={t("verify.preapprove.title")}>
            <input
              type="checkbox"
              checked={draft.preapprove}
              onChange={(event) => change({ preapprove: event.target.checked })}
            />
            {t("verify.preapprove")}
          </label>
          <label className="wide">
            {t("verify.commands")}
            <textarea
              rows={3}
              value={commands}
              placeholder={t("verify.commands.ph")}
              onChange={(event) => {
                setCommands(event.target.value);
                setDirty(true);
                setNotice(undefined);
              }}
            />
          </label>
        </div>
        {project !== undefined && (
          <p className="sub">
            {t("verify.project.h")}
            {project.enabled === false ? t("verify.project.off") : ""}
            {project.commands !== undefined
              ? t("verify.project.commands", { n: project.commands.length })
              : ""}
            {project.maxRounds !== undefined
              ? t("verify.project.rounds", { n: project.maxRounds })
              : ""}
            {t("verify.project.tail")}
          </p>
        )}
      </div>
      <div className="actions">
        <button type="button" className="btn primary" disabled={!dirty} onClick={() => void save()}>
          {t("verify.save")}
        </button>
        {notice !== undefined && (
          <span className={notice.ok ? "sub" : "sub warn"}>{notice.text}</span>
        )}
      </div>
    </div>
  );
}
