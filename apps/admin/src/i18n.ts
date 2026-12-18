import { isLocale, type Locale, resolveLocale, type Translate, translator } from "@kaelvik/i18n";

const STORAGE_KEY = "kaelvik.admin.locale";

function readInitialLocale(): Locale {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved !== null && isLocale(saved)) return saved;
  } catch {
    // Private browsing or blocked storage falls back to browser languages.
  }
  return resolveLocale(typeof navigator === "undefined" ? ["zh-CN"] : navigator.languages);
}

/** Active locale of the console; live ESM binding updated on switch. */
export let locale: Locale = readInitialLocale();
let activeTranslator: Translate = translator(locale);
const listeners = new Set<(next: Locale) => void>();

export const t: Translate = (key, params) => activeTranslator(key, params);

export function setAdminLocale(next: Locale): void {
  if (next === locale) return;
  locale = next;
  activeTranslator = translator(next);
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Ignore storage quota / sandbox restrictions.
  }
  for (const listener of listeners) listener(next);
}

export function onLocaleChange(listener: (next: Locale) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
