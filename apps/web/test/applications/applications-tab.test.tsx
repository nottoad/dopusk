import type { MeResponse } from "@dopusk/contract";
import {
  createApplicationDetail,
  createApplicationSummary,
  createMeResponse,
  MOCK_APPLICATION_ID,
} from "@dopusk/contract/testing";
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
const EMPLOYEE = createMeResponse({ role: "user", owns: [], adminCount: undefined });
const OWNER = createMeResponse({ role: "user", owns: [10], adminCount: undefined });

const SECOND_APPLICATION_ID = "00000000-0000-4000-8000-000000000082";
const GRAFANA = createApplicationDetail({ entitlementsCount: 2 });
const BILLING = createApplicationDetail({
  id: SECOND_APPLICATION_ID,
  slug: "billing",
  name: "Billing",
  description: undefined,
  entitlementsCount: 0,
});

// The directory answers a search by name, like the server does.
function directoryHandler() {
  return http.get("*/api/admin/applications", ({ request }) => {
    const q = new URL(request.url).searchParams.get("q")?.toLowerCase();
    return HttpResponse.json({
      items: [BILLING, GRAFANA].filter(
        (item) => !q || [item.name, item.slug].some((field) => field.toLowerCase().includes(q)),
      ),
      nextCursor: null,
    });
  });
}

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
  return { router };
}

async function pageTitle() {
  return (await screen.findByRole("heading", { level: 1 })).textContent;
}

function clickTab(name: string) {
  const tab = screen.queryByRole("tab", { name });
  expect(tab, `tab "${name}"`).not.toBeNull();
  if (tab) fireEvent.click(tab);
}

it("opens the application directory for an administrator and keeps the catalog search", async () => {
  mockServer.use(directoryHandler());
  const { router } = renderApp(ADMIN, "/catalog?q=graf");
  expect(await pageTitle()).toBe("Access catalog");

  clickTab("Applications");

  await waitFor(() =>
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Applications"),
  );
  expect(router.state.location.search).toEqual({ tab: "applications", q: "graf" });
  expect(screen.getByRole("tab", { name: "Applications" }).getAttribute("aria-selected")).toBe(
    "true",
  );

  // The catalog search narrows the directory: only Grafana answers "graf".
  const items = await screen.findByRole("link", { name: "2 access items" });
  expect(items.getAttribute("href")).toBe(
    `/catalog?tab=manage&applicationId=${MOCK_APPLICATION_ID}`,
  );
  const row = items.closest("tr");
  if (!row) throw new Error("Missing row of the Grafana application");
  expect(within(row).getByText("grafana")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "0 access items" })).toBeNull();
  expect(screen.queryByText("Billing")).toBeNull();
});

it.each([
  ["an employee", EMPLOYEE, []],
  // A resource owner manages resources only; the directory stays with administrators.
  ["a resource owner", OWNER, ["Request access", "My resources"]],
])("keeps the directory from %s", async (_, me, tabs) => {
  let directoryRequests = 0;
  mockServer.use(
    http.get("*/api/admin/applications", () => {
      directoryRequests += 1;
      return HttpResponse.json({ items: [], nextCursor: null });
    }),
  );
  const { router } = renderApp(me, "/catalog?tab=applications");

  expect(await pageTitle()).toBe("Access catalog");
  expect(screen.queryAllByRole("tab").map((tab) => tab.textContent)).toEqual(tabs);
  expect(router.state.location.search).toEqual({ tab: "applications" });
  expect(directoryRequests).toBe(0);
});

it("sends the application of the address to the catalog list until the filters are reset", async () => {
  const queries: string[] = [];
  mockServer.use(
    http.get("*/api/catalog", ({ request }) => {
      queries.push(new URL(request.url).search);
      return HttpResponse.json({ items: [], nextCursor: null });
    }),
    http.get("*/api/catalog/applications", () =>
      HttpResponse.json({ items: [{ ...createApplicationSummary(), systemCodes: ["keycloak"] }] }),
    ),
  );
  const { router } = renderApp(ADMIN, `/catalog?applicationId=${MOCK_APPLICATION_ID}`);

  await waitFor(() =>
    expect(queries.some((query) => query.includes(`applicationId=${MOCK_APPLICATION_ID}`))).toBe(
      true,
    ),
  );

  // The application is chosen inside the System filter, under the system that has it.
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "System" }).textContent).toBe("SystemGrafana"),
  );

  // The toolbar and the empty state each offer the reset.
  const [reset] = await screen.findAllByRole("button", { name: "Reset filters" });
  if (!reset) throw new Error("Missing the reset button");
  fireEvent.click(reset);

  await waitFor(() => expect(router.state.location.search).toEqual({}));
  await waitFor(() => expect(queries.at(-1)).toBe(""));
  expect(screen.getByRole("combobox", { name: "System" }).textContent).toBe("SystemAll");
});

it("hands the access items of an application over to the management tab", async () => {
  const queries: string[] = [];
  mockServer.use(
    directoryHandler(),
    http.get("*/api/admin/catalog", ({ request }) => {
      queries.push(new URL(request.url).search);
      return HttpResponse.json({ items: [], nextCursor: null });
    }),
  );
  const { router } = renderApp(ADMIN, "/catalog?tab=applications");
  // Without a search the directory lists every application in name order; an
  // application without access items holds no link.
  expect(await screen.findByText("0 access items")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "0 access items" })).toBeNull();
  expect(screen.getByText("billing")).toBeTruthy();

  fireEvent.click(screen.getByRole("link", { name: "2 access items" }));

  await waitFor(() =>
    expect(router.state.location.search).toEqual({
      tab: "manage",
      applicationId: MOCK_APPLICATION_ID,
    }),
  );
  await waitFor(() =>
    expect(queries.some((query) => query.includes(`applicationId=${MOCK_APPLICATION_ID}`))).toBe(
      true,
    ),
  );
  expect(await pageTitle()).toBe("Catalog management");
});
