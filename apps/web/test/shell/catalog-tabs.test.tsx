import type { MeResponse } from "@dopusk/contract";
import { createMeResponse } from "@dopusk/contract/testing";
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

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => mockServer.close());

const ADMIN = createMeResponse({ role: "admin", adminCount: 2 });
const OWNER = createMeResponse({ role: "user", owns: [10], adminCount: undefined });
const EMPLOYEE = createMeResponse({ role: "user", owns: [], adminCount: undefined });

function renderApp(me: MeResponse, ...entries: string[]) {
  mockServer.use(http.get("*/api/me", () => HttpResponse.json(me)));
  const history = createMemoryHistory({
    initialEntries: entries,
    initialIndex: entries.length - 1,
  });
  const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { router, history };
}

async function pageTitle() {
  return (await screen.findByRole("heading", { level: 1 })).textContent;
}

const tabNames = () => screen.queryAllByRole("tab").map((tab) => tab.textContent);

function clickTab(name: string) {
  const tab = screen.queryByRole("tab", { name });
  expect(tab, `tab "${name}"`).not.toBeNull();
  if (tab) fireEvent.click(tab);
}

it.each([
  // Only an administrator gets the application directory next to the management tab.
  [
    "an admin",
    ADMIN,
    "Management",
    "Catalog management",
    ["Request access", "Management", "Applications", "Access packages"],
  ],
  ["a resource owner", OWNER, "My resources", "My resources", ["Request access", "My resources"]],
])("gives %s a management tab on the catalog", async (_, me, manageTab, manageTitle, tabs) => {
  const { router } = renderApp(me, "/catalog");
  expect(await pageTitle()).toBe("Access catalog");
  expect(tabNames()).toEqual(tabs);

  clickTab(manageTab);

  await waitFor(() => {
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(manageTitle);
  });
  expect(router.state.location.search).toEqual({ tab: "manage" });
  const selected = screen.getByRole("tab", { name: manageTab });
  expect(selected.getAttribute("aria-selected")).toBe("true");
  await waitFor(() => expect(document.activeElement).toBe(selected));
});

it.each(["/catalog", "/catalog?tab=manage", "/admin/catalog"])(
  "opens the plain catalog without tabs for an employee at %s",
  async (path) => {
    let adminRequests = 0;
    mockServer.use(
      http.get("*/api/admin/catalog", () => {
        adminRequests += 1;
        return HttpResponse.json({ items: [], nextCursor: null });
      }),
    );
    const { router } = renderApp(EMPLOYEE, path);

    await waitFor(() => expect(router.state.location.pathname).toBe("/catalog"));
    expect(await pageTitle()).toBe("Access catalog");
    expect(tabNames()).toEqual([]);
    expect(adminRequests).toBe(0);
  },
);

it("shows an employee the plain catalog after an in-app move to /admin/catalog without a No access flash", async () => {
  const { router } = renderApp(EMPLOYEE, "/people");
  expect(await pageTitle()).toBe("People");

  let sawNoAccess = false;
  const observer = new MutationObserver(() => {
    if (screen.queryByText("No access")) sawNoAccess = true;
  });
  observer.observe(document.body, { childList: true, subtree: true });

  try {
    await router.navigate({ to: "/admin/catalog" });
    await waitFor(() => expect(router.state.location.pathname).toBe("/catalog"));
    expect(await pageTitle()).toBe("Access catalog");
    expect(router.state.location.search).toEqual({ tab: "manage" });
    expect(sawNoAccess).toBe(false);
  } finally {
    observer.disconnect();
  }
});

it("drops the management tab and its filters from the address when an employee changes the catalog search", async () => {
  const { router } = renderApp(
    EMPLOYEE,
    "/catalog?tab=manage&draft=true&notRequestable=true&noOwners=true&noDescription=true&noTags=true&notApplied=true&retired=true",
  );
  expect(await pageTitle()).toBe("Access catalog");

  // Base UI toggles through a hidden native input; happy-dom drops the click the visible control dispatches.
  const toggle = screen.getByRole("checkbox", { name: "Hide access I already have" });
  const nativeInput = toggle.parentElement?.querySelector<HTMLInputElement>("input[type=checkbox]");
  if (!nativeInput) throw new Error("Missing checkbox input");
  fireEvent.click(nativeInput);

  await waitFor(() => expect(router.state.location.search).toEqual({ hideOwned: true }));
});

it("redirects /admin/catalog with its filters to the management tab, replacing history", async () => {
  const { router, history } = renderApp(
    ADMIN,
    "/people",
    "/admin/catalog?notRequestable=true&q=graf",
  );

  expect(await pageTitle()).toBe("Catalog management");
  expect(router.state.location.pathname).toBe("/catalog");
  expect(router.state.location.search).toEqual({
    tab: "manage",
    notRequestable: true,
    q: "graf",
  });

  history.back();
  await waitFor(() => expect(router.state.location.pathname).toBe("/people"));
});

it.each(["/admin/catalog/new", "/admin/catalog/10"])(
  "keeps the address %s and marks Catalog as the current menu item",
  async (path) => {
    const { router } = renderApp(ADMIN, path);
    await pageTitle();

    expect(router.state.location.pathname).toBe(path);
    const nav = screen.getByRole("navigation", { name: "Primary navigation" });
    expect(within(nav).getByRole("link", { name: "Catalog" }).getAttribute("aria-current")).toBe(
      "page",
    );
  },
);

it.each([
  {
    from: "/catalog?q=graf&system=keycloak&tag=ops&hideOwned=true",
    tab: "Management",
    search: { tab: "manage", q: "graf", system: "keycloak", tag: "ops" },
  },
  {
    from: "/catalog?tab=manage&q=graf&system=keycloak&tag=ops&draft=true&retired=true",
    tab: "Request access",
    search: { q: "graf", system: "keycloak", tag: "ops" },
  },
])("keeps q, system and tag and drops other filters on switching to $tab", async (switching) => {
  const { router } = renderApp(ADMIN, switching.from);
  await pageTitle();

  clickTab(switching.tab);

  await waitFor(() => expect(router.state.location.search).toEqual(switching.search));
});
