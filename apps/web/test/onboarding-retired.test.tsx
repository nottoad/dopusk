import {
  type CatalogItem,
  type OnboardingCreateBody,
  onboardingCreateBodySchema,
} from "@dopusk/contract";
import {
  createCatalogItem,
  createEffectiveSettings,
  createMeResponse,
  createOnboardingCheckResponse,
  createRequestDetail,
} from "@dopusk/contract/testing";
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { catalogItemToDraftItem } from "../src/features/catalog/draftStore";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { resetMockState } from "../src/mocks/controller";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";
import { catalogKeys } from "../src/services";

const EXCLUDED_LABEL = "Access unavailable · will not be included";
const NOT_REQUESTABLE = "This access can no longer be requested. Remove it from the request.";
// Mocked HTTP and lazy route chunks are slow on a loaded machine; the default is 1 s.
const LOAD_TIMEOUT = { timeout: 5000 };
// A test waits at most three times; a longer test timeout lets a missing element be
// reported with the DOM instead of a bare test timeout.
const TEST_TIMEOUT = 15_000;

const retiredItem = createCatalogItem({ id: 501, name: "Retired Editor", code: "retired-editors" });
const keptItem = createCatalogItem({ id: 502, name: "Kept Editor", code: "kept-editors" });
const perpetualItem = createCatalogItem({
  id: 503,
  name: "Perpetual Editor",
  code: "perpetual-editors",
  term: { perpetual: true },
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

function catalogPage(items: CatalogItem[]) {
  return {
    items,
    total: items.length,
    nextCursor: null,
    snapshotAt: "2026-11-29T10:00:00Z",
    snapshotStale: false,
  };
}

function notRequestable(path: string) {
  return HttpResponse.json(
    {
      code: "validation",
      message: "Item is closed for requests",
      details: { issues: [{ path, message: "not_requestable" }] },
    },
    { status: 422 },
  );
}

function openOnboarding({
  items,
  catalog,
  respond,
}: {
  items: CatalogItem[];
  catalog: () => Promise<Response>;
  respond: (body: OnboardingCreateBody) => Promise<Response>;
}) {
  const me = createMeResponse();
  const submitted: OnboardingCreateBody[] = [];
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(me)),
    http.get("*/api/settings/effective", () => HttpResponse.json(createEffectiveSettings())),
    http.get("*/api/onboarding/check", () => HttpResponse.json(createOnboardingCheckResponse())),
    http.get("*/api/catalog", () => catalog()),
    http.post("*/api/onboarding", async ({ request }) => {
      const body = onboardingCreateBodySchema.parse(await request.json());
      submitted.push(body);
      return respond(body);
    }),
  );

  // The same draft a page reload restores from sessionStorage.
  window.sessionStorage.setItem(
    `dopusk.onboardingDraft.v1:${me.person.id}`,
    JSON.stringify({
      values: {
        fullName: "Roman Grigoriev",
        login: "roman.grigoriev",
        email: "roman.grigoriev@example.com",
        kind: "employee",
        justification: "New QA engineer onboarding",
      },
      items: items.map(catalogItemToDraftItem),
    }),
  );

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/onboarding"] }),
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );

  return { queryClient, submitted };
}

function itemRow(name: string): HTMLElement {
  const row = screen.getByText(name).closest<HTMLElement>(".li");
  if (!row) throw new Error(`Missing row for ${name}`);
  return row;
}

// The catalog without the retired item is loaded; the reload that a reconnect
// starts stays pending until the returned function is called.
async function openOnboardingDuringCatalogReload() {
  let catalogGets = 0;
  let releaseReload!: () => void;
  const reloadGate = new Promise<void>((resolve) => {
    releaseReload = resolve;
  });
  const setup = openOnboarding({
    items: [retiredItem, keptItem],
    catalog: async () => {
      catalogGets += 1;
      if (catalogGets > 1) await reloadGate;
      return HttpResponse.json(catalogPage([keptItem]));
    },
    respond: async () => HttpResponse.json(createRequestDetail(), { status: 201 }),
  });
  await screen.findByText(EXCLUDED_LABEL, {}, LOAD_TIMEOUT);
  expect(catalogGets).toBe(1);

  await setup.queryClient.invalidateQueries({ queryKey: catalogKeys.all, refetchType: "none" });
  onlineManager.setOnline(false);
  onlineManager.setOnline(true);
  await waitFor(() => expect(catalogGets).toBe(2), LOAD_TIMEOUT);

  return { ...setup, releaseReload };
}

describe("onboarding with an item closed for requests (#263)", { timeout: TEST_TIMEOUT }, () => {
  it("keeps an item retired since the draft was saved out of the request while the catalog reloads", async () => {
    const { submitted, releaseReload } = await openOnboardingDuringCatalogReload();
    try {
      fireEvent.click(screen.getByRole("button", { name: "Send for approval" }));
      await waitFor(() => expect(submitted).toHaveLength(1), LOAD_TIMEOUT);
      expect(submitted[0]?.items.map((item) => item.entitlementId)).toEqual([502]);
    } finally {
      releaseReload();
    }
  });

  it("keeps an item retired since the draft was saved crossed out while the catalog reloads", async () => {
    const { releaseReload } = await openOnboardingDuringCatalogReload();
    try {
      expect(screen.getByText(EXCLUDED_LABEL)).toBeDefined();
    } finally {
      releaseReload();
    }
  });

  it("shows a server rejection on a perpetual item and focuses it from the summary", async () => {
    openOnboarding({
      items: [perpetualItem],
      catalog: async () => HttpResponse.json(catalogPage([perpetualItem])),
      respond: async () => notRequestable("items.0.entitlementId"),
    });
    await screen.findByText("Perpetual Editor", {}, LOAD_TIMEOUT);

    fireEvent.click(screen.getByRole("button", { name: "Send for approval" }));

    const link = await screen.findByRole("link", { name: NOT_REQUESTABLE }, LOAD_TIMEOUT);
    expect(within(itemRow("Perpetual Editor")).getByText(NOT_REQUESTABLE)).toBeDefined();
    const target = document.getElementById("item-duration-503");
    expect(target).not.toBeNull();

    fireEvent.click(link);
    expect(document.activeElement).toBe(target);
  });

  it("shows a server rejection on an item with an expiry and focuses it from the summary", async () => {
    openOnboarding({
      items: [retiredItem],
      catalog: async () => HttpResponse.json(catalogPage([retiredItem])),
      respond: async () => notRequestable("items.0.entitlementId"),
    });
    await screen.findByText("Retired Editor", {}, LOAD_TIMEOUT);

    fireEvent.click(screen.getByRole("button", { name: "Send for approval" }));

    const link = await screen.findByRole("link", { name: NOT_REQUESTABLE }, LOAD_TIMEOUT);
    expect(within(itemRow("Retired Editor")).getByText(NOT_REQUESTABLE)).toBeDefined();
    const target = document.getElementById("item-duration-501");
    expect(target).not.toBeNull();

    fireEvent.click(link);
    expect(document.activeElement).toBe(target);
  });

  it("drops a rejected item from the error summary once the catalog reloads without it", async () => {
    let catalogGets = 0;
    const { queryClient } = openOnboarding({
      items: [retiredItem, keptItem],
      catalog: async () => {
        catalogGets += 1;
        return HttpResponse.json(
          catalogPage(catalogGets === 1 ? [retiredItem, keptItem] : [keptItem]),
        );
      },
      respond: async () => notRequestable("items.0.entitlementId"),
    });
    await screen.findByText("Retired Editor", {}, LOAD_TIMEOUT);

    fireEvent.click(screen.getByRole("button", { name: "Send for approval" }));
    await screen.findByRole("link", { name: NOT_REQUESTABLE }, LOAD_TIMEOUT);
    expect(within(itemRow("Retired Editor")).getByText(NOT_REQUESTABLE)).toBeDefined();

    await queryClient.invalidateQueries({ queryKey: catalogKeys.all });
    await screen.findByText(EXCLUDED_LABEL, {}, LOAD_TIMEOUT);

    expect(within(itemRow("Retired Editor")).queryByText(NOT_REQUESTABLE)).toBeNull();
    expect(screen.queryByRole("link", { name: NOT_REQUESTABLE })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
