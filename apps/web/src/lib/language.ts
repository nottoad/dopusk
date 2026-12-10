import type { Locale, TranslationKey } from "@dopusk/i18n";

// The selector names each language in its own words, so it can be found from any interface language.
export const LANGUAGE_NAME_KEY: Record<Locale, TranslationKey> = {
  en: "shell.language.en",
  ru: "shell.language.ru",
  zh: "shell.language.zh",
  ja: "shell.language.ja",
};

// Settings and the audit log name the language in the language of the interface.
export const LANGUAGE_LABEL_KEY: Record<Locale, TranslationKey> = {
  en: "settings.language.en",
  ru: "settings.language.ru",
  zh: "settings.language.zh",
  ja: "settings.language.ja",
};
