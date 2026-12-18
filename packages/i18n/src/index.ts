import { en } from "./messages/en.js";
import { ja } from "./messages/ja.js";
import { ko } from "./messages/ko.js";
import { zhCN } from "./messages/zh-CN.js";

/** Every language the interface is written in. */
export const LOCALES = ["zh-CN", "en", "ja", "ko"] as const;
export type Locale = (typeof LOCALES)[number];

/** The language the text is written in first; the others are checked against it. */
export const SOURCE_LOCALE: Locale = "zh-CN";

export type MessageKey = keyof typeof zhCN;
/** A language is complete or it does not compile. */
export type Messages = Record<MessageKey, string>;

export const MESSAGES: Record<Locale, Messages> = { "zh-CN": zhCN, en, ja, ko };

/** Each language's name in that language, for the picker. */
export const LOCALE_NAMES: Record<Locale, string> = {
  "zh-CN": "简体中文",
  en: "English",
  ja: "日本語",
  ko: "한국어",
};

export type Params = Record<string, string | number>;
export type Translate = (key: MessageKey, params?: Params) => string;

export function isLocale(value: unknown): value is Locale {
  return (LOCALES as readonly unknown[]).includes(value);
}

/**
 * The first of the person's languages (as a system or browser lists them)
 * that there is text for: an exact tag, else the same language whatever the
 * region. Anything else gets `fallback`.
 */
export function resolveLocale(preferred: readonly string[], fallback: Locale = "en"): Locale {
  for (const tag of preferred) {
    const wanted = tag.toLowerCase();
    const exact = LOCALES.find((locale) => locale.toLowerCase() === wanted);
    if (exact !== undefined) return exact;
    const language = wanted.split(/[-_]/)[0];
    const close = LOCALES.find((locale) => locale.toLowerCase().split("-")[0] === language);
    if (close !== undefined) return close;
  }
  return fallback;
}

/** The function that turns a key into text in one language. */
export function translator(locale: Locale): Translate {
  const messages = MESSAGES[locale];
  return (key, params) => format(messages[key], params ?? {}, locale);
}

/**
 * Fills a message in. `{name}` is replaced by the parameter; a count picks its
 * wording with `{count, plural, one {# file} other {# files}}`, where `#` is
 * the number written the language's way. A parameter that was not given stays
 * as written, so a mistake shows instead of vanishing.
 */
export function format(template: string, params: Params, locale: Locale): string {
  let out = "";
  let at = 0;
  while (at < template.length) {
    const open = template.indexOf("{", at);
    if (open === -1) break;
    const close = closing(template, open);
    if (close === -1) break;
    out += template.slice(at, open);
    out += fill(template.slice(open + 1, close), params, locale) ?? template.slice(open, close + 1);
    at = close + 1;
  }
  return out + template.slice(at);
}

/** Where the brace opened at `open` closes, counting the ones inside it. */
function closing(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === "{") depth++;
    else if (text[index] === "}" && --depth === 0) return index;
  }
  return -1;
}

function fill(body: string, params: Params, locale: Locale): string | undefined {
  const comma = body.indexOf(",");
  const name = (comma === -1 ? body : body.slice(0, comma)).trim();
  const value = params[name];
  if (value === undefined) return undefined;
  if (comma === -1) return String(value);
  const rest = body.slice(comma + 1).trimStart();
  if (!rest.startsWith("plural") || typeof value !== "number") return undefined;
  const cases = pluralCases(rest.slice("plural".length));
  const chosen =
    cases.get(`=${value}`) ??
    cases.get(new Intl.PluralRules(locale).select(value)) ??
    cases.get("other");
  if (chosen === undefined) return undefined;
  const written = new Intl.NumberFormat(locale).format(value);
  return format(chosen, params, locale).replaceAll("#", written);
}

/** `one {…} other {…}` as a map from the case to its wording. */
function pluralCases(text: string): Map<string, string> {
  const cases = new Map<string, string>();
  let at = text.indexOf(",") + 1;
  while (at < text.length) {
    const open = text.indexOf("{", at);
    if (open === -1) break;
    const close = closing(text, open);
    if (close === -1) break;
    cases.set(text.slice(at, open).trim(), text.slice(open + 1, close));
    at = close + 1;
  }
  return cases;
}
