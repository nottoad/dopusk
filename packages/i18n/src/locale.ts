import { type Locale, SUPPORTED_LOCALES } from "./types";

export function isSupportedLocale(value: unknown): value is Locale {
  return typeof value === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

// Each supported language has one catalog, so the language subtag alone picks it: "zh-Hans-CN"
// and "zh_Hant" lead to the same text as "zh".
export function parseLocale(value: string | null | undefined): Locale | undefined {
  if (!value) return undefined;
  const [language] = value.trim().toLowerCase().split(/[-_]/);
  return isSupportedLocale(language) ? language : undefined;
}

export interface ResolveLocaleInput {
  profileLocale?: string | null;
  browserLocales?: readonly string[] | string | null;
  defaultLocale?: Locale;
}

export function resolveLocale(input: ResolveLocaleInput): Locale {
  const fromProfile = parseLocale(input.profileLocale);
  if (fromProfile) return fromProfile;

  const browserList: readonly string[] =
    typeof input.browserLocales === "string"
      ? input.browserLocales.split(",").map((part) => part.split(";")[0] ?? "")
      : (input.browserLocales ?? []);

  for (const candidate of browserList) {
    const parsed = parseLocale(candidate);
    if (parsed) return parsed;
  }

  return input.defaultLocale ?? "en";
}
