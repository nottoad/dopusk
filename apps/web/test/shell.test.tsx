import type { MeResponse } from "@dopusk/contract";
import { createMeResponse } from "@dopusk/contract/testing";
import { type Locale, translate } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildSignInUrl } from "../src/lib/authRedirect";
import { I18nProvider } from "../src/lib/i18n";
import { LANGUAGE_NAME_KEY } from "../src/lib/language";
import { createQueryClient } from "../src/lib/query";
import { resetMockState } from "../src/mocks/controller";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";

// The overlays chunk can be made to fail. Vitest keeps a module once it has loaded, so the test
// that needs the failure is declared before every test that opens an overlay.
const overlaysChunk = vi.hoisted(() => ({ offline: false, attempts: 0 }));
vi.mock("../src/features/shell/AppShellOverlays", async (importOriginal) => {
  overlaysChunk.attempts += 1;
  if (overlaysChunk.offline) throw new TypeError("Failed to fetch dynamically imported module");
  return importOriginal();
});

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

function renderShellApp(initialPath = "/", productName = "dopusk") {
  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const router = createRouter({
    routeTree,
    history,
    context: { productName },
  });

  const queryClient = createQueryClient({
    retry: false,
    onUnauthenticated: (returnTo) => {
      const target =
        returnTo && returnTo !== "/"
          ? returnTo
          : history.location.pathname + history.location.search;
      void router.navigate({
        href: buildSignInUrl(target),
      });
    },
  });

  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );

  return { ...result, router, queryClient, history };
}

function mockMe(me: MeResponse) {
  mockServer.use(http.get("*/api/me", () => HttpResponse.json(me)));
}

async function openMySessions() {
  fireEvent.click(await screen.findByRole("button", { name: "Account menu" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "My sessions" }));
}

describe("shell overlays that fail to load", () => {
  it("keeps the shell, reports a failed open and loads on the next one", async () => {
    mockMe(createMeResponse({ role: "admin" }));
    overlaysChunk.offline = true;
    const { router } = renderShellApp("/");

    // The admin usage notice asks for the chunk by itself: it is skipped without a message.
    await waitFor(() => expect(overlaysChunk.attempts).toBeGreaterThan(0));
    await screen.findByRole("button", { name: "Account menu" });
    expect(screen.queryByText("Couldn’t load data")).toBeNull();

    const attemptsBeforeOpen = overlaysChunk.attempts;
    await openMySessions();
    expect((await screen.findAllByText("Couldn’t load data")).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: "Reload" }).length).toBeGreaterThan(0);
    expect(overlaysChunk.attempts).toBeGreaterThan(attemptsBeforeOpen);
    expect(screen.queryByRole("dialog", { name: "My sessions" })).toBeNull();
    expect(screen.getByRole("navigation", { name: "Primary navigation" })).toBeDefined();
    await waitFor(() => expect(router.state.location.searchStr).not.toContain("panel="));

    overlaysChunk.offline = false;
    await openMySessions();
    expect(await screen.findByRole("dialog", { name: "My sessions" })).toBeDefined();
  });
});

describe("@dopusk/web shell, role navigation, sign-in, and systems", () => {
  it("shows navigation matching role and ownership from GET /api/me (three cases)", async () => {
    // Case 1: Regular user (no Approvals or Administration)
    let approvalsCalled = 0;
    mockMe(createMeResponse({ role: "user", owns: [], adminCount: undefined }));
    mockServer.use(
      http.get("*/api/approvals", () => {
        approvalsCalled += 1;
        return HttpResponse.json({ items: [], nextCursor: null });
      }),
    );

    renderShellApp("/");
    const userNav = await screen.findByRole("navigation", { name: "Primary navigation" });
    const userMyAccess = await within(userNav).findByRole("link", { name: "My access" });
    const userHome = within(userNav).getByRole("link", { name: "Home" });
    expect(userHome.getAttribute("href")).toBe("/");
    expect(userHome.getAttribute("aria-current")).toBe("page");
    expect(userMyAccess.getAttribute("href")).toBe("/access");
    expect(within(userNav).getByText("Catalog")).toBeDefined();
    expect(within(userNav).getByText("Requests")).toBeDefined();
    expect(within(userNav).getByText("People")).toBeDefined();
    expect(within(userNav).queryByText("Approvals")).toBeNull();
    expect(within(userNav).queryByText("For owners")).toBeNull();
    expect(within(userNav).queryByText("Administration")).toBeNull();
    expect(within(userNav).queryByText("Systems")).toBeNull();
    expect(approvalsCalled).toBe(0);

    // Case 2: Resource owner (adds Approvals with counter, no Administration)
    cleanup();
    mockServer.resetHandlers();
    mockMe(createMeResponse({ role: "user", owns: [10], adminCount: undefined }));

    const { router } = renderShellApp("/?tab=history&filter=expiring&q=team");
    const ownerNav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => {
      const approvalsLink = within(ownerNav).getByRole("link", { name: /Approvals/ });
      expect(within(approvalsLink).getByText("1")).toBeDefined();
      expect(within(ownerNav).getByRole("link", { name: /Recertification/ })).toBeDefined();
    });
    const ownerHome = within(ownerNav).getByRole("link", { name: "Home" });
    expect(ownerHome.getAttribute("href")).toBe("/");
    expect(ownerHome.hasAttribute("aria-current")).toBe(false);
    const ownerMyAccess = within(ownerNav).getByRole("link", { name: "My access" });
    expect(ownerMyAccess.getAttribute("href")).toBe("/access");
    expect(ownerMyAccess.getAttribute("aria-current")).toBe("page");
    expect(router.state.location.pathname).toBe("/access");
    expect(router.state.location.search).toMatchObject({
      tab: "history",
      filter: "expiring",
      q: "team",
    });
    expect(within(ownerNav).getByText("For owners")).toBeDefined();
    expect(within(ownerNav).queryByText("My resources")).toBeNull();
    expect(within(ownerNav).queryByText("Administration")).toBeNull();
    expect(within(ownerNav).queryByText("Catalog management")).toBeNull();
    expect(within(ownerNav).queryByText("Systems")).toBeNull();

    // Case 3: Admin (full set, including Administration)
    cleanup();
    mockServer.resetHandlers();
    mockMe(createMeResponse({ role: "admin", owns: [10, 11], adminCount: 1 }));

    renderShellApp("/");
    const adminNav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => {
      expect(within(adminNav).getByText("Administration")).toBeDefined();
    });
    expect(within(adminNav).getByRole("link", { name: "Home" }).getAttribute("href")).toBe("/");
    expect(within(adminNav).getByRole("link", { name: "My access" }).getAttribute("href")).toBe(
      "/access",
    );
    for (const label of [
      "Catalog",
      "Requests",
      "People",
      "Approvals",
      "Onboarding",
      "Reconciliation",
      "Audit log",
      "Users and roles",
      "Systems",
      "Settings",
    ]) {
      expect(within(adminNav).getByText(label)).toBeDefined();
    }
    expect(within(adminNav).queryByText("Catalog management")).toBeNull();
    expect(
      screen.getByText(
        "There is only one admin. Add a second one so that someone can approve your requests.",
      ),
    ).toBeDefined();
  });

  it("updates navigation and shows No access when admin role is removed during a session", async () => {
    let currentMe = createMeResponse({ role: "admin", owns: [], adminCount: 2 });
    let systemsForbidden = false;

    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(currentMe)),
      http.get("*/api/admin/systems", () => {
        if (systemsForbidden) {
          return HttpResponse.json(
            {
              code: "forbidden",
              message: "Forbidden",
              details: { reason: "visibility" },
            },
            { status: 403 },
          );
        }
        return HttpResponse.json({ items: [] });
      }),
    );

    renderShellApp("/");
    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => {
      expect(within(nav).getByText("Systems")).toBeDefined();
    });

    // Server removes admin role mid-session
    currentMe = createMeResponse({ role: "user", owns: [], adminCount: undefined });
    systemsForbidden = true;

    fireEvent.click(within(nav).getByText("Systems"));

    await waitFor(() => {
      expect(screen.getByText("No access")).toBeDefined();
    });
    await waitFor(() => {
      expect(within(nav).queryByText("Systems")).toBeNull();
      expect(within(nav).queryByText("Administration")).toBeNull();
    });
  });

  it("shows No access on direct admin URL navigation by regular user without fetching section data", async () => {
    let adminSystemsRequests = 0;
    mockMe(createMeResponse({ role: "user", owns: [], adminCount: undefined }));
    mockServer.use(
      http.get("*/api/admin/systems", () => {
        adminSystemsRequests += 1;
        return HttpResponse.json({ items: [] });
      }),
    );

    renderShellApp("/admin/systems");

    await waitFor(() => {
      expect(screen.getByText("No access")).toBeDefined();
      expect(screen.getByText("This section is open to admins only.")).toBeDefined();
    });
    expect(adminSystemsRequests).toBe(0);
  });

  it("links to My access from forbidden and unknown pages", async () => {
    mockMe(createMeResponse({ role: "user", owns: [], adminCount: undefined }));
    const destinations = [];

    for (const path of ["/admin/systems", "/missing-section"]) {
      renderShellApp(path);
      const action = await screen.findByRole("link", { name: "Go to My access" });
      destinations.push(action.getAttribute("href"));
      cleanup();
    }

    expect(destinations).toEqual(["/access", "/access"]);
  });

  it("displays distinct messages for each sign-in denied reason without navigation", async () => {
    const cases: Array<[string, string]> = [
      ["person_disabled", "Account is disabled. Contact an admin."],
      ["sign_in_blocked", "Sign-in is blocked. Contact an admin."],
      ["registration_closed", "Sign-in is open only to registered employees. Contact an admin."],
      ["domain_not_allowed", "Email is not from an allowed domain or is not verified."],
      [
        "account_not_linked",
        "Your sign-in account is not linked to your profile. Contact an admin.",
      ],
    ];

    for (const [reason, expectedText] of cases) {
      renderShellApp(`/login?reason=${reason}`);
      await waitFor(() => {
        expect(screen.getByText(expectedText)).toBeDefined();
      });
      expect(screen.queryByRole("navigation", { name: "Primary navigation" })).toBeNull();
      expect(await screen.findByRole("button", { name: "Sign in with SSO (Demo)" })).toBeDefined();
      cleanup();

      renderShellApp(`/login?error=${reason}`);
      await waitFor(() => {
        expect(screen.getByText(expectedText)).toBeDefined();
      });
      cleanup();
    }
  });

  it("redirects to sign-in on expired session and returns to the original page after sign-in", async () => {
    let sessionValid = true;
    let socialSignInCalls = 0;
    mockServer.use(
      http.get("*/api/me", () => {
        if (!sessionValid) {
          return HttpResponse.json(
            { code: "unauthenticated", message: "Session expired" },
            { status: 401 },
          );
        }
        return HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 }));
      }),
      http.get("*/api/admin/systems", () => {
        if (!sessionValid) {
          return HttpResponse.json(
            { code: "unauthenticated", message: "Session expired" },
            { status: 401 },
          );
        }
        return HttpResponse.json({ items: [] });
      }),
      http.get("*/api/admin/panel-systems", () => {
        if (!sessionValid) {
          return HttpResponse.json(
            { code: "unauthenticated", message: "Session expired" },
            { status: 401 },
          );
        }
        return HttpResponse.json({ items: [] });
      }),
      http.get("*/api/auth/providers", () =>
        HttpResponse.json({ providers: [{ id: "google", name: "Google" }] }),
      ),
      http.post("*/api/auth/sign-in/social", async ({ request }) => {
        const body = (await request.json()) as {
          provider?: string;
          callbackURL?: string;
          errorCallbackURL?: string;
        };
        expect(body.provider).toBe("google");
        expect(body.callbackURL).toBe("/admin/systems?q=key");
        expect(body.errorCallbackURL).toBe("/login");
        socialSignInCalls += 1;
        sessionValid = true;
        return HttpResponse.json({ ok: true });
      }),
    );

    const onUnauth = vi.fn();
    const history = createMemoryHistory({ initialEntries: ["/admin/systems?q=key"] });
    const router = createRouter({
      routeTree,
      history,
      context: { productName: "dopusk" },
    });
    const qc = createQueryClient({
      retry: false,
      onUnauthenticated: () => {
        onUnauth();
        void router.navigate({ href: buildSignInUrl("/admin/systems?q=key") });
      },
    });
    render(
      <QueryClientProvider client={qc}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("No systems configured")).toBeDefined();
    });

    sessionValid = false;
    void qc.invalidateQueries();

    await waitFor(() => {
      expect(onUnauth).toHaveBeenCalled();
      expect(screen.getByText("Session expired")).toBeDefined();
      expect(screen.getByRole("button", { name: "Sign in with SSO (Google)" })).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Sign in with SSO (Google)" }));

    await waitFor(() => {
      expect(socialSignInCalls).toBe(1);
      expect(router.state.location.pathname).toBe("/admin/systems");
      expect(router.state.location.searchStr).toBe("?q=key");
    });
  });

  it.each(["ru", "zh", "ja"] as const)(
    "saves the %s language choice via PATCH /api/me and updates navigation labels",
    async (locale) => {
      let savedLocale: Locale = "en";
      mockServer.use(
        http.get("*/api/me", () => HttpResponse.json(createMeResponse({ locale: savedLocale }))),
        http.patch("*/api/me", async ({ request }) => {
          const body = (await request.json()) as { locale: Locale };
          savedLocale = body.locale;
          return HttpResponse.json(createMeResponse({ locale: savedLocale }));
        }),
      );

      renderShellApp("/");
      const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
      await waitFor(() => {
        expect(within(nav).getByText("My access")).toBeDefined();
      });

      fireEvent.click(screen.getByRole("button", { name: "Language: English" }));
      fireEvent.click(
        await screen.findByRole("menuitem", { name: translate(locale, LANGUAGE_NAME_KEY[locale]) }),
      );

      await waitFor(() => {
        expect(savedLocale).toBe(locale);
        for (const key of ["nav.myAccess", "nav.systems"] as const) {
          expect(within(nav).getByRole("link", { name: translate(locale, key) })).toBeDefined();
        }
      });
    },
  );

  it("runs Test connection and Refresh snapshot on Systems page via task + poll without reload", async () => {
    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));

    renderShellApp("/admin/systems");

    await waitFor(() => {
      expect(screen.getByText("Keycloak")).toBeDefined();
      expect(screen.getByText("Enforce")).toBeDefined();
      expect(screen.getByText("Effective: Observe")).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));

    await waitFor(() => {
      expect(screen.getAllByText("Checking…").length).toBeGreaterThanOrEqual(1);
    });

    await waitFor(
      () => {
        expect(screen.getByText("Keycloak: connected")).toBeDefined();
      },
      { timeout: 5000 },
    );

    fireEvent.click(screen.getByRole("button", { name: "Refresh snapshot: Keycloak" }));

    await waitFor(
      () => {
        expect(screen.getByText("Keycloak: snapshot updated")).toBeDefined();
      },
      { timeout: 5000 },
    );
  });

  it("allows resource owners read-only access to /admin/catalog, shows regular users the catalog and blocks /admin/catalog/new", async () => {
    let adminCatalogRequests = 0;
    mockMe(createMeResponse({ role: "user", owns: [], adminCount: undefined }));
    mockServer.use(
      http.get("*/api/admin/catalog", () => {
        adminCatalogRequests += 1;
        return HttpResponse.json({ items: [], nextCursor: null });
      }),
    );

    const employee = renderShellApp("/admin/catalog");
    await waitFor(() => {
      expect(employee.router.state.location.pathname).toBe("/catalog");
    });
    expect(await screen.findByRole("heading", { name: "Access catalog" })).toBeDefined();
    expect(screen.queryByText("No access")).toBeNull();
    expect(adminCatalogRequests).toBe(0);

    cleanup();
    mockServer.resetHandlers();
    mockMe(createMeResponse({ role: "user", owns: [10], adminCount: undefined }));

    renderShellApp("/admin/catalog");
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My resources" })).toBeDefined();
      expect(screen.getByText("Grafana Editor")).toBeDefined();
    });
    expect(screen.getByText("Read-only: admins manage the catalog.")).toBeDefined();
    expect(screen.queryByText("New resource")).toBeNull();
    expect(screen.queryByText("Edit")).toBeNull();

    cleanup();
    mockServer.resetHandlers();
    mockMe(createMeResponse({ role: "user", owns: [10], adminCount: undefined }));

    renderShellApp("/admin/catalog/new");
    await waitFor(() => {
      expect(screen.getByText("No access")).toBeDefined();
      expect(screen.getByText("This section is open to admins only.")).toBeDefined();
    });
  });
});
