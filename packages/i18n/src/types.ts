export const SUPPORTED_LOCALES = ["en", "ru", "zh", "ja"] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];

export type TranslationParams = Record<string, string | number>;

export type ReasonGroup =
  | "cancel"
  | "retire"
  | "revoke"
  | "connector"
  | "drift"
  | "auth"
  | "checkPermission"
  | "checkWarning";
