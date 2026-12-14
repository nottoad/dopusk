import {
  createApplicationSummary,
  createCatalogItem,
  createGitLabSystemRef,
  createMeResponse,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

const KEYCLOAK = createSystemSummaryRef();
const GITLAB = createGitLabSystemRef();
const ANALYTICS = { code: "analytics-db", name: "analytics-db", mark: 3 };

const BILLING = createApplicationSummary({
  id: "6d0f2c9a-1b7e-4c35-9a0d-2f4f5e1a7b11",
  slug: "billing",
  name: "Billing",
});
// The factory default: a UUID, as the route requires of `applicationId`.
const GRAFANA = createApplicationSummary();
const PLATFORM = createApplicationSummary({
  id: "0a8b4d52-73c1-4f6e-8d29-5c3e9b7a4f22",
  slug: "platform",
  name: "Platform",
});

const ITEMS = [
  createCatalogItem({ id: 10, system: KEYCLOAK, application: GRAFANA }),
  createCatalogItem({ id: 18, name: "Billing Read-Only", system: KEYCLOAK, application: BILLING }),
  createCatalogItem({ id: 11, name: "Core Repository", system: GITLAB, application: PLATFORM }),
];

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => mockServer.close());

function directory(systems: { code: string; name: string; mark: number; type: string }[]) {
  return [
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    http.get("*/api/systems", () => HttpResponse.json({ items: systems })),
    http.get("*/api/catalog/applications", () =>
      HttpResponse.json({
        items: [
          { ...BILLING, systemCodes: ["keycloak"] },
          { ...GRAFANA, systemCodes: ["keycloak"] },
          { ...PLATFORM, systemCodes: ["gitlab"] },
        ],
      }),
    ),
    http.get("*/api/catalog", ({ request }) => {
      const query = new URL(request.url).searchParams;
      const system = query.get("system");
      const applicationId = query.get("applicationId");
      return HttpResponse.json({
        items: ITEMS.filter(
          (item) =>
            (!system || item.system.code === system) &&
            (!applicationId || item.application?.id === applicationId),
        ),
        nextCursor: null,
      });
    }),
  ];
}

const MIXED_SYSTEMS = [
  { ...ANALYTICS, type: "postgres" },
  { ...GITLAB, type: "gitlab" },
  { ...KEYCLOAK, type: "keycloak" },
];

function renderRoute(path: string, systems = MIXED_SYSTEMS) {
  mockServer.use(...directory(systems));
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <ToastProvider closeLabel="Close">
            <RouterProvider router={router} />
          </ToastProvider>
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
  return router;
}

function clickOption(option: HTMLElement) {
  fireEvent.pointerDown(option);
  fireEvent.mouseDown(option);
  fireEvent.click(option);
}

// The rows are on screen once the queries behind the filter have answered.
async function systemFilter() {
  await screen.findByRole("link", { name: "Grafana Editor" });
  const trigger = screen.queryByRole("combobox", { name: "System" });
  expect(trigger, "System filter").not.toBeNull();
  return trigger as HTMLElement;
}

async function openSystemFilter() {
  fireEvent.click(await systemFilter());
  return screen.findByRole("listbox");
}

function section(name: string) {
  const group = screen.queryByRole("group", { name });
  expect(group, `section "${name}"`).not.toBeNull();
  return group as HTMLElement;
}

function rows(container: HTMLElement) {
  return within(container)
    .getAllByRole("option")
    .map((option) => ({
      label: option.querySelector(".fsel-o")?.textContent,
      caption: option.querySelector(".fsel-c")?.textContent,
      nested: option.classList.contains("fsel-sub"),
    }));
}

it("lists applications under their systems and sets the system with the application", async () => {
  const router = renderRoute("/catalog");
  await openSystemFilter();

  const signIn = section("Sign-in and applications");
  expect(rows(signIn)).toEqual([
    { label: "Keycloak", caption: "all applications", nested: false },
    { label: "Billing", caption: undefined, nested: true },
    { label: "Grafana", caption: undefined, nested: true },
  ]);
  expect(rows(section("Databases"))).toEqual([
    { label: "analytics-db", caption: "PostgreSQL", nested: false },
  ]);
  expect(screen.queryByRole("combobox", { name: "Application" })).toBeNull();

  clickOption(within(signIn).getByRole("option", { name: "Grafana" }));

  await waitFor(() =>
    expect(router.state.location.search).toEqual({
      system: "keycloak",
      applicationId: GRAFANA.id,
    }),
  );
  await waitFor(() => expect(screen.queryByRole("link", { name: "Billing Read-Only" })).toBeNull());
  expect((await systemFilter()).textContent).toContain("Grafana");

  await openSystemFilter();
  clickOption(screen.getByRole("option", { name: /^Keycloak/ }));
  await waitFor(() => expect(router.state.location.search).toEqual({ system: "keycloak" }));
});

it("shows the application of an address without a system under the only system that has it", async () => {
  renderRoute(`/catalog?applicationId=${GRAFANA.id}`);
  const trigger = await systemFilter();
  await waitFor(() => expect(trigger.textContent).toContain("Grafana"));
  await openSystemFilter();
  expect(
    within(section("Sign-in and applications"))
      .getByRole("option", { name: "Grafana" })
      .getAttribute("aria-selected"),
  ).toBe("true");
});

it("drops the section headers when every system is of one kind", async () => {
  renderRoute("/catalog", [
    { ...KEYCLOAK, type: "keycloak" },
    { code: "staff-sso", name: "Staff SSO", mark: 2, type: "keycloak" },
  ]);
  const listbox = await openSystemFilter();

  expect(within(listbox).queryByRole("group")).toBeNull();
  expect(rows(listbox).find((row) => row.label === "Staff SSO")?.caption).toBe("Keycloak");
});
