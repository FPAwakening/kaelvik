import { describe, expect, it } from "vitest";
import {
  format,
  LOCALES,
  MESSAGES,
  type MessageKey,
  resolveLocale,
  SOURCE_LOCALE,
  translator,
} from "./index.js";

/** The names a message expects to be given. */
function parameters(template: string): string[] {
  return [...template.matchAll(/\{\s*([A-Za-z][A-Za-z0-9]*)\s*[,}]/g)]
    .map((match) => match[1] ?? "")
    .filter((name, index, all) => all.indexOf(name) === index)
    .sort();
}

describe("the languages", () => {
  const keys = Object.keys(MESSAGES[SOURCE_LOCALE]) as MessageKey[];

  it("all say something for every key", () => {
    for (const locale of LOCALES) {
      for (const key of keys) {
        expect(MESSAGES[locale][key], `${locale} ${key}`).not.toBe("");
      }
      expect(Object.keys(MESSAGES[locale]).sort()).toEqual([...keys].sort());
    }
  });

  it("all expect the parameters the source text does", () => {
    for (const locale of LOCALES) {
      for (const key of keys) {
        expect(parameters(MESSAGES[locale][key]), `${locale} ${key}`).toEqual(
          parameters(MESSAGES[SOURCE_LOCALE][key]),
        );
      }
    }
  });
});

describe("resolveLocale", () => {
  it("takes the first of the person's languages there is text for", () => {
    expect(resolveLocale(["fr-FR", "ja-JP", "en-US"])).toBe("ja");
    expect(resolveLocale(["ko"])).toBe("ko");
    expect(resolveLocale(["zh-CN"])).toBe("zh-CN");
  });

  it("matches the language when the region differs", () => {
    expect(resolveLocale(["zh-TW"])).toBe("zh-CN");
    expect(resolveLocale(["en_GB"])).toBe("en");
  });

  it("falls back when none is known", () => {
    expect(resolveLocale(["fr", "de"])).toBe("en");
    expect(resolveLocale([], "zh-CN")).toBe("zh-CN");
  });
});

describe("format", () => {
  it("fills parameters in", () => {
    expect(format("Took {time}", { time: "3s" }, "en")).toBe("Took 3s");
  });

  it("leaves a parameter it was not given as written", () => {
    expect(format("Took {time}", {}, "en")).toBe("Took {time}");
  });

  it("words a count the language's way", () => {
    const steps = "{count, plural, one {# step} other {# steps}}";
    expect(format(steps, { count: 1 }, "en")).toBe("1 step");
    expect(format(steps, { count: 2400 }, "en")).toBe("2,400 steps");
    const of = "{count, plural, =0 {none} other {# of {total}}}";
    expect(format(of, { count: 0, total: 9 }, "en")).toBe("none");
    expect(format(of, { count: 3, total: 9 }, "en")).toBe("3 of 9");
  });

  it("is what a translator does with its language's text", () => {
    expect(translator("en")("run.summary.steps", { count: 1 })).toBe("1 step");
    expect(translator("zh-CN")("run.summary.steps", { count: 3 })).toBe("3 步");
    expect(translator("ja")("nav.settings")).toBe("設定");
  });
});
