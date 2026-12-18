import { type Locale, type Translate, translator } from "@kaelvik/i18n";

/**
 * Product text the runtime writes where people read it — memory files, the
 * verification card's notes, review markdown — in the language the host sets.
 * The host pushes its locale when it starts and whenever it changes. Text the
 * model reads stays English either way; this module is not for it.
 */
let current: Locale = "zh-CN";

export function setRuntimeLocale(locale: Locale): void {
  current = locale;
}

export const rt: Translate = (key, params) => translator(current)(key, params);
