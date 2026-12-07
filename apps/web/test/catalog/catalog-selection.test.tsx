import { createCatalogItem } from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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

it("keeps the catalog open and focused while adding items, then opens step 1 from the selection bar", async () => {
  const items = [
    createCatalogItem({ id: 1, name: "First Access", holdersCount: undefined }),
    createCatalogItem({ id: 2, name: "Second Access", holdersCount: undefined }),
  ];
  mockServer.use(http.get("*/api/catalog", () => HttpResponse.json({ items, nextCursor: null })));
  const history = createMemoryHistory({ initialEntries: ["/catalog"] });
  const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });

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

  const rowFor = async (name: string) => {
    const row = (await screen.findByRole("link", { name })).closest("tr");
    if (!row) throw new Error(`Missing row for ${name}`);
    return within(row);
  };
  const first = await rowFor("First Access");
  const add = first.getByRole("button");
  add.focus();
  fireEvent.click(add);

  const remove = await first.findByRole("button", { name: "Remove from request: First Access" });
  expect(history.location.href).toBe("/catalog");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(remove);

  const bar = screen.getByRole("region", { name: "Selected access items" });
  expect(within(bar).getByText("Selected: 1")).toBeTruthy();

  fireEvent.click(remove);
  expect(document.activeElement).toBe(
    first.getByRole("button", { name: "Add to request: First Access" }),
  );
  expect(screen.queryByRole("region", { name: "Selected access items" })).toBeNull();

  fireEvent.click(first.getByRole("button", { name: "Add to request: First Access" }));
  const second = await rowFor("Second Access");
  fireEvent.click(second.getByRole("button", { name: "Add to request: Second Access" }));
  const selection = within(screen.getByRole("region", { name: "Selected access items" }));
  expect(selection.getByText("Selected: 2")).toBeTruthy();
  fireEvent.click(selection.getByRole("button", { name: "Continue to request" }));

  const dialog = within(await screen.findByRole("dialog"));
  expect(history.location.href).toBe("/catalog?panel=cart");
  expect(dialog.getByText("First Access")).toBeTruthy();
  expect(dialog.getByText("Second Access")).toBeTruthy();
});
