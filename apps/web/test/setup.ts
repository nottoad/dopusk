import { SUPPORTED_LOCALES } from "@dopusk/i18n";
import { loadLocale } from "@dopusk/i18n/client";

// The panel downloads a language before it shows it; tests render and switch without waiting.
await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocale(locale, "all")));
