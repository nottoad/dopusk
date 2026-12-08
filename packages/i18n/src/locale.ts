import type { Locale } from "./types";

export function parseLocale(value: string | null | undefined): Locale | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "ru" || normalized.startsWith("ru-") || normalized.startsWith("ru_")) {
    return "ru";
  }
  if (normalized === "en" || normalized.startsWith("en-") || normalized.startsWith("en_")) {
    return "en";
  }
  return undefined;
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
