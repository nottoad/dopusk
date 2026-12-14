import {
  type Locale,
  parseLocale,
  resolveLocale,
  type TranslationKey,
  type TranslationParams,
} from "@dopusk/i18n";
import {
  type CatalogScope,
  createTranslator,
  isLocaleLoaded,
  loadLocale,
} from "@dopusk/i18n/client";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

const LOCALE_STORAGE_KEY = "dopusk.locale";

// The page language selects the CJK glyphs and the line breaking, so Chinese names its script (docs/UI.md).
const DOCUMENT_LANGUAGE: Record<Locale, string> = {
  en: "en",
  ru: "ru",
  zh: "zh-Hans",
  ja: "ja",
};

// The language on screen, for the router, which fetches its catalog outside React.
let shownLocale: Locale | undefined;

function readStoredLocale(): Locale | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }
  try {
    return parseLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return undefined;
  }
}

function writeStoredLocale(locale: Locale): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

export function resolveInitialLocale(defaultLocale: Locale = "en"): Locale {
  const stored = readStoredLocale();
  if (stored) return stored;
  const browserLocales =
    typeof navigator !== "undefined"
      ? navigator.languages?.length
        ? navigator.languages
        : [navigator.language]
      : [];
  return resolveLocale({ browserLocales, defaultLocale });
}

/** The core catalog covers only the sign-in and home screens. */
export function needsFullCatalog(pathname: string): boolean {
  return pathname !== "/" && pathname !== "/login";
}

/** Starts the download next to the page chunk; `useFullCatalog` reports a failure. */
export function prefetchFullCatalog(): void {
  void loadLocale(shownLocale ?? resolveInitialLocale(), "all").catch(() => undefined);
}

export type LocaleChange = "applied" | "superseded" | "failed";

interface I18nContextValue {
  locale: Locale;
  /** Shows `locale` once its catalog is here. The last call wins; a failed one changes nothing. */
  setLocale: (locale: Locale) => Promise<LocaleChange>;
  t: (key: TranslationKey, params?: TranslationParams) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export interface I18nProviderProps {
  defaultLocale?: Locale;
  initialLocale?: Locale;
  children: ReactNode;
}

export function I18nProvider({ defaultLocale = "en", initialLocale, children }: I18nProviderProps) {
  const [locale, setLocaleState] = useState<Locale>(() => {
    shownLocale = initialLocale ?? resolveInitialLocale(defaultLocale);
    return shownLocale;
  });
  const latestRequest = useRef(0);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = DOCUMENT_LANGUAGE[locale];
    }
  }, [locale]);

  const setLocale = useCallback((next: Locale): Promise<LocaleChange> => {
    latestRequest.current += 1;
    const request = latestRequest.current;
    const show = (): LocaleChange => {
      shownLocale = next;
      writeStoredLocale(next);
      setLocaleState(next);
      return "applied";
    };
    // A page that already has the full catalog must not fall back to keys in the new language.
    const scope: CatalogScope = shownLocale && isLocaleLoaded(shownLocale, "all") ? "all" : "core";
    if (isLocaleLoaded(next, scope)) return Promise.resolve(show());
    return loadLocale(next, scope).then(
      () => (request === latestRequest.current ? show() : "superseded"),
      () => (request === latestRequest.current ? "failed" : "superseded"),
    );
  }, []);

  const translator = useMemo(() => createTranslator(locale), [locale]);

  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams) => translator(key, params),
    [translator],
  );

  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used inside I18nProvider");
  }
  return ctx;
}

/** Loads the full catalog of the shown language while it is `needed`; another `page` tries again. */
export function useFullCatalog(needed: boolean, page: string): { ready: boolean; failed: boolean } {
  const { locale } = useI18n();
  const attempt = `${locale} ${page}`;
  const [settled, setSettled] = useState<{ attempt: string; failed: boolean }>();
  const ready = !needed || isLocaleLoaded(locale, "all");

  useEffect(() => {
    if (ready) return;
    let superseded = false;
    const settle = (failed: boolean) => {
      if (!superseded) setSettled({ attempt, failed });
    };
    loadLocale(locale, "all").then(
      () => settle(false),
      () => settle(true),
    );
    return () => {
      superseded = true;
    };
  }, [ready, locale, attempt]);

  return { ready, failed: !ready && settled?.attempt === attempt && settled.failed };
}
