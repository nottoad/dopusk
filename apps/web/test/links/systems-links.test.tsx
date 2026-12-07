import {
  createAdminSystemSummary,
  createCatalogDetail,
  createMeResponse,
  createOwnerPerson,
} from "@dopusk/contract/testing";
import { translate } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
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

function renderRoute(pathname: string) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [pathname] }),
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
}

it.each([
  { role: "admin", owns: [10], viewer: "an admin" },
  { role: "user", owns: [10], viewer: "an owner" },
  { role: "user", owns: [], viewer: "a regular user" },
] as const)("shows the resource sidebar system for $viewer", async ({ role, owns }) => {
  const detail = createCatalogDetail();
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role, owns: [...owns], locale: "en" })),
    ),
    http.get(`*/api/catalog/${detail.id}`, () => HttpResponse.json(detail)),
  );

  renderRoute(`/catalog/${detail.id}`);

  const heading = await screen.findByRole("heading", {
    name: translate("en", "resourceCard.sidebar.properties"),
  });
  const sidebar = heading.closest("section");
  if (!sidebar) throw new Error("Missing resource properties");
  const label = within(sidebar).getByText(detail.system.name);
  if (role === "admin") {
    expect(label.closest("a")?.getAttribute("href")).toBe(`/systems/${detail.system.code}`);
  } else {
    expect(label.tagName).toBe("SPAN");
    expect(label.closest("[href], [tabindex]")).toBeNull();
  }
});

it("keeps the system owner's profile link and remove button separate", async () => {
  const owner = createOwnerPerson();
  const system = createAdminSystemSummary({ owners: [owner] });
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
    ),
    http.get("*/api/admin/systems", () => HttpResponse.json({ items: [system] })),
    http.get("*/api/admin/catalog", () => HttpResponse.json({ items: [], nextCursor: null })),
  );

  renderRoute(`/systems/${system.code}`);

  const remove = await screen.findByRole("button", {
    name: translate("en", "systemDetail.owners.removeAria", { person: owner.fullName }),
  });
  const link = screen.getByRole("link", { name: owner.fullName });
  expect(link.getAttribute("href")).toBe(`/people/${owner.id}`);
  expect(link.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  expect(link.closest("button")).toBeNull();
  expect(remove.closest("a")).toBeNull();
  expect(remove.parentElement).toBe(link.parentElement);
});
