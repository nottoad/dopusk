import { describe, expect, it } from "bun:test";
import {
  en,
  formatDate,
  formatNumber,
  formatRelativeTime,
  formatTime,
  formatUnitDays,
  getCatalog,
  getReasonText,
  isSupportedLocale,
  type Locale,
  parseLocale,
  resolveLocale,
  SUPPORTED_LOCALES,
  selectPlural,
  type TranslationKey,
  translate,
} from "../src/index";

const SAMPLE = new Date("2026-11-27T12:40:05Z");
const HAN = /\p{Script=Han}/u;
const CYRILLIC = /\p{Script=Cyrillic}/u;
const LATIN = /\p{Script=Latin}/u;

const LANGUAGE_TAGS: Record<Locale, readonly string[]> = {
  en: ["en", "EN", "en-US", "en_GB", " en "],
  ru: ["ru", "RU", "ru-RU", "ru_UA"],
  zh: ["zh", "ZH", "zh-Hans", "zh-Hans-CN", "zh_CN", "zh-TW", "zh-Hant-HK"],
  ja: ["ja", "JA", "ja-JP", "ja_JP"],
};

describe("supported locales", () => {
  it.each(SUPPORTED_LOCALES)("parses every form of the %s language tag", (locale) => {
    for (const tag of LANGUAGE_TAGS[locale]) {
      expect(parseLocale(tag)).toBe(locale);
    }
    expect(isSupportedLocale(locale)).toBe(true);
  });

  it("does not parse unsupported languages, other forms of a supported one, or empty values", () => {
    for (const value of ["de", "de-DE", "english", "zhx", "", "  ", null, undefined]) {
      expect(parseLocale(value)).toBeUndefined();
    }
    for (const value of ["EN", "zh-Hans", "de", "", null, 1]) {
      expect(isSupportedLocale(value)).toBe(false);
    }
  });

  it("resolves the language from the profile, then the browser, then the default", () => {
    expect(resolveLocale({ profileLocale: "ja-JP", browserLocales: ["ru-RU"] })).toBe("ja");
    expect(resolveLocale({ browserLocales: ["zh-CN"] })).toBe("zh");
    expect(resolveLocale({ browserLocales: ["ja"] })).toBe("ja");
    expect(resolveLocale({ browserLocales: ["fr-FR", "ja-JP", "zh-CN"] })).toBe("ja");
    expect(resolveLocale({ browserLocales: "fr-FR,zh-Hans-CN;q=0.8" })).toBe("zh");
    expect(resolveLocale({ browserLocales: ["ko-KR"], defaultLocale: "zh" })).toBe("zh");
    expect(resolveLocale({ browserLocales: ["ko-KR"] })).toBe("en");
  });

  it("gives every supported locale a complete catalog of its own", () => {
    const englishKeys = Object.keys(en).sort();
    const catalogs = SUPPORTED_LOCALES.map((locale) => getCatalog(locale));
    expect(new Set(catalogs).size).toBe(SUPPORTED_LOCALES.length);

    for (const locale of SUPPORTED_LOCALES) {
      const catalog = getCatalog(locale);
      expect(Object.keys(catalog).sort()).toEqual(englishKeys);
      expect(Object.values(catalog).filter((value) => value.trim().length === 0)).toEqual([]);
      const key: TranslationKey = "reason.connector.group_missing";
      expect(translate(locale, key)).toBe(catalog[key]);
      expect(getReasonText(locale, "connector", "group_missing")).toBe(catalog[key]);
      expect(getReasonText(locale, "connector", "not_a_code")).toBe(
        catalog["reason.connector.unknown"],
      );
    }
  });

  it("formats dates, numbers, units, relative time and plurals in every supported locale", () => {
    expect(formatDate(SAMPLE, "en", "long")).toMatch(LATIN);
    expect(formatDate(SAMPLE, "ru", "long")).toMatch(CYRILLIC);
    expect(formatDate(SAMPLE, "zh", "long")).toMatch(HAN);
    expect(formatDate(SAMPLE, "ja", "long")).toMatch(HAN);
    expect(formatRelativeTime(2, "day", "en")).toMatch(LATIN);
    expect(formatRelativeTime(2, "day", "ru")).toMatch(CYRILLIC);
    expect(formatRelativeTime(2, "day", "zh")).toMatch(HAN);
    expect(formatRelativeTime(2, "day", "ja")).toMatch(HAN);
    expect(formatUnitDays(9, "en")).toMatch(LATIN);
    expect(formatUnitDays(9, "zh")).toMatch(HAN);
    expect(formatUnitDays(9, "ja")).toMatch(HAN);

    for (const locale of SUPPORTED_LOCALES) {
      expect(formatDate(SAMPLE, locale, "short")).toMatch(/2026/);
      expect(formatDate(SAMPLE, locale, "short")).toMatch(/27/);
      expect(formatTime(SAMPLE, locale)).toMatch(/^\d{2}:\d{2}$/);
      expect(formatUnitDays(9, locale)).toContain("9");
      expect(formatNumber(1234.5, locale)).toContain("234");
    }
    expect(formatDate(SAMPLE, "zh", "short")).toBe(formatDate(SAMPLE, "ja", "short"));
    expect(formatDate(SAMPLE, "zh", "short")).not.toBe(formatDate(SAMPLE, "en", "short"));
    expect(formatDate(SAMPLE, "zh", "short")).not.toBe(formatDate(SAMPLE, "ru", "short"));

    const forms = { one: "one", few: "few", many: "many", other: "other" };
    for (const count of [0, 1, 2, 5, 21]) {
      expect(selectPlural(count, "zh", forms)).toBe("other");
      expect(selectPlural(count, "ja", forms)).toBe("other");
    }
    expect([1, 2, 5, 21].map((count) => selectPlural(count, "ru", forms))).toEqual([
      "one",
      "few",
      "many",
      "one",
    ]);
    expect([1, 2].map((count) => selectPlural(count, "en", forms))).toEqual(["one", "other"]);
  });
});
