/**
 * The language the command line talks in: `KAELVIK_LANG` first (tests pin it),
 * then the usual locale variables, then the runtime's resolved locale. Anything
 * unrecognized keeps the console's original language, zh-CN.
 */
import { setRuntimeLocale } from "@kaelvik/agent-runtime";
import { type Locale, resolveLocale, type Translate, translator } from "@kaelvik/i18n";

const env = (name: string) => process.env[name]?.trim();

const wanted = [env("KAELVIK_LANG"), env("LC_ALL"), env("LANGUAGE"), env("LANG")]
  .filter((value): value is string => value !== undefined && value !== "")
  .flatMap((value) => value.split(":"))
  .map((value) => value.split(".")[0]?.replaceAll("_", "-") ?? "")
  .filter((value) => value !== "");

const system = Intl.DateTimeFormat().resolvedOptions().locale;

export const locale: Locale = resolveLocale([...wanted, system], "zh-CN");

setRuntimeLocale(locale);

export const t: Translate = translator(locale);
