import { createCatalogDetail, createCatalogItem, createMeResponse } from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { createCatalogAdminMock } from "../../src/mocks/catalogAdmin";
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

function renderRoute(initialPath: string) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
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

it("forwards every tag in a catalog URL and lets a row chip switch the filter", async () => {
  const matching = createCatalogItem({ id: 21, name: "Dashboards", tags: ["ops", "prod"] });
  const other = createCatalogItem({ id: 22, name: "Reports", tags: ["prod"] });
  const requests: string[][] = [];
  mockServer.use(
    http.get("*/api/catalog", ({ request }) => {
      const tags = new URL(request.url).searchParams.getAll("tag");
      requests.push(tags);
      return HttpResponse.json({
        items: [matching, other].filter((item) => tags.every((tag) => item.tags.includes(tag))),
        nextCursor: null,
      });
    }),
  );

  const router = renderRoute("/catalog?tag=prod&tag=ops");
  const row = (await screen.findByRole("link", { name: matching.name })).closest("tr");
  expect(requests).toContainEqual(["ops", "prod"]);
  expect(screen.queryByRole("link", { name: other.name })).toBeNull();
  if (!row) throw new Error("Missing matching catalog row");

  fireEvent.click(within(row).getByRole("button", { name: "ops" }));
  await screen.findByRole("link", { name: other.name });
  expect(requests).toContainEqual(["prod"]);
  expect(new URLSearchParams(router.state.location.searchStr).get("tag")).toBe("prod");
  router.history.back();
  await waitFor(() => expect(screen.queryByRole("link", { name: other.name })).toBeNull());
});

it.each(["/admin/catalog/10", "/catalog/10?tab=edit"])(
  "validates tags before saving and includes uncommitted tags in %s",
  async (path) => {
    const adminMock = createCatalogAdminMock();
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
      ),
      http.get("*/api/catalog/10", () => HttpResponse.json(createCatalogDetail({ id: 10 }))),
      ...adminMock.handlers,
    );
    renderRoute(path);
    const input = await screen.findByLabelText("Tags");
    const save = screen.getByRole("button", { name: "Save" });

    fireEvent.change(input, { target: { value: "invalid tag" } });
    fireEvent.click(save);
    expect(await screen.findByText(/Start with a letter or digit/)).toBeDefined();
    expect(adminMock.getEntitlement(10)?.revision).toBe(1);

    fireEvent.change(input, { target: { value: "one,two,three,four,five,six,seven" } });
    fireEvent.click(save);
    expect(await screen.findByText("Use up to 10 tags.")).toBeDefined();
    expect(adminMock.getEntitlement(10)?.revision).toBe(1);

    fireEvent.change(input, { target: { value: "  RELEASE  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Remove tag release" })).toBeDefined();
    fireEvent.change(input, { target: { value: "RELEASE, сравнение" } });
    fireEvent.click(save);

    await waitFor(() =>
      expect(adminMock.getEntitlement(10)?.tags).toEqual([
        "monitoring",
        "ops",
        "prod",
        "release",
        "shared",
        "сравнение",
      ]),
    );
  },
);
