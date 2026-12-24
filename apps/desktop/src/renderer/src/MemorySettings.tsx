/**
 * The person's cross-project memory (`AGENTS.md` in the data directory): what
 * the agent is told about them no matter which project is open. Shown and
 * edited here so it is not an invisible file; the `remember` tool appends to
 * the same file. Owns its state like the other settings cards.
 */
import { useEffect, useState } from "react";
import { useT } from "./i18n.js";
import { MemoryRules } from "./MemoryRules.js";
import { Tip } from "./Settings.js";

export function MemorySettings({ hidden }: { hidden: boolean }) {
  const t = useT();
  const [file, setFile] = useState("");
  const [text, setText] = useState("");
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | undefined>();
  useEffect(() => {
    void window.kaelvik.memory().then((got) => {
      setFile(got.file);
      setText(got.text);
    });
  }, []);

  const save = async () => {
    const problem = await window.kaelvik.saveMemory(text);
    setNotice(
      problem === undefined
        ? { ok: true, text: t("set.memory.saved") }
        : { ok: false, text: problem },
    );
  };

  return (
    <section className="set-group" data-group="memory" data-category="skills" hidden={hidden}>
      <h4>
        {t("set.memory.h4")}
        <Tip>
          {t("set.memory.tip")}
          <code>{file}</code>
        </Tip>
      </h4>
      <div className="card model">
        <div className="grid">
          <label className="wide">
            {t("set.memory.label")}
            <textarea
              rows={8}
              value={text}
              placeholder={t("set.memory.ph")}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <div className="actions">
            <button type="button" className="btn primary" onClick={() => void save()}>
              {t("common.save")}
            </button>
            {notice !== undefined && (
              <span className={notice.ok ? "sub" : "sub warn"}>{notice.text}</span>
            )}
          </div>
        </div>
      </div>
      <MemoryRules />
    </section>
  );
}
