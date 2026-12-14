import type { TranslationKey } from "./catalog/en";
import { formatTemplate } from "./translate";
import type { Locale, ReasonGroup, TranslationParams } from "./types";

export type CatalogTier = "core" | "rest";
/** `core` covers the sign-in and home screens; `all` is the whole web catalog. */
export type CatalogScope = "core" | "all";
export type LocaleMessages = Partial<Record<TranslationKey, string>>;
export type ImportTier = (locale: Locale, tier: CatalogTier) => Promise<LocaleMessages>;

const IMPORTERS: Record<Locale, Record<CatalogTier, () => Promise<LocaleMessages>>> = {
  en: {
    core: async () => (await import("./catalog/en.core")).enCore,
    rest: async () => (await import("./catalog/en.rest")).enRest,
  },
  ru: {
    core: async () => (await import("./catalog/ru.core")).ruCore,
    rest: async () => (await import("./catalog/ru.rest")).ruRest,
  },
  zh: {
    core: async () => (await import("./catalog/zh.core")).zhCore,
    rest: async () => (await import("./catalog/zh.rest")).zhRest,
  },
  ja: {
    core: async () => (await import("./catalog/ja.core")).jaCore,
    rest: async () => (await import("./catalog/ja.rest")).jaRest,
  },
};

/** The loaded catalogs. Tests create their own store to control the imports. */
export function createCatalogStore(importTier: ImportTier) {
  const catalogs: Record<Locale, LocaleMessages> = { en: {}, ru: {}, zh: {}, ja: {} };
  const loaded = new Set<`${Locale}.${CatalogTier}`>();
  const pending = new Map<`${Locale}.${CatalogTier}`, Promise<void>>();

  const register = (locale: Locale, tier: CatalogTier, messages: LocaleMessages): void => {
    Object.assign(catalogs[locale], messages);
    loaded.add(`${locale}.${tier}`);
  };

  // A failed import is forgotten, so the next call tries again.
  const loadTier = (locale: Locale, tier: CatalogTier): Promise<void> => {
    const id = `${locale}.${tier}` as const;
    if (loaded.has(id)) return Promise.resolve();
    let request = pending.get(id);
    if (!request) {
      request = importTier(locale, tier)
        .then((messages) => register(locale, tier, messages))
        .finally(() => pending.delete(id));
      pending.set(id, request);
    }
    return request;
  };

  return {
    register,
    isLoaded(locale: Locale, scope: CatalogScope): boolean {
      return loaded.has(`${locale}.core`) && (scope === "core" || loaded.has(`${locale}.rest`));
    },
    async load(locale: Locale, scope: CatalogScope = "core"): Promise<void> {
      const tiers: CatalogTier[] = scope === "core" ? ["core"] : ["core", "rest"];
      await Promise.all(tiers.map((tier) => loadTier(locale, tier)));
    },
    catalog(locale: Locale): LocaleMessages {
      return catalogs[locale];
    },
  };
}

const store = createCatalogStore((locale, tier) => IMPORTERS[locale][tier]());

export const loadLocale = store.load;
export const isLocaleLoaded = store.isLoaded;
/** Puts messages in place without an import, for tests. */
export const registerLocale = store.register;

export function getCatalog(locale: Locale): LocaleMessages {
  return store.catalog(locale);
}

export function translate(locale: Locale, key: TranslationKey, params?: TranslationParams): string {
  const template = store.catalog(locale)[key];
  return template === undefined ? key : formatTemplate(template, params);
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
  return translate(locale, key in store.catalog(locale) ? key : "reason.connector.unknown", params);
}
