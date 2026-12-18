import { setRuntimeLocale } from "@kaelvik/agent-runtime";
import { setExtensionsLocale } from "@kaelvik/extensions";
import { type Locale, type Translate, translator } from "@kaelvik/i18n";

/**
 * Text the main process shows the person (errors, notices, notifications), in the
 * language the renderer reported. The renderer pushes its resolved locale on start
 * and whenever it changes; until then the default matches the renderer's own.
 */
let current: Locale = "zh-CN";

export function setLocale(locale: Locale): void {
  current = locale;
  setExtensionsLocale(locale);
  setRuntimeLocale(locale);
}

/** The language in force, for dates and numbers. */
export function currentLocale(): Locale {
  return current;
}

export const t: Translate = (key, params) => translator(current)(key, params);
