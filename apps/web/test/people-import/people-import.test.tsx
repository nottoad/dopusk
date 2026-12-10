import type { PeopleImportApplyBody } from "@dopusk/contract";
import { createAdminSystemSummary, createMeResponse } from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
});
afterAll(() => mockServer.close());

it("sends only selected accounts and the duplicate decision", async () => {
  let received: PeopleImportApplyBody | undefined;
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
    http.get("*/api/admin/systems", () =>
      HttpResponse.json({
        items: [createAdminSystemSummary({ code: "keycloak", type: "keycloak" })],
      }),
    ),
    http.get("*/api/admin/people/import/preview", () =>
      HttpResponse.json({
        system: "keycloak",
        snapshotAt: null,
        snapshotMissing: false,
        candidates: [
          {
            externalId: "employee",
            login: "employee",
            fullName: "Employee One",
            kind: "employee",
            state: "create",
          },
          {
            externalId: "guest",
            login: "guest",
            fullName: "Guest Two",
            kind: "guest",
            state: "link",
          },
          {
            externalId: "service",
            login: "service",
            fullName: "Service Three",
            kind: "service",
            state: "create",
          },
          {
            externalId: "legacy",
            login: "legacy",
            fullName: "Legacy Four",
            kind: "legacy",
            state: "create",
          },
          {
            externalId: "duplicate",
            login: "duplicate",
            fullName: "Duplicate Five",
            kind: "employee",
            state: "possible_duplicate",
          },
        ],
        skipped: [],
      }),
    ),
    http.post("*/api/admin/people/import/apply", async ({ request }) => {
      received = (await request.json()) as PeopleImportApplyBody;
      return HttpResponse.json({ created: 2, linked: 0, skipped: [] });
    }),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/people/import?system=keycloak"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  const employee = await screen.findByRole("checkbox", { name: "Employee One" });
  const guest = screen.getByRole("checkbox", { name: "Guest Two" });
  const service = screen.getByRole("checkbox", { name: "Service Three" });
  const legacy = screen.getByRole("checkbox", { name: "Legacy Four" });
  const duplicate = screen.getByRole("checkbox", { name: "Duplicate Five" });
  expect(employee.getAttribute("aria-checked")).toBe("true");
  expect(guest.getAttribute("aria-checked")).toBe("true");
  expect(service.getAttribute("aria-checked")).toBe("false");
  expect(legacy.getAttribute("aria-checked")).toBe("false");
  expect(duplicate.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByText("Employee One"));
  fireEvent.click(screen.getByText("Duplicate Five"));
  fireEvent.click(screen.getByText("Create possible duplicates"));
  fireEvent.click(screen.getByRole("button", { name: "Import selected (2)" }));
  await waitFor(() =>
    expect(received).toEqual({
      system: "keycloak",
      externalIds: ["guest", "duplicate"],
      createPossibleDuplicates: true,
    }),
  );
  expect(await screen.findByText("Created: 2 · Linked: 0 · Skipped: 0")).toBeTruthy();
});
