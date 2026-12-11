import type { PeopleImportApplyBody } from "@dopusk/contract";
import {
  createAdminSystemSummary,
  createImportGroupsPreviewResponse,
  createMeResponse,
  createSetupState,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.sessionStorage.clear();
});
afterAll(() => mockServer.close());

describe.each(["42", "1e2", "100", "007", "a/b", '"quoted"'])("system code %s", (code) => {
  it.each(["direct", "system", "setup"] as const)(
    "keeps the code from %s through preview and apply",
    async (entry) => {
      let previewSystem: string | null = null;
      let applied: PeopleImportApplyBody | undefined;
      mockServer.use(
        http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
        http.get("*/api/admin/systems", () =>
          HttpResponse.json({
            items: [
              createAdminSystemSummary({ code, name: "Selected system", type: "keycloak" }),
              ...(entry === "system" && code === "1e2"
                ? [
                    createAdminSystemSummary({
                      code: "100",
                      name: "Other system",
                      type: "keycloak",
                    }),
                  ]
                : []),
            ],
          }),
        ),
        http.get("*/api/admin/setup", () => HttpResponse.json(createSetupState())),
        http.get("*/api/admin/catalog/import/preview", () =>
          HttpResponse.json(createImportGroupsPreviewResponse()),
        ),
        http.get("*/api/admin/people/import/preview", ({ request }) => {
          previewSystem = new URL(request.url).searchParams.get("system");
          return HttpResponse.json({
            system: code,
            snapshotAt: null,
            snapshotMissing: false,
            candidates: [
              {
                externalId: "chosen",
                login: "chosen",
                fullName: "Chosen person",
                kind: "employee",
                state: "create",
              },
            ],
            skipped: [],
          });
        }),
        http.post("*/api/admin/people/import/apply", async ({ request }) => {
          applied = (await request.json()) as PeopleImportApplyBody;
          return HttpResponse.json({ created: 1, linked: 0, skipped: [] });
        }),
      );
      const encoded = encodeURIComponent(code);
      const path =
        entry === "direct"
          ? `/people/import/${encoded}`
          : entry === "system"
            ? `/systems/${encoded}`
            : "/admin/setup?step=import";
      const router = createRouter({
        routeTree,
        history: createMemoryHistory({ initialEntries: [path] }),
        context: { productName: "dopusk" },
      });
      render(
        <QueryClientProvider client={createQueryClient({ retry: false })}>
          <I18nProvider initialLocale="en">
            <RouterProvider router={router} />
          </I18nProvider>
        </QueryClientProvider>,
      );
      if (entry !== "direct")
        fireEvent.click(await screen.findByRole("link", { name: "Import people" }));
      expect(await screen.findByRole("checkbox", { name: "Chosen person" })).toBeTruthy();
      expect(previewSystem).toBe(code);
      const action = (await screen.findAllByRole("button", { name: "Import selected (1)" }))[0];
      if (!action) throw new Error("Import action missing");
      fireEvent.click(action);
      await waitFor(() =>
        expect(applied).toEqual({
          system: code,
          externalIds: ["chosen"],
          createPossibleDuplicates: false,
        }),
      );
    },
  );
});

it("explains an import conflict without displaying the server message", async () => {
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
    http.get("*/api/admin/systems", () =>
      HttpResponse.json({ items: [createAdminSystemSummary({ code: "42", type: "keycloak" })] }),
    ),
    http.get("*/api/admin/people/import/preview", () =>
      HttpResponse.json({
        system: "42",
        snapshotAt: null,
        snapshotMissing: false,
        candidates: [
          {
            externalId: "chosen",
            login: "chosen",
            fullName: "Chosen person",
            kind: "employee",
            state: "create",
          },
        ],
        skipped: [],
      }),
    ),
    http.post("*/api/admin/people/import/apply", () =>
      HttpResponse.json(
        { code: "conflict", message: "System snapshot is missing" },
        { status: 409 },
      ),
    ),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/people/import/42"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("checkbox", { name: "Chosen person" })).toBeTruthy();
  const action = (await screen.findAllByRole("button", { name: "Import selected (1)" }))[0];
  if (!action) throw new Error("Import action missing");
  fireEvent.click(action);
  expect((await screen.findAllByRole("alert"))[0]?.textContent).toBe(
    "The import could not be completed. Refresh the system snapshot and preview, then try again.",
  );
  expect(screen.queryByText("System snapshot is missing")).toBeNull();
});
