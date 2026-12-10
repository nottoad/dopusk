import { createAdminSystemSummary, createMeResponse } from "@dopusk/contract/testing";
import { type Locale, SUPPORTED_LOCALES, translate } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { systemDocsUrl } from "../../src/lib/docs";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterAll(() => mockServer.close());

const TEST_SYSTEMS = [
  createAdminSystemSummary({ code: "keycloak", name: "Keycloak", type: "keycloak" }),
  createAdminSystemSummary({ code: "gitlab", name: "GitLab", type: "gitlab" }),
  createAdminSystemSummary({ code: "github", name: "GitHub", type: "github" }),
  createAdminSystemSummary({
    code: "workspace",
    name: "Google Workspace",
    type: "google-workspace",
  }),
  createAdminSystemSummary({ code: "pg-dev", name: "PostgreSQL", type: "postgres" }),
  createAdminSystemSummary({ code: "k8s-prod", name: "Kubernetes", type: "kubernetes" }),
  createAdminSystemSummary({ code: "tailscale", name: "Tailscale", type: "tailscale" }),
  createAdminSystemSummary({ code: "headscale", name: "Headscale", type: "headscale" }),
  createAdminSystemSummary({ code: "ssh-prod", name: "SSH CA", type: "ssh-ca" }),
  createAdminSystemSummary({ code: "vpn-eu", name: "VPN EU", type: "vpn" }),
];

function renderSystemsRoute(pathname: string, locale: Locale) {
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin", locale }))),
    http.get("*/api/admin/systems", () => HttpResponse.json({ items: TEST_SYSTEMS })),
    http.get("*/api/admin/panel-systems", () => HttpResponse.json({ items: [] })),
  );

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [pathname] }),
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale={locale}>
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe.each(SUPPORTED_LOCALES)("Systems guide links (%s)", (locale) => {
  it("links the Systems header and every connector row to its matching docs.dopusk.dev guide", async () => {
    renderSystemsRoute("/admin/systems", locale);

    const headerLink = await screen.findByRole("link", {
      name: translate(locale, "systems.docsLink"),
    });
    expect(headerLink.getAttribute("href")).toBe(systemDocsUrl(locale));
    expect(headerLink.getAttribute("target")).toBe("_blank");
    expect(headerLink.getAttribute("rel")).toBe("noopener noreferrer");

    await screen.findByRole("link", { name: "Keycloak" });
    for (const sys of TEST_SYSTEMS) {
      const row = screen.getByRole("row", { name: new RegExp(sys.name) });
      const guideLink = within(row).getByRole("link", {
        name: translate(locale, "systems.guideLinkAria", { system: sys.name }),
      });
      expect(guideLink.getAttribute("href")).toBe(systemDocsUrl(locale, sys.type));
      expect(guideLink.getAttribute("target")).toBe("_blank");
      expect(guideLink.getAttribute("rel")).toBe("noopener noreferrer");
    }
  });

  it("links the SystemDetail header to the matching docs.dopusk.dev guide", async () => {
    renderSystemsRoute("/systems/pg-dev", locale);

    const guideLink = await screen.findByRole("link", {
      name: translate(locale, "systems.guideLinkAria", { system: "PostgreSQL" }),
    });
    expect(guideLink.getAttribute("href")).toBe(systemDocsUrl(locale, "postgres"));
    expect(guideLink.getAttribute("target")).toBe("_blank");
    expect(guideLink.getAttribute("rel")).toBe("noopener noreferrer");
  });
});
