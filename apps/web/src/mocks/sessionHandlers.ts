import type { Theme } from "@dopusk/contract";
import { createErrorEnvelope, createMeResponse } from "@dopusk/contract/testing";
import { isSupportedLocale, type Locale } from "@dopusk/i18n";
import { HttpResponse, http } from "msw";
import { readDemoPersona, readMockLocale } from "../features/demo/demo";
import { getMockScenario } from "./controller";
import { getMockActiveAdminCount } from "./users";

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

const SIGN_IN_PROVIDERS = {
  "mock-oidc": { name: "Demo", type: "oidc" },
  "mock-github": { name: "GitHub", type: "github" },
} as const;

interface MockSignInMethod {
  id: string;
  providerId: string;
  linkedAt: string;
}

function signInProvider(providerId: string) {
  return Object.entries(SIGN_IN_PROVIDERS).find(([id]) => id === providerId)?.[1];
}

const twoMethods = (): MockSignInMethod[] => [
  { id: "account-1", providerId: "mock-oidc", linkedAt: "2026-11-20T08:00:00.000Z" },
  { id: "account-2", providerId: "mock-github", linkedAt: "2026-11-25T08:00:00.000Z" },
];

let signInMethods: MockSignInMethod[] = [
  { id: "account-1", providerId: "mock-oidc", linkedAt: "2026-11-20T08:00:00.000Z" },
];
const personSignInMethods = new Map<string, MockSignInMethod[]>();

export function resetSignInMethodsMockState(): void {
  signInMethods = [
    { id: "account-1", providerId: "mock-oidc", linkedAt: "2026-11-20T08:00:00.000Z" },
  ];
  personSignInMethods.clear();
}

function signInMethodsResponse(methods: MockSignInMethod[]) {
  return {
    items: methods.map((method) => {
      const provider = signInProvider(method.providerId);
      return {
        id: method.id,
        providerId: method.providerId,
        providerName: provider?.name ?? method.providerId,
        ...(provider ? { type: provider.type } : {}),
        linkedAt: method.linkedAt,
        // The last method stays: without it the person could never sign in again.
        canUnlink: methods.length > 1,
      };
    }),
  };
}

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
  http.get("*/api/auth/providers", () => {
    if (getMockScenario() !== "default") return undefined;
    return HttpResponse.json({
      providers: Object.entries(SIGN_IN_PROVIDERS).map(([id, provider]) => ({
        id,
        name: provider.name,
        type: provider.type,
      })),
    });
  }),

  http.get("*/api/me/sign-in-methods", () => {
    if (getMockScenario() !== "default") return undefined;
    return HttpResponse.json(signInMethodsResponse(signInMethods));
  }),

  http.post("*/api/me/sign-in-methods/:providerId/connect", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const providerId = String(params.providerId);
    if (!signInProvider(providerId)) {
      return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
    }
    if (signInMethods.some((method) => method.providerId === providerId)) {
      return HttpResponse.json(createErrorEnvelope("conflict", {}, "sign_in_method_in_use"), {
        status: 409,
      });
    }
    signInMethods = [
      ...signInMethods,
      {
        id: `account-${signInMethods.length + 1}`,
        providerId,
        linkedAt: "2026-12-01T08:00:00.000Z",
      },
    ];
    // No provider takes part in the demo: the account counts as confirmed at once.
    return HttpResponse.json({ url: "/?panel=sessions&signInMethod=linked" });
  }),

  http.delete("*/api/me/sign-in-methods/:id", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const method = signInMethods.find((item) => item.id === params.id);
    if (!method) return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
    if (signInMethods.length === 1) {
      return HttpResponse.json(createErrorEnvelope("conflict", {}, "last_sign_in_method"), {
        status: 409,
      });
    }
    signInMethods = signInMethods.filter((item) => item.id !== method.id);
    return HttpResponse.json({ id: method.id, unlinked: true });
  }),

  http.get("*/api/people/:id/sign-in-methods", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    if (getMockActor().role !== "admin") {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "admin_required" } }),
        { status: 403 },
      );
    }
    const methods = personSignInMethods.get(String(params.id)) ?? twoMethods();
    return HttpResponse.json(signInMethodsResponse(methods));
  }),

  http.delete("*/api/people/:id/sign-in-methods/:accountId", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    if (getMockActor().role !== "admin") {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "admin_required" } }),
        { status: 403 },
      );
    }
    const personId = String(params.id);
    const methods = personSignInMethods.get(personId) ?? twoMethods();
    const method = methods.find((item) => item.id === params.accountId);
    if (!method) return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
    if (methods.length === 1) {
      return HttpResponse.json(createErrorEnvelope("conflict", {}, "last_sign_in_method"), {
        status: 409,
      });
    }
    personSignInMethods.set(
      personId,
      methods.filter((item) => item.id !== method.id),
    );
    return HttpResponse.json({ id: method.id, unlinked: true });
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
        adminCount: getMockActiveAdminCount(),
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
    const locale: Locale = isSupportedLocale(body.locale)
      ? body.locale
      : (readMockLocale() ?? "en");
    if (body.theme === "light" || body.theme === "dark" || body.theme === "system")
      mockTheme = body.theme;
    setStoredLocale(locale);
    const storedRole = getStoredRole();
    return HttpResponse.json(
      createMeResponse({
        locale,
        theme: mockTheme,
        adminCount: getMockActiveAdminCount(),
        ...(storedRole ? { role: storedRole } : {}),
        ...getPersonaOwns(),
      }),
    );
  }),
];
