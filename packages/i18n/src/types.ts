export const LOCALES = ["en", "ru"] as const;
export type Locale = (typeof LOCALES)[number];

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
