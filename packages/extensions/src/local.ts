/** Entry text: one string, or a map of it per locale ("en", "zh-CN", …). */
export type LocalText = string | Record<string, string>;

/** The field's wording in `locale` when the package offers it, else its own string. */
export function localText(value: LocalText, locale: string): string {
  if (typeof value === "string") return value;
  return (
    value[locale] ?? value[locale.split("-")[0] ?? ""] ?? value.en ?? Object.values(value)[0] ?? ""
  );
}
