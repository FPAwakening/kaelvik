import { useEffect, useState } from "react";
import { useT } from "./i18n.js";

/**
 * The directories the person linked to this project so the file tools can
 * also reach them by absolute path (ADR 0091). The list itself is the
 * permission: there is nothing else to save, each change takes effect for
 * conversations started after it.
 */
export function LinkedDirs() {
  const t = useT();
  const [dirs, setDirs] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    void window.kaelvik.linkedDirs().then((dirs) => {
      setDirs(dirs);
      setLoaded(true);
    });
  }, []);
  if (!loaded) return null;

  return (
    <div className="verify-settings">
      <div className="card verify-form">
        <div className="grid">
          {dirs.length === 0 && <p className="sub wide">{t("linked.empty")}</p>}
          {dirs.map((dir) => (
            <div key={dir} className="wide" style={{ display: "flex", gap: 8 }}>
              <code style={{ flex: 1, wordBreak: "break-all" }}>{dir}</code>
              <button
                type="button"
                className="btn"
                onClick={() => void window.kaelvik.unlinkDir(dir).then(setDirs)}
              >
                {t("linked.remove")}
              </button>
            </div>
          ))}
        </div>
      </div>
      <div className="actions">
        <button
          type="button"
          className="btn"
          onClick={() => void window.kaelvik.linkDir().then(setDirs)}
        >
          {t("linked.add")}
        </button>
        <span className="sub">{t("linked.note")}</span>
      </div>
    </div>
  );
}
