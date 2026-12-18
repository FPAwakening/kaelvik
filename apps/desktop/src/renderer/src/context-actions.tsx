import { useEffect, useState } from "react";
import { useT } from "./i18n.js";
import { setOverlayOpen } from "./overlay.js";
import { type MenuItem, RowMenu, type Spot } from "./ui.js";

/** Input types whose box edits plain text (selectionStart works on them). */
const TEXT_FIELD_TYPES = new Set(["", "text", "search", "url", "tel", "email", "password"]);

/**
 * Window-wide text and image affordances: a right-click on a picture or on
 * selected text opens the little menu (pictures: view large / copy; a
 * selection: copy), and a click on a picture inside the conversation opens
 * the lightbox. Rows with their own context menu win: they prevent the
 * event first, so this listener leaves them alone.
 */
export function ContextActions() {
  const t = useT();
  const [menu, setMenu] = useState<{ at: Spot; items: MenuItem[] }>();
  const [zoom, setZoom] = useState<string>();
  /** Lightbox fit ↔ actual-size toggle. */
  const [actual, setActual] = useState(false);

  useEffect(() => {
    const onMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const items: MenuItem[] = [];
      const image =
        event.target instanceof HTMLImageElement && event.target.src.startsWith("data:")
          ? event.target
          : undefined;
      if (image !== undefined) {
        items.push(
          {
            label: t("ctx.viewImage"),
            run: () => {
              setActual(false);
              setZoom(image.src);
            },
          },
          {
            label: t("ctx.copyImage"),
            run: () => void window.kaelvik.copyImage(image.src),
          },
        );
      }
      const field =
        event.target instanceof HTMLTextAreaElement ||
        (event.target instanceof HTMLInputElement && TEXT_FIELD_TYPES.has(event.target.type))
          ? event.target
          : undefined;
      if (field !== undefined) {
        const start = field.selectionStart ?? 0;
        const end = field.selectionEnd ?? 0;
        const chosen = field.value.slice(start, end);
        const writable = !field.readOnly && !field.disabled;
        if (chosen !== "") {
          if (writable) {
            items.push({
              label: t("ctx.cut"),
              run: () => {
                field.focus();
                void window.kaelvik.copyText(chosen);
                // A real editing command keeps React's controlled value and the
                // field's own undo stack; assigning .value would do neither.
                document.execCommand("delete");
              },
            });
          }
          items.push({
            label: t("ctx.copy"),
            run: () => void window.kaelvik.copyText(chosen),
          });
        }
        if (writable) {
          items.push({
            label: t("ctx.paste"),
            run: () =>
              void window.kaelvik.readClipboard().then((text) => {
                if (text === "") return;
                field.focus();
                document.execCommand("insertText", false, text);
              }),
          });
        }
        if (field.value !== "") {
          items.push({
            label: t("ctx.selectAll"),
            run: () => {
              field.focus();
              field.select();
            },
          });
        }
      }
      const selection = window.getSelection()?.toString() ?? "";
      if (selection.trim() !== "") {
        items.push({
          label: t("ctx.copy"),
          run: () => void window.kaelvik.copyText(selection),
        });
      }
      if (items.length === 0) return;
      event.preventDefault();
      setMenu({ at: { x: event.clientX, y: event.clientY }, items });
    };
    const onClick = (event: MouseEvent) => {
      // Pictures inside the conversation open the lightbox; composer thumbs
      // and chrome images keep their own click (they are not inside .thread).
      if (
        event.target instanceof HTMLImageElement &&
        event.target.src.startsWith("data:") &&
        event.target.closest(".thread") !== null
      ) {
        setActual(false);
        setZoom(event.target.src);
      }
    };
    window.addEventListener("contextmenu", onMenu);
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("contextmenu", onMenu);
      window.removeEventListener("click", onClick);
    };
  }, [t]);

  useEffect(() => {
    if (zoom === undefined) return;
    // An embedded browser view would cover the lightbox; the panel parks it now.
    setOverlayOpen(true);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setZoom(undefined);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      setOverlayOpen(false);
      window.removeEventListener("keydown", onKey);
    };
  }, [zoom]);

  return (
    <>
      {menu !== undefined && (
        <RowMenu items={menu.items} at={menu.at} onClose={() => setMenu(undefined)} />
      )}
      {zoom !== undefined && (
        // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes the lightbox; the backdrop click is a second way out
        <div
          className="zoom-back"
          role="dialog"
          aria-label={t("ctx.viewImage")}
          onClick={() => setZoom(undefined)}
        >
          <button
            type="button"
            className="zoom-close"
            aria-label={t("common.close")}
            title={t("common.close")}
            onClick={() => setZoom(undefined)}
          >
            ×
          </button>
          {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: the picture itself is the fit/actual toggle */}
          <img
            className={actual ? "actual" : ""}
            src={zoom}
            alt=""
            onClick={(event) => {
              event.stopPropagation();
              setActual((was) => !was);
            }}
          />
        </div>
      )}
    </>
  );
}
