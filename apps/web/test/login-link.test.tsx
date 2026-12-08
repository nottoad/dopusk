import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { extractLoginLinkToken, LoginView } from "../src/features/shell/LoginView";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { mockServer } from "../src/mocks/server";

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.history.replaceState(null, "", "/login");
});

afterAll(() => {
  mockServer.close();
});

function renderLogin(locale: "en" | "ru" = "en") {
  const qc = createQueryClient({ retry: false });
  const rootRoute = createRootRoute();
  const loginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/login",
    component: () => <LoginView productName="dopusk" />,
  });
  const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div>signed-in-home</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([loginRoute, homeRoute]),
    history: createMemoryHistory({ initialEntries: ["/login"] }),
  });

  render(
    <QueryClientProvider client={qc}>
      <I18nProvider initialLocale={locale}>
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );

  return { router };
}

describe("LoginView one-time admin login link flow", () => {
  it("extracts token from URL fragment and returns null for absent or empty fragments", () => {
    expect(extractLoginLinkToken("#login-link=dpsk_ll_abc123")).toBe("dpsk_ll_abc123");
    expect(extractLoginLinkToken("login-link=dpsk_ll_abc123")).toBe("dpsk_ll_abc123");
    expect(extractLoginLinkToken("#other=1")).toBeNull();
    expect(extractLoginLinkToken("")).toBeNull();
  });

  it("scrubs the fragment on mount, waits for explicit click, posts token, and navigates home", async () => {
    const receivedBodies: unknown[] = [];
    mockServer.use(
      http.get("*/api/auth/providers", () =>
        HttpResponse.json({ providers: [{ id: "keycloak", name: "Keycloak" }] }),
      ),
      http.post("*/api/auth/login-link", async ({ request }) => {
        receivedBodies.push(await request.json());
        return HttpResponse.json({ ok: true });
      }),
    );

    const token = `dpsk_ll_${"A".repeat(43)}`;
    window.history.replaceState(null, "", `/login#login-link=${token}`);

    renderLogin("en");

    await waitFor(() => {
      expect(screen.getByText("One-time admin sign-in")).toBeDefined();
    });
    // Fragment was stripped from the address bar immediately
    expect(window.location.hash).toBe("");
    // Does not auto-redeem on GET/mount (protects against link previews/prefetchers)
    expect(receivedBodies).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => {
      expect(screen.getByText("signed-in-home")).toBeDefined();
    });
    expect(receivedBodies).toEqual([{ token }]);
  });

  it("shows localized error reason when link is invalid/expired and lets user return to regular SSO", async () => {
    mockServer.use(
      http.get("*/api/auth/providers", () =>
        HttpResponse.json({ providers: [{ id: "keycloak", name: "Keycloak" }] }),
      ),
      http.post("*/api/auth/login-link", () =>
        HttpResponse.json(
          {
            code: "unauthenticated",
            message: "Sign-in link is invalid or expired",
            details: { reason: "login_link_invalid" },
          },
          { status: 401 },
        ),
      ),
    );

    window.history.replaceState(null, "", `/login#login-link=dpsk_ll_${"B".repeat(43)}`);
    renderLogin("en");

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Sign in" })).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => {
      expect(
        screen.getByText(
          "This sign-in link expired or was already used. Issue a new link from the server CLI.",
        ),
      ).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Use regular sign-in" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Sign in with SSO (Keycloak)" })).toBeDefined();
    });
  });

  it("captures and scrubs a login-link pasted into an already-open /login tab via hashchange", async () => {
    const receivedBodies: unknown[] = [];
    const badToken = `dpsk_ll_${"C".repeat(43)}`;
    const goodToken = `dpsk_ll_${"D".repeat(43)}`;
    mockServer.use(
      http.get("*/api/auth/providers", () =>
        HttpResponse.json({ providers: [{ id: "keycloak", name: "Keycloak" }] }),
      ),
      http.post("*/api/auth/login-link", async ({ request }) => {
        const body = (await request.json()) as { token?: string };
        receivedBodies.push(body);
        if (body.token === badToken) {
          return HttpResponse.json(
            {
              code: "unauthenticated",
              message: "Sign-in link is invalid or expired",
              details: { reason: "login_link_invalid" },
            },
            { status: 401 },
          );
        }
        return HttpResponse.json({ ok: true });
      }),
    );

    renderLogin("en");

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Sign in with SSO (Keycloak)" })).toBeDefined();
    });

    // Paste an invalid link into the same tab: switches to confirmation card and scrubs hash immediately
    window.location.hash = `#login-link=${badToken}`;
    window.dispatchEvent(new HashChangeEvent("hashchange"));

    await waitFor(() => {
      expect(screen.getByText("One-time admin sign-in")).toBeDefined();
    });
    expect(window.location.hash).toBe("");
    expect(receivedBodies).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(
        screen.getByText(
          "This sign-in link expired or was already used. Issue a new link from the server CLI.",
        ),
      ).toBeDefined();
    });

    // Paste a fresh valid link into the same tab: clears prior error, scrubs hash, and succeeds on click
    window.location.hash = `#login-link=${goodToken}`;
    window.dispatchEvent(new HashChangeEvent("hashchange"));

    await waitFor(() => {
      expect(
        screen.queryByText(
          "This sign-in link expired or was already used. Issue a new link from the server CLI.",
        ),
      ).toBeNull();
    });
    expect(window.location.hash).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(screen.getByText("signed-in-home")).toBeDefined();
    });
    expect(receivedBodies).toEqual([{ token: badToken }, { token: goodToken }]);
  });
});
