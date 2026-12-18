import { localText } from "@kaelvik/extensions/local";
import type { MessageKey } from "@kaelvik/i18n";
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import type { ActiveExtensions, CustomArt } from "../../shared.js";
import { Options } from "./Home.js";
import { Icon } from "./Icon.js";
import { useLocale, useT } from "./i18n.js";
import { ACCENTS, type Artwork, BUILT_IN_ARTWORK, heroColour, type Look } from "./look.js";

/**
 * The host side of the "hero-card" extension point. The card's words and
 * pictures come from the installed extension package; this component only
 * draws them, so the extension itself never runs code in the window.
 */
export type HeroCardData = NonNullable<ActiveExtensions["heroCard"]>;

const HERO_COLOURS = [
  ["plain", "look.hero.plain"],
  ["follow", "look.hero.follow"],
  ...ACCENTS,
] as readonly (readonly [id: string, label: MessageKey, colour?: string, ink?: string])[];

/** Leans the card towards the pointer; the figure shifts the other way, which reads as depth. */
function tilt(event: MouseEvent<HTMLDivElement>) {
  const card = event.currentTarget;
  const box = card.getBoundingClientRect();
  const x = (event.clientX - box.left) / box.width - 0.5;
  const y = (event.clientY - box.top) / box.height - 0.5;
  card.style.setProperty("--mx", `${(x + 0.5) * 100}%`);
  card.style.setProperty("--my", `${(y + 0.5) * 100}%`);
  card.style.setProperty("--px", String(x));
  card.style.setProperty("--py", String(y));
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
    card.style.transform = `perspective(1100px) rotateX(${-y * 5}deg) rotateY(${x * 7}deg)`;
  }
}

function settle(event: MouseEvent<HTMLDivElement>) {
  const card = event.currentTarget;
  card.style.transform = "";
  card.style.setProperty("--px", "0");
  card.style.setProperty("--py", "0");
}

/** The pictures on offer: the card's own geometry, the extension's, the person's uploads, then none. */
export function artworksOf(
  card: HeroCardData,
  customArt: readonly CustomArt[],
  locale: string,
): (Artwork & { labelKey?: MessageKey })[] {
  return [
    ...BUILT_IN_ARTWORK.filter((art) => art.id !== "none"),
    ...card.artwork.map((art) => ({ ...art, label: localText(art.label, locale) })),
    ...customArt.map((art) => ({
      id: `custom:${art.id}`,
      label: art.label,
      src: art.src,
      tint: false,
    })),
    ...BUILT_IN_ARTWORK.filter((art) => art.id === "none"),
  ];
}

export function HeroCard({
  card,
  look,
  onLook,
  editing,
  onEditing,
  customArt,
  onImportArt,
  onRemoveArt,
  children,
}: {
  card: HeroCardData;
  look: Look;
  onLook: (change: Partial<Look>) => void;
  editing: boolean;
  onEditing: (editing: boolean) => void;
  customArt: readonly CustomArt[];
  onImportArt: () => void;
  onRemoveArt: (id: string) => void;
  /** The chips and the main action along the bottom of the card. */
  children: ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const artworks = artworksOf(card, customArt, locale);
  // A picture that is no longer on offer falls back to the extension's own choice.
  const art = artworks.some((item) => item.id === look.art) ? look.art : card.defaultArt;
  const figure = artworks.find((item) => item.id === art);
  // Empty title/sub in the look means the card's own words, in the current language.
  const title = look.title || localText(card.title, locale) || t("look.hero.title");
  const sub = look.sub || localText(card.sub, locale) || t("look.hero.sub");

  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the pointer effect is decoration; the card is not a control */}
      <div
        className="hero"
        data-art={art}
        data-extension={card.id}
        data-plain={look.hero === "plain" ? "" : undefined}
        style={{ "--hc": heroColour(look) } as CSSProperties}
        onMouseMove={tilt}
        onMouseLeave={settle}
      >
        <div className="hero-clip">
          <svg
            className="hero-art"
            viewBox="0 0 420 300"
            preserveAspectRatio="xMaxYMax meet"
            fill="none"
            aria-hidden="true"
          >
            <g className="art-geo" stroke="rgba(255,255,255,.5)" strokeWidth="1.2">
              <rect x="160" y="46" width="210" height="210" rx="44" />
              <circle cx="265" cy="151" r="92" />
              <rect x="215" y="101" width="100" height="100" rx="22" fill="rgba(255,255,255,.1)" />
              <circle cx="265" cy="151" r="34" fill="rgba(255,255,255,.22)" stroke="none" />
              <circle cx="357" cy="151" r="5" fill="#fff" stroke="none" />
            </g>
          </svg>
        </div>
        {figure?.src && (
          <div className="hero-figure">
            <img
              key={figure.id}
              className={figure.tint ? "tint" : undefined}
              src={figure.src}
              alt=""
            />
          </div>
        )}
        <button
          type="button"
          className="edit"
          aria-label={t("home.quick.editCard")}
          onClick={() => onEditing(!editing)}
        >
          <Icon name="pen" size={14} />
        </button>
        <h2>{title}</h2>
        <p>{sub}</p>
        {children}
      </div>

      {editing && (
        <div className="hero-editor">
          <div className="field">
            <span className="sub">{t("hero.colour")}</span>
            <Options
              items={HERO_COLOURS.map(
                ([id, key, colour, ink]) => [id, t(key), colour, ink] as const,
              )}
              value={look.hero}
              onPick={(hero) => onLook({ hero })}
            />
          </div>
          <div className="field">
            <span className="sub">{t("hero.art")}</span>
            <div className="row" style={{ flexWrap: "wrap" }}>
              <Options
                items={artworks.map(
                  (item) =>
                    [item.id, item.labelKey !== undefined ? t(item.labelKey) : item.label] as const,
                )}
                value={art}
                onPick={(picked) => onLook({ art: picked })}
              />
              <button type="button" className="opt" onClick={onImportArt}>
                <Icon name="plus" size={12} />
                {t("hero.upload")}
              </button>
              {art.startsWith("custom:") && (
                <button
                  type="button"
                  className="opt"
                  onClick={() => onRemoveArt(art.slice("custom:".length))}
                >
                  <Icon name="x" size={12} />
                  {t("hero.removeArt")}
                </button>
              )}
            </div>
          </div>
          <div className="field">
            <label htmlFor="hero-title">{t("hero.title")}</label>
            <input
              id="hero-title"
              maxLength={24}
              placeholder={title}
              value={look.title}
              onChange={(event) => onLook({ title: event.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="hero-sub">{t("hero.sub")}</label>
            <input
              id="hero-sub"
              maxLength={60}
              placeholder={sub}
              value={look.sub}
              onChange={(event) => onLook({ sub: event.target.value })}
            />
          </div>
          <div className="field">
            <span />
            <div className="row">
              <button type="button" className="btn primary" onClick={() => onEditing(false)}>
                {t("hero.done")}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  onLook({
                    hero: card.defaultColour ?? "plain",
                    art: card.defaultArt,
                    title: "",
                    sub: "",
                  })
                }
              >
                {t("hero.reset")}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
