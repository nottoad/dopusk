import {
  createCatalogItem,
  createMeResponse,
  createMyGrant,
  createPersonCard,
  createPersonGrant,
} from "@dopusk/contract/testing";
import { ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, render, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.unstubAllEnvs();
});

afterAll(() => {
  mockServer.close();
});

it("shows the same UTC expiry in My access, the person card and the catalog", async () => {
  vi.stubEnv("TZ", "Asia/Makassar");
  const expiresAt = "2026-12-27T23:59:59Z";
  const grant = createMyGrant({ expiresAt });
  const card = createPersonCard({
    grants: [createPersonGrant({ id: grant.id, expiresAt })],
    history: [],
  });

  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ person: card.person, role: "user", owns: [] })),
    ),
    http.get("*/api/grants/mine", () =>
      HttpResponse.json({
        items: [grant],
        nextCursor: null,
        serverTime: "2026-12-01T10:00:00Z",
      }),
    ),
    http.get(`*/api/people/${card.person.id}`, () => HttpResponse.json(card)),
    http.get("*/api/catalog", () =>
      HttpResponse.json({
        items: [
          createCatalogItem({
            id: grant.entitlement.id,
            name: grant.entitlement.name,
            mine: { grantId: grant.id, expiresAt },
          }),
        ],
        nextCursor: "next-page",
      }),
    ),
  );

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/access"] }),
    context: { productName: "dopusk" },
  });

  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <ToastProvider closeLabel="Close">
          <RouterProvider router={router} />
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

  const myAccessExpiry = (await screen.findByText("27/12/2026")).textContent;

  await act(() => router.navigate({ to: "/people/$id", params: { id: String(card.person.id) } }));
  const personResource = await screen.findByRole("link", { name: grant.entitlement.name });
  const personExpiry = personResource.closest("tr")?.querySelector(".term .mono")?.textContent;

  expect(personExpiry).toBe(myAccessExpiry);

  await act(() => router.navigate({ to: "/catalog" }));
  const [catalogExpiry] = await screen.findAllByText(/^(Already granted until|Expires) \d/);
  expect.soft(catalogExpiry?.textContent).toContain(myAccessExpiry);
  expect(screen.getByText(/^Showing 1\+? /).textContent).toMatch(/^Showing (1 item|1\+ items)$/);
});
