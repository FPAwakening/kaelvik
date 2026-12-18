import { useState } from "react";
import { Icon } from "./Icon.js";
import { useT } from "./i18n.js";

/**
 * The linked-directories menu in the composer bar (ADR 0091): what the
 * project's file tools can reach beyond the project itself. Checking a
 * suggestion links it, unchecking a linked dir unlinks it — the same list the
 * settings page edits, so the person's word about reach lives in one place.
 * Changes apply to conversations started afterwards.
 */
export function LinkedDirsMenu() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [linked, setLinked] = useState<string[]>([]);
  const [suggested, setSuggested] = useState<string[]>([]);

  const toggle = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    void window.kaelvik.linkedDirs().then(setLinked);
    void window.kaelvik.linkedSuggest().then(setSuggested);
  };
  const link = (dir: string) => {
    void window.kaelvik.linkDir(dir).then((dirs) => {
      setLinked(dirs);
      setSuggested((known) => known.filter((item) => item !== dir));
    });
  };
  const unlink = (dir: string) => {
    void window.kaelvik.unlinkDir(dir).then((dirs) => {
      setLinked(dirs);
      void window.kaelvik.linkedSuggest().then(setSuggested);
    });
  };
  const pick = () => {
    void window.kaelvik.linkDir().then((dirs) => {
      setLinked(dirs);
      void window.kaelvik.linkedSuggest().then(setSuggested);
    });
  };

  return (
    <span className={`pick linked-pick${open ? " open" : ""}`}>
      <button
        type="button"
        className={linked.length > 0 ? "pill on" : "pill"}
        aria-label={t("linked.menu.aria")}
        aria-expanded={open}
        aria-haspopup="menu"
        title={t("linked.menu.title")}
        onClick={() => toggle(!open)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setOpen(false);
        }}
      >
        <Icon name="folder" size={13} />
        {linked.length > 0 ? ` ${linked.length}` : ""} <Icon name="down" size={11} />
      </button>
      {open && (
        <>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: a click anywhere off the list closes it without picking, like every other popover here */}
          <span className="pick-back" onClick={() => setOpen(false)} onKeyDown={() => {}} />
          <span className="pick-menu linked-menu" role="menu">
            {linked.length === 0 && suggested.length === 0 && (
              <span className="linked-empty">{t("linked.empty")}</span>
            )}
            {linked.map((dir) => (
              <button
                key={dir}
                type="button"
                role="menuitemcheckbox"
                aria-checked={true}
                title={dir}
                onClick={() => unlink(dir)}
              >
                <span className="linked-check on" />
                <span className="linked-path">{dir}</span>
              </button>
            ))}
            {suggested.length > 0 && <span className="linked-h">{t("linked.menu.recent")}</span>}
            {suggested.map((dir) => (
              <button
                key={dir}
                type="button"
                role="menuitemcheckbox"
                aria-checked={false}
                title={dir}
                onClick={() => link(dir)}
              >
                <span className="linked-check" />
                <span className="linked-path">{dir}</span>
              </button>
            ))}
            <button type="button" className="linked-add" onClick={pick}>
              {t("linked.add")}
            </button>
          </span>
        </>
      )}
    </span>
  );
}
