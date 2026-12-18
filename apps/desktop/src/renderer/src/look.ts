import { MESSAGES, type MessageKey } from "@kaelvik/i18n";
import { useEffect, useState } from "react";
import type { ActiveExtensions } from "../../shared.js";

/** [id, label, colour, text colour on top of it] */
export const ACCENTS = [
  ["ink", "look.accent.ink", "#7aa2f7", "#0b0c0f"],
  ["vermilion", "look.accent.vermilion", "#ff3b4e", "#fff"],
  ["violet", "look.accent.violet", "#8b5cf6", "#fff"],
  ["sakura", "look.accent.sakura", "#ff5c93", "#fff"],
  ["jade", "look.accent.jade", "#1fcf8b", "#04130c"],
  ["amber", "look.accent.amber", "#f5a524", "#1a1203"],
] as const;

export const MODES = [
  ["dark", "look.mode.dark"],
  ["light", "look.mode.light"],
  ["system", "look.mode.system"],
] as const;

export interface Artwork {
  id: string;
  label: string;
  src: string | null;
  /** Greyscale artwork is tinted by the card colour; coloured artwork is shown as is. */
  tint: boolean;
}

/** Drawn by the card itself, so they exist whatever pictures the hero card extension brings. */
export const BUILT_IN_ARTWORK: readonly (Artwork & { labelKey: MessageKey })[] = [
  { id: "geo", label: "", labelKey: "look.art.geo", src: null, tint: false },
  { id: "none", label: "", labelKey: "look.art.none", src: null, tint: false },
];

/**
 * Appearance, theme colour, theme style and the hero card are independent
 * settings. The hero card's fields only matter while its extension is installed.
 */
export interface Look {
  mode: string;
  accent: string;
  /** The id of an installed theme extension, or "" for the built-in look. */
  theme: string;
  /** "plain", "follow" or an accent id. */
  hero: string;
  art: string;
  title: string;
  sub: string;
}

export const DEFAULT_LOOK: Look = {
  mode: "dark",
  accent: "ink",
  theme: "",
  hero: "plain",
  art: "sentinel",
  title: "",
  sub: "",
};

const KEY = "kaelvik-look";

/* An empty title/sub follows the card's own words in the current language.
 * Runs before that rule persisted the day's built-in wording as if the person
 * had typed it; any language's stock line is not a personal choice. */
const STOCK_TEXT = {
  title: new Set(Object.values(MESSAGES).map((m) => m["look.hero.title"])),
  sub: new Set(Object.values(MESSAGES).map((m) => m["look.hero.sub"])),
};

function load(): Look {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Look>;
    for (const key of ["title", "sub"] as const) {
      if (stored[key] !== undefined && STOCK_TEXT[key].has(stored[key] as string)) {
        delete stored[key];
      }
    }
    return { ...DEFAULT_LOOK, ...stored };
  } catch {
    return { ...DEFAULT_LOOK };
  }
}

export function accentOf(id: string) {
  return ACCENTS.find(([key]) => key === id) ?? ACCENTS[0];
}

export function heroColour(look: Look): string {
  return look.hero === "plain" || look.hero === "follow"
    ? accentOf(look.accent)[2]
    : accentOf(look.hero)[2];
}

type Theme = ActiveExtensions["themes"][number];

/** The custom properties a theme sets, so they can be taken off again when it changes. */
let applied: string[] = [];

/** Sets the theme's design tokens on the root element; a theme carries values, never code. */
function applyTheme(theme: Theme | undefined, mode: "dark" | "light") {
  const root = document.documentElement;
  for (const name of applied) root.style.removeProperty(name);
  applied = [];
  if (theme === undefined) return;
  for (const [name, value] of Object.entries({ ...theme.tokens, ...theme[mode] })) {
    // The values were checked by the market; only custom properties are ever set.
    if (!name.startsWith("--")) continue;
    root.style.setProperty(name, value);
    applied.push(name);
  }
}

export function useLook(themes: readonly Theme[] = []): [Look, (change: Partial<Look>) => void] {
  const [look, setLook] = useState(load);

  useEffect(() => {
    const system = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const root = document.documentElement;
      const theme = themes.find((item) => item.id === look.theme);
      const [, , colour, ink] = accentOf(look.accent);
      const mode = look.mode === "system" ? (system.matches ? "dark" : "light") : look.mode;
      const resolved = mode === "light" ? "light" : "dark";
      root.dataset.mode = resolved;
      root.dataset.theme = theme?.id ?? "";
      root.dataset.platform = window.kaelvik?.platform ?? "linux";
      root.style.setProperty("--accent", theme?.accent?.colour ?? colour);
      root.style.setProperty("--accent-ink", theme?.accent?.ink ?? ink);
      applyTheme(theme, resolved);
      const computed = getComputedStyle(root);
      const bg =
        computed.getPropertyValue("--bg").trim() || (resolved === "light" ? "#ffffff" : "#17171a");
      const fg =
        computed.getPropertyValue("--text").trim() ||
        (resolved === "light" ? "#161618" : "#f2f2f3");
      void window.kaelvik?.setWindowTheme?.({ bg, fg })?.catch(() => undefined);
    };
    apply();
    localStorage.setItem(KEY, JSON.stringify(look));
    system.addEventListener("change", apply);
    return () => system.removeEventListener("change", apply);
  }, [look, themes]);

  return [look, (change) => setLook((current) => ({ ...current, ...change }))];
}
