import { type Locale, parseLocale } from "@dopusk/i18n";

// Demo code is guarded by `import.meta.env.MODE === "demo"` at each use site: Vite replaces the mode
// per module, so regular builds drop the branch and everything it imports.

export const DEMO_PERSONAS = ["employee", "owner", "admin"] as const;
export type DemoPersona = (typeof DEMO_PERSONAS)[number];

const PERSONA_KEY = "dopusk.demoPersona";
const MOCK_ROLE_KEY = "dopusk.mockRole";
const MOCK_LOCALE_KEY = "dopusk.mockLocale";

function isDemoPersona(value: unknown): value is DemoPersona {
  return typeof value === "string" && (DEMO_PERSONAS as readonly string[]).includes(value);
}

/** The mocked profile takes the role and the language of the sign-in screen from these keys. */
export function chooseDemoPersona(persona: DemoPersona, locale: Locale): void {
  try {
    window.sessionStorage.setItem(PERSONA_KEY, persona);
    window.sessionStorage.setItem(MOCK_ROLE_KEY, persona === "admin" ? "admin" : "user");
    window.sessionStorage.setItem(MOCK_LOCALE_KEY, locale);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

export function readDemoPersona(): DemoPersona | undefined {
  try {
    const value = window.sessionStorage.getItem(PERSONA_KEY);
    return isDemoPersona(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function readMockLocale(): Locale | undefined {
  try {
    return parseLocale(window.sessionStorage.getItem(MOCK_LOCALE_KEY));
  } catch {
    return undefined;
  }
}

/** The install section of the landing page the demo is published under. */
export function demoInstallUrl(locale: Locale): string {
  return locale === "en" ? "/#install" : `/${locale}/#install`;
}
