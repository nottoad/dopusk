import {
  createTranslator,
  type Locale,
  parseLocale,
  resolveLocale,
  type TranslationKey,
  type TranslationParams,
} from "@dopusk/i18n";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

const LOCALE_STORAGE_KEY = "dopusk.locale";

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

interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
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
    if (initialLocale) return initialLocale;
    const stored = readStoredLocale();
    if (stored) return stored;
    const browserLocales =
      typeof navigator !== "undefined"
        ? navigator.languages?.length
          ? navigator.languages
          : [navigator.language]
        : [];
    return resolveLocale({ browserLocales, defaultLocale });
  });

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    writeStoredLocale(next);
    setLocaleState(next);
  }, []);

  const toggleLocale = useCallback(() => {
    setLocaleState((prev) => {
      const next = prev === "ru" ? "en" : "ru";
      writeStoredLocale(next);
      return next;
    });
  }, []);

  const translator = useMemo(() => createTranslator(locale), [locale]);

  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams) => translator(key, params),
    [translator],
  );

  const value = useMemo(
    () => ({ locale, setLocale, toggleLocale, t }),
    [locale, setLocale, toggleLocale, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used inside I18nProvider");
  }
  return ctx;
}
