import type { Locale } from "./types";

const INTL_LOCALE: Record<Locale, string> = {
  ru: "ru-RU",
  en: "en-GB",
  zh: "zh-Hans",
  ja: "ja-JP",
};

function toDate(value: Date | string | number): Date {
  return value instanceof Date ? value : new Date(value);
}

export type DateFormatStyle = "short" | "long" | "shortMonth";

export function formatDate(
  value: Date | string | number,
  locale: Locale,
  style: DateFormatStyle = "short",
): string {
  return formatDateInZone(value, locale, style);
}

export function formatUtcDate(
  value: Date | string | number,
  locale: Locale,
  style: DateFormatStyle = "short",
): string {
  return formatDateInZone(value, locale, style, "UTC");
}

function formatDateInZone(
  value: Date | string | number,
  locale: Locale,
  style: DateFormatStyle,
  timeZone?: string,
): string {
  const date = toDate(value);
  const tag = INTL_LOCALE[locale];
  if (style === "long") {
    return new Intl.DateTimeFormat(tag, {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone,
    }).format(date);
  }
  if (style === "shortMonth") {
    return new Intl.DateTimeFormat(tag, {
      day: "numeric",
      month: "short",
      timeZone,
    }).format(date);
  }
  return new Intl.DateTimeFormat(tag, {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone,
  }).format(date);
}

export function formatTime(value: Date | string | number, locale: Locale, seconds = false): string {
  const date = toDate(value);
  return new Intl.DateTimeFormat(INTL_LOCALE[locale], {
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
    hour12: false,
  }).format(date);
}

export function formatDateTime(
  value: Date | string | number,
  locale: Locale,
  options: { seconds?: boolean; style?: "numeric" | "shortMonth" } = {},
): string {
  const date = toDate(value);
  const tag = INTL_LOCALE[locale];
  if (options.style === "shortMonth") {
    return new Intl.DateTimeFormat(tag, {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      ...(options.seconds ? { second: "2-digit" } : {}),
      hour12: false,
    }).format(date);
  }
  return new Intl.DateTimeFormat(tag, {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    ...(options.seconds ? { second: "2-digit" } : {}),
    hour12: false,
  }).format(date);
}

export function formatNumber(
  value: number,
  locale: Locale,
  options?: Intl.NumberFormatOptions,
): string {
  return new Intl.NumberFormat(INTL_LOCALE[locale], options).format(value);
}

export function formatUnitDays(days: number, locale: Locale): string {
  return new Intl.NumberFormat(INTL_LOCALE[locale], {
    style: "unit",
    unit: "day",
    unitDisplay: "long",
  }).format(days);
}

export function formatRelativeTime(
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  locale: Locale,
): string {
  return new Intl.RelativeTimeFormat(INTL_LOCALE[locale], {
    numeric: "auto",
  }).format(value, unit);
}

export type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>> & {
  other: string;
};

export function selectPlural(count: number, locale: Locale, forms: PluralForms): string {
  const rule = new Intl.PluralRules(INTL_LOCALE[locale]).select(count);
  return forms[rule] ?? forms.other;
}
