import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "./i18n.js";
import { Backdrop } from "./ui.js";

export interface PaletteItem {
  id: string;
  label: string;
  /** Which kind of thing it is: 操作, 会话, 设置, 模型. */
  group: string;
  /** Shown on the right: a shortcut or a detail. */
  hint?: string;
  /** Extra words it can be found by. */
  words?: string;
  run: () => void;
}

/**
 * Ctrl/⌘+K: one box to reach conversations, models, settings and actions by
 * typing part of their name. Arrow keys move, Enter runs, Esc closes.
 */
export function Palette({
  items,
  onClose,
}: {
  items: readonly PaletteItem[];
  onClose: () => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [pick, setPick] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const matches = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return items
      .filter((item) => {
        const text = `${item.label} ${item.group} ${item.words ?? ""}`.toLowerCase();
        return terms.every((term) => text.includes(term));
      })
      .slice(0, 50);
  }, [items, query]);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${pick}"]`)?.scrollIntoView({ block: "nearest" });
  }, [pick]);
  const run = (item: PaletteItem | undefined) => {
    if (item === undefined) return;
    onClose();
    item.run();
  };
  return (
    <Backdrop back="palette-back" className="palette" label={t("pal.title")} onClose={onClose}>
      <input
        // biome-ignore lint/a11y/noAutofocus: the palette exists to be typed into
        autoFocus
        value={query}
        placeholder={t("pal.ph")}
        aria-label={t("pal.search")}
        onChange={(event) => {
          setQuery(event.target.value);
          setPick(0);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setPick((value) => Math.min(value + 1, matches.length - 1));
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setPick((value) => Math.max(value - 1, 0));
          } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            run(matches[pick]);
          } else if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
        }}
      />
      <div className="palette-list" ref={list} role="listbox">
        {matches.length === 0 && <p className="sub">{t("pal.none", { q: query.trim() })}</p>}
        {matches.map((item, index) => (
          <button
            type="button"
            role="option"
            aria-selected={index === pick}
            key={item.id}
            data-index={index}
            className={index === pick ? "on" : undefined}
            onMouseEnter={() => setPick(index)}
            onClick={() => run(item)}
          >
            <span className="tag">{item.group}</span>
            <span className="clip">{item.label}</span>
            {item.hint !== undefined && <kbd>{item.hint}</kbd>}
          </button>
        ))}
      </div>
    </Backdrop>
  );
}
