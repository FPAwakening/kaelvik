import { type Locale, type Translate, translator } from "@kaelvik/i18n";

/**
 * Errors and notices the package produces, in the language the host sets.
 * The host (desktop main, CLI) pushes its locale here when it starts and
 * whenever it changes; until then the default matches the interface's own.
 * A string that reaches an audit record keeps the language of its moment.
 */
let current: Locale = "zh-CN";

export function setExtensionsLocale(locale: Locale): void {
  current = locale;
}

/** The locale the host pushed, for resolving per-locale package text where the host sorts or lists it. */
export function extensionsLocale(): Locale {
  return current;
}

export const et: Translate = (key, params) => translator(current)(key, params);
