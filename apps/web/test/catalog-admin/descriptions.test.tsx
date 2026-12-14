import {
  createAdminCatalogItem,
  createAdminEntitlementDetail,
  createCatalogDetail,
  createMeResponse,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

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

function renderRoute(initialPath: string, locale: "en" | "ru" = "en") {
  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const router = createRouter({
    routeTree,
    history,
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });

  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale={locale}>
        <ThemeProvider>
          <ToastProvider closeLabel="Close">
            <RouterProvider router={router} />
          </ToastProvider>
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

  return { ...rendered, router, queryClient };
}

async function chooseState(name: string) {
  fireEvent.click(screen.getByRole("combobox", { name: "State" }));
  const option = await screen.findByRole("option", { name });
  fireEvent.pointerDown(option);
  fireEvent.mouseDown(option);
  fireEvent.click(option);
}

it("requests catalog rows without a short description and keeps the filter in the URL", async () => {
  const system = createSystemSummaryRef();
  const described = createAdminCatalogItem({
    id: 1,
    system,
    name: "Described",
    description: "Summary",
  });
  const missing = createAdminCatalogItem({
    id: 2,
    system,
    name: "Missing summary",
    description: undefined,
  });
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
    ),
    http.get("*/api/systems", () => HttpResponse.json({ items: [system] })),
    http.get("*/api/admin/catalog", ({ request }) => {
      const filtered = new URL(request.url).searchParams.get("noDescription") === "true";
      return HttpResponse.json({
        items: filtered ? [missing] : [described, missing],
        nextCursor: null,
      });
    }),
  );

  const { router } = renderRoute("/admin/catalog");
  await screen.findByRole("link", { name: described.name });
  await chooseState("No description");
  await waitFor(() => expect(screen.queryByRole("link", { name: described.name })).toBeNull());
  expect(screen.getByRole("link", { name: missing.name })).toBeDefined();
  expect(router.state.location.search).toMatchObject({ noDescription: true });

  await chooseState("All");
  await screen.findByRole("link", { name: described.name });
});

it("renders detailed access descriptions as safe formatted content", async () => {
  const detail = createCatalogDetail({
    id: 10,
    details:
      "Use **read-only** access.\n\n- Review reports\n- [Guide](https://example.com/guide)\n\n<em>Raw HTML</em> [Unsafe](javascript:void(0))",
  });
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
    ),
    http.get("*/api/catalog/10", () => HttpResponse.json(detail)),
  );

  const { container } = renderRoute("/catalog/10");
  expect((await screen.findByText("read-only")).tagName).toBe("STRONG");
  expect(screen.getByText("Review reports").tagName).toBe("LI");
  expect(screen.getByRole("link", { name: "Guide" }).getAttribute("href")).toBe(
    "https://example.com/guide",
  );
  expect(container.querySelector(".markdown em")).toBeNull();
  expect(screen.getByText(/<em>Raw HTML<\/em>/)).toBeDefined();
  expect(screen.queryByRole("link", { name: "Unsafe" })).toBeNull();
});

it("previews changes and clears the detailed description through the edit form", async () => {
  const savedDetails: unknown[] = [];
  const original = createAdminEntitlementDetail({ id: 10, details: "Original text" });
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
    ),
    http.get("*/api/admin/entitlements/10", () => HttpResponse.json(original)),
    http.patch("*/api/admin/entitlements/10", async ({ request }) => {
      const body = (await request.json()) as { details?: unknown };
      savedDetails.push(body.details);
      return HttpResponse.json({ ...original, revision: 2, details: undefined });
    }),
  );

  renderRoute("/admin/catalog/10");
  const field = await screen.findByRole("textbox", { name: "Detailed description" });
  expect(field).toHaveProperty("value", "Original text");
  fireEvent.change(field, { target: { value: "New **formatted** description" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  expect(screen.getByText("formatted").tagName).toBe("STRONG");

  fireEvent.click(screen.getByRole("button", { name: "Edit description" }));
  const reopened = screen.getByRole("textbox", { name: "Detailed description" });
  expect(reopened).toHaveProperty("value", "New **formatted** description");
  fireEvent.change(reopened, { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(savedDetails).toEqual([null]));
});

it.each(["/admin/catalog/10", "/catalog/10?tab=edit"])(
  "shows a rejected detailed description in the preview at %s",
  async (path) => {
    const original = createAdminEntitlementDetail({ id: 10, details: "Original text" });
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
      ),
      http.get("*/api/catalog/10", () => HttpResponse.json(createCatalogDetail({ id: 10 }))),
      http.get("*/api/admin/entitlements/10", () => HttpResponse.json(original)),
      http.patch("*/api/admin/entitlements/10", () =>
        HttpResponse.json(
          {
            code: "validation",
            message: "Invalid input",
            details: { issues: [{ path: "details", message: "Unsupported control character" }] },
          },
          { status: 422 },
        ),
      ),
    );

    renderRoute(path);
    const field = await screen.findByRole("textbox", { name: "Detailed description" });
    fireEvent.change(field, { target: { value: "New description" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(
      await screen.findByText("Remove unsupported characters from the detailed description."),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Edit description" })).toBeDefined();
    expect(screen.queryByText("Unsupported control character")).toBeNull();
  },
);

it("shows the details length validation in the preview", async () => {
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
    ),
    http.get("*/api/admin/entitlements/10", () =>
      HttpResponse.json(createAdminEntitlementDetail({ id: 10 })),
    ),
  );

  renderRoute("/admin/catalog/10");
  const field = await screen.findByRole("textbox", { name: "Detailed description" });
  fireEvent.change(field, { target: { value: "a".repeat(4001) } });
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));

  expect(await screen.findByText("Use up to 4,000 characters.")).toBeDefined();
  expect(screen.getByRole("button", { name: "Edit description" })).toBeDefined();
});
