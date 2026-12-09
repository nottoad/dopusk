import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCatalogAgainstEnglish, checkCatalogs, runI18nCheck } from "../scripts/check";
import {
  en,
  formatDate,
  formatDateTime,
  formatNumber,
  formatRelativeTime,
  formatUnitDays,
  getReasonText,
  ja,
  resolveLocale,
  ru,
  selectPlural,
  translate,
  zh,
} from "../src/index";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dopusk-i18n-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("@dopusk/i18n", () => {
  it("resolves locale from profile, browser, or default", () => {
    expect(
      resolveLocale({ profileLocale: "en", browserLocales: ["ru-RU"], defaultLocale: "ru" }),
    ).toBe("en");
    expect(resolveLocale({ browserLocales: ["fr-FR", "en-US"], defaultLocale: "ru" })).toBe("en");
    expect(resolveLocale({ browserLocales: ["de-DE"], defaultLocale: "ru" })).toBe("ru");

    // Without defaultLocale, unknown or empty browser locales fall back to English; Russian still matches.
    expect(resolveLocale({ browserLocales: ["de-DE"] })).toBe("en");
    expect(resolveLocale({ browserLocales: ["fr-FR"] })).toBe("en");
    expect(resolveLocale({ browserLocales: [] })).toBe("en");
    expect(resolveLocale({ browserLocales: "" })).toBe("en");
    expect(resolveLocale({})).toBe("en");
    expect(resolveLocale({ browserLocales: ["ru-RU"] })).toBe("ru");
    expect(resolveLocale({ browserLocales: ["fr-FR", "ru"] })).toBe("ru");
    expect(resolveLocale({ browserLocales: "fr-FR,ru;q=0.9" })).toBe("ru");
  });

  it("formats dates, numbers, units and plurals per locale using Intl", () => {
    const sample = new Date("2026-11-27T12:40:05Z");
    const ruShort = formatDate(sample, "ru", "short");
    const enShort = formatDate(sample, "en", "short");
    expect(ruShort).toBe("27.11.2026");
    expect(enShort).toBe("27/11/2026");
    expect(ruShort).not.toBe(enShort);

    expect(formatDate(sample, "en", "long")).toContain("2026");
    expect(formatDateTime(sample, "ru", { seconds: true })).toContain("27.11.2026");
    expect(formatNumber(1234, "ru")).not.toBe(formatNumber(1234, "en"));
    expect(formatUnitDays(9, "en")).toContain("9");
    expect(formatRelativeTime(2, "day", "en")).toContain("2");
    expect(selectPlural(1, "ru", { one: "one", few: "few", many: "many", other: "other" })).toBe(
      "one",
    );
    expect(selectPlural(2, "ru", { one: "one", few: "few", many: "many", other: "other" })).toBe(
      "few",
    );
    expect(selectPlural(5, "ru", { one: "one", few: "few", many: "many", other: "other" })).toBe(
      "many",
    );
  });

  it("interpolates templates and looks up reason codes", () => {
    expect(translate("en", "common.dataAsOf", { time: "12:00" })).toBe("Data as of 12:00");
    expect(getReasonText("ru", "cancel", "author_cancelled")).toBe("отменена автором");
    expect(getReasonText("en", "connector", "group_missing")).toBe("group not found in the system");
  });

  it("passes check on the real catalogs", () => {
    expect(checkCatalogs(ru, en)).toEqual([]);
    expect(runI18nCheck({ scanDirs: [] })).toEqual([]);
  });

  it("fails i18n:check when another language misses, empties or breaks a key", () => {
    const withoutKey: Record<string, string> = { ...zh };
    delete withoutKey["common.cancel"];
    const errors = checkCatalogAgainstEnglish(
      "zh",
      { ...withoutKey, "common.save": "", "common.open": "{count}" },
      en,
    );
    expect(errors.some((e) => e.includes('Missing ZH translation for key "common.cancel"'))).toBe(
      true,
    );
    expect(errors.some((e) => e.includes('Empty ZH value for key "common.save"'))).toBe(true);
    expect(errors.some((e) => e.includes('Slot mismatch for key "common.open"'))).toBe(true);
    expect(checkCatalogAgainstEnglish("zh", zh, en)).toEqual([]);
    expect(checkCatalogAgainstEnglish("ja", ja, en)).toEqual([]);
  });

  it("fails i18n:check on missing keys, stop words, missing NBSP and JSX strings", () => {
    const missingErrors = checkCatalogs({ ...ru }, { ...en, "extra.onlyEn": "Extra key" });
    expect(missingErrors.some((e) => e.includes("extra.onlyEn"))).toBe(true);

    const stopWordErrors = checkCatalogs(
      { ...ru, "common.dataAsOf": "данные успешно на {time}" },
      { ...en, "common.dataAsOf": "Please wait, data as of {time}" },
    );
    expect(stopWordErrors.some((e) => e.includes("RU stop word"))).toBe(true);
    expect(stopWordErrors.some((e) => e.includes("EN stop word"))).toBe(true);

    const nbspErrors = checkCatalogs({ ...ru, "common.save": "в заявке" }, en);
    expect(nbspErrors.some((e) => e.includes("missing NBSP"))).toBe(true);

    const dir = makeTempDir();
    const srcDir = join(dir, "apps", "web", "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(srcDir, "Bad.tsx"),
      [
        "export function Bad({ ok }: { ok: boolean }) {",
        "  return (",
        "    <div>",
        '      <button placeholder="Raw text">Click me</button>',
        '      <p>Don\'t hardcode "quotes"</p>',
        '      <span title={ok ? "Open" : "Closed"}>{ok ? "Yes" : "No"}</span>',
        "    </div>",
        "  );",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(srcDir, "Good.tsx"),
      [
        "export function Good({ ok, t }: { ok: boolean; t: (k: string) => string }) {",
        '  return <button title={ok ? t("common.open") : t("common.close")}>{ok ? t("common.save") : t("common.cancel")}</button>;',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const jsxErrors = runI18nCheck({ rootDir: dir, scanDirs: [srcDir] });
    expect(jsxErrors.some((e) => e.includes("Click me"))).toBe(true);
    expect(jsxErrors.some((e) => e.includes("Raw text"))).toBe(true);
    expect(jsxErrors.some((e) => e.includes("Don't hardcode"))).toBe(true);
    expect(jsxErrors.some((e) => e.includes('"Yes"'))).toBe(true);
    expect(jsxErrors.some((e) => e.includes('"No"'))).toBe(true);
    expect(jsxErrors.some((e) => e.includes('title="Open"'))).toBe(true);
    expect(jsxErrors.some((e) => e.includes('title="Closed"'))).toBe(true);
    expect(jsxErrors.some((e) => e.includes("Good.tsx"))).toBe(false);
  });
});
