import { type Locale, resolveLocale, type Translate, translator } from "@kaelvik/i18n";
import { useEffect, useMemo } from "react";
import { currentPrefs, type Prefs, pushLocale, usePrefs } from "./prefs.js";

// The main process answers notices and errors in the same language.
if (typeof window !== "undefined") pushLocale(currentPrefs().language);

/** The language a preference stands for: the one named, or the system's first known one. */
export function localeOf(language: Prefs["language"]): Locale {
  return language === "system" ? resolveLocale(navigator.languages) : language;
}

/** The interface text in the person's language; the component is drawn again when they change it. */
export function useT(): Translate {
  const locale = localeOf(usePrefs().language);
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  return useMemo(() => translator(locale), [locale]);
}

/** The language in force, for writing numbers and dates its way. */
export function useLocale(): Locale {
  return localeOf(usePrefs().language);
}

/** For text made outside a component (a reducer, a handler): the language as it is now. */
export const tNow: Translate = (key, params) =>
  translator(localeOf(currentPrefs().language))(key, params);
