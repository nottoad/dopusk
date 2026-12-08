import type { Locale, Theme } from "@dopusk/contract";
import { createMeResponse } from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { readDemoPersona, readMockLocale } from "../features/demo/demo";
import { getMockScenario } from "./controller";
import { getMockAdminCount } from "./users";

const SIGNED_IN_KEY = "dopusk.mockSignedIn";
const LOCALE_KEY = "dopusk.mockLocale";
const ROLE_KEY = "dopusk.mockRole";
let mockTheme: Theme = "light";
let sessions = [
  {
    id: "current",
    createdAt: "2026-01-01T10:00:00.000Z",
    expiresAt: "2026-01-01T22:00:00.000Z",
    current: true,
    ipAddress: "192.0.2.1",
    userAgent: "Mozilla/5.0 Chrome/120.0 Windows",
  },
  {
    id: "other",
    createdAt: "2026-01-01T08:00:00.000Z",
    expiresAt: "2026-01-01T20:00:00.000Z",
    current: false,
    ipAddress: "192.0.2.2",
    userAgent: "Mozilla/5.0 Firefox/120.0 Linux",
  },
];

function isSignedIn(): boolean {
  try {
    const stored = window.sessionStorage.getItem(SIGNED_IN_KEY);
    // The demo opens on the persona choice.
    return stored === null ? import.meta.env.MODE !== "demo" : stored !== "false";
  } catch {
    return import.meta.env.MODE !== "demo";
  }
}

function getPersonaOwns(): { owns: number[] } | undefined {
  return readDemoPersona() === "employee" ? { owns: [] } : undefined;
}

function setSignedIn(next: boolean): void {
  try {
    window.sessionStorage.setItem(SIGNED_IN_KEY, next ? "true" : "false");
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

function getStoredRole(): "admin" | "user" | undefined {
  try {
    const val = window.sessionStorage.getItem(ROLE_KEY);
    return val === "admin" || val === "user" ? val : undefined;
  } catch {
    return undefined;
  }
}

export function getMockActor() {
  const { person, role, owns } = createMeResponse({
    role: getStoredRole() ?? "admin",
    ...getPersonaOwns(),
  });
  return { person, role, owns };
}

function setStoredLocale(locale: Locale): void {
  try {
    window.sessionStorage.setItem(LOCALE_KEY, locale);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

export const sessionDevHandlers = [
  http.get("*/api/me/sessions", () => {
    if (getMockScenario() !== "default") return undefined;
    return HttpResponse.json({ items: sessions });
  }),
  http.post("*/api/me/sessions/revoke-others", () => {
    if (getMockScenario() !== "default") return undefined;
    const revoked = sessions.filter((item) => !item.current).length;
    sessions = sessions.filter((item) => item.current);
    return HttpResponse.json({ revoked });
  }),
  http.post("*/api/me/sessions/:id/revoke", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const item = sessions.find((session) => session.id === params.id);
    if (!item)
      return HttpResponse.json(
        { code: "not_found", message: "Session not found" },
        { status: 404 },
      );
    if (item.current)
      return HttpResponse.json(
        { code: "conflict", message: "Current session", details: { reason: "current_session" } },
        { status: 409 },
      );
    sessions = sessions.filter((session) => session.id !== params.id);
    return HttpResponse.json({ revoked: 1 });
  }),
  http.post("*/api/auth/sign-in/social", () => {
    if (getMockScenario() !== "default") return undefined;
    setSignedIn(true);
    return HttpResponse.json({ ok: true });
  }),

  http.post("*/api/auth/login-link", () => {
    if (getMockScenario() !== "default") return undefined;
    setSignedIn(true);
    return HttpResponse.json({ ok: true });
  }),

  http.post("*/api/auth/sign-out", () => {
    if (getMockScenario() !== "default") return undefined;
    setSignedIn(false);
    return HttpResponse.json({ ok: true });
  }),

  http.get("*/api/me", () => {
    if (getMockScenario() !== "default") return undefined;
    if (!isSignedIn()) {
      return HttpResponse.json(
        { code: "unauthenticated", message: "Not signed in" },
        { status: 401 },
      );
    }
    const storedLocale = readMockLocale();
    const storedRole = getStoredRole();
    return HttpResponse.json(
      createMeResponse({
        theme: mockTheme,
        adminCount: getMockAdminCount(),
        ...(storedLocale ? { locale: storedLocale } : {}),
        ...(storedRole ? { role: storedRole } : {}),
        ...getPersonaOwns(),
      }),
    );
  }),

  http.patch("*/api/me", async ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    if (!isSignedIn()) {
      return HttpResponse.json(
        { code: "unauthenticated", message: "Not signed in" },
        { status: 401 },
      );
    }
    const body = (await request.json().catch(() => ({}))) as { locale?: unknown; theme?: unknown };
    const locale: Locale =
      body.locale === "ru" || body.locale === "en" ? body.locale : (readMockLocale() ?? "en");
    if (body.theme === "light" || body.theme === "dark" || body.theme === "system")
      mockTheme = body.theme;
    setStoredLocale(locale);
    const storedRole = getStoredRole();
    return HttpResponse.json(
      createMeResponse({
        locale,
        theme: mockTheme,
        adminCount: getMockAdminCount(),
        ...(storedRole ? { role: storedRole } : {}),
        ...getPersonaOwns(),
      }),
    );
  }),
];
