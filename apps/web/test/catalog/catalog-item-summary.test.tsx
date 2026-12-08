import { createCatalogItem, createGitLabSystemRef } from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  CatalogItemSummary,
  type CatalogRowHeader,
} from "../../src/features/catalog/CatalogItemSummary";
import { CatalogView } from "../../src/features/catalog/CatalogView";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";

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

function renderWithRouter(ui: () => React.ReactNode, locale: "en" | "ru" = "en") {
  const rootRoute = createRootRoute({ component: ui });
  const detailRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/catalog/$id",
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([detailRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  return render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale={locale}>
        <ThemeProvider>
          <ToastProvider closeLabel="Close">
            <RouterProvider router={router} />
          </ToastProvider>
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe("CatalogItemSummary location display", () => {
  it("shows localized location without repeating system name under a system header and keeps code in title", async () => {
    const item = createCatalogItem({
      id: 42,
      system: createGitLabSystemRef(),
      code: "project-devops-images-keycloak",
      name: "keycloak",
      location: { kind: "project", path: "devops / images / keycloak" },
    });

    renderWithRouter(
      () => (
        <CatalogItemSummary item={item} header="system" selectedTags={[]} onToggleTag={() => {}} />
      ),
      "ru",
    );

    const subtitle = await screen.findByText("Проект · devops / images / keycloak");
    expect(subtitle.getAttribute("title")).toBe(
      "Проект · devops / images / keycloak · project-devops-images-keycloak",
    );
    expect(screen.queryByText("GitLab", { exact: false })).toBeNull();
  });

  it.each<[CatalogRowHeader, string]>([
    ["none", "GitLab · Group · data / backend"],
    ["app", "GitLab · Group · data / backend"],
  ])("prefixes system name under %s header", async (header, expected) => {
    const item = createCatalogItem({
      id: 43,
      system: createGitLabSystemRef(),
      code: "group-data-backend",
      name: "backend",
      location: { kind: "group", path: "data / backend" },
    });

    renderWithRouter(
      () => (
        <CatalogItemSummary item={item} header={header} selectedTags={[]} onToggleTag={() => {}} />
      ),
      "en",
    );

    const subtitle = await screen.findByText(expected);
    expect(subtitle.getAttribute("title")).toBe(`${expected} · group-data-backend`);
  });

  it("omits kind label for other or undefined location kind and falls back to code when location is absent", async () => {
    const withPathOnly = createCatalogItem({
      id: 44,
      code: "sandbox-team-a",
      name: "Team A",
      location: { path: "team-a" },
    });
    const withoutLocation = createCatalogItem({
      id: 45,
      code: "corp-vpn-full",
      name: "Corporate VPN",
      location: undefined,
    });

    renderWithRouter(
      () => (
        <>
          <CatalogItemSummary
            item={withPathOnly}
            header="system"
            selectedTags={[]}
            onToggleTag={() => {}}
          />
          <CatalogItemSummary
            item={withoutLocation}
            header="system"
            selectedTags={[]}
            onToggleTag={() => {}}
          />
        </>
      ),
      "en",
    );

    const pathOnlySubtitle = await screen.findByText("team-a");
    expect(pathOnlySubtitle.getAttribute("title")).toBe("team-a · sandbox-team-a");

    const fallbackSubtitle = screen.getByText("corp-vpn-full");
    expect(fallbackSubtitle.getAttribute("title")).toBe("corp-vpn-full");
  });

  it("shows localized location path with technical code in title inside CatalogView picker", async () => {
    const item = createCatalogItem({
      id: 46,
      system: createGitLabSystemRef(),
      code: "group-data-backend",
      name: "backend",
      location: { kind: "group", path: "data / backend" },
    });

    mockServer.use(
      http.get("*/api/catalog", () => HttpResponse.json({ items: [item], nextCursor: null })),
    );

    renderWithRouter(
      () => (
        <CatalogView
          picker={{
            selectedIds: new Set(),
            onToggleItem: () => {},
          }}
        />
      ),
      "ru",
    );

    const subtitle = await screen.findByText("GitLab · Группа · data / backend");
    expect(subtitle.getAttribute("title")).toBe(
      "GitLab · Группа · data / backend · group-data-backend",
    );
  });
});
