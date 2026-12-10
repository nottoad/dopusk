import { en, type TranslationKey } from "./catalog/en";
import { ja } from "./catalog/ja";
import { ru } from "./catalog/ru";
import { zh } from "./catalog/zh";
import type { Locale, ReasonGroup, TranslationParams } from "./types";

const CATALOGS: Record<Locale, Record<TranslationKey, string>> = {
  en,
  ru,
  zh,
  ja,
};

export function getCatalog(locale: Locale): Record<TranslationKey, string> {
  return CATALOGS[locale];
}

export function formatTemplate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (full, name: string) => {
    const val = params[name];
    return val === undefined ? full : String(val);
  });
}

export function translate(locale: Locale, key: TranslationKey, params?: TranslationParams): string {
  const template = CATALOGS[locale][key];
  return formatTemplate(template, params);
}

export function createTranslator(locale: Locale) {
  return (key: TranslationKey, params?: TranslationParams): string =>
    translate(locale, key, params);
}

export function getReasonText(
  locale: Locale,
  group: ReasonGroup,
  code: string,
  params?: TranslationParams,
): string {
  const key = `reason.${group}.${code}` as TranslationKey;
  const catalog = CATALOGS[locale];
  if (key in catalog) {
    return formatTemplate(catalog[key], params);
  }
  const fallbackKey = "reason.connector.unknown" as TranslationKey;
  return formatTemplate(catalog[fallbackKey], params);
}
