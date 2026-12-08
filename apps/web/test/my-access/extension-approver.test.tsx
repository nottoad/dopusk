import {
  createCatalogDetail,
  createMyGrant,
  createOwnerPerson,
  createSecondPersonSummary,
} from "@dopusk/contract/testing";
import { ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ExtendGrantDialog } from "../../src/features/my-access/ExtendGrantDialog";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { catalogDetailQueryOptions } from "../../src/services";

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
});

afterAll(() => {
  mockServer.close();
});

it.each([
  { detail: "loading", queryStatus: "pending", hint: /^Approver: admin$/ },
  { detail: "unavailable", queryStatus: "error", hint: /^Approver: admin$/ },
  { detail: 1, queryStatus: "success", hint: /^Approver: admin$/ },
  { detail: 2, queryStatus: "success", hint: /^Two admins approve\./ },
] as const)(
  "uses the privileged approver rule with catalog detail $detail",
  async ({ detail, queryStatus, hint }) => {
    const grant = createMyGrant();
    grant.entitlement.approvalClass = "privileged";
    let releaseCatalog: (() => void) | undefined;
    const catalogReady = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
    mockServer.use(
      http.get(`*/api/catalog/${grant.entitlement.id}`, async () => {
        if (detail === "loading") await catalogReady;
        if (typeof detail !== "number") {
          return HttpResponse.json(
            { code: "internal", message: "Failed to load" },
            { status: 500 },
          );
        }
        return HttpResponse.json(
          createCatalogDetail({
            id: grant.entitlement.id,
            approvalClass: "privileged",
            approvalsRequired: detail,
            owners: [createSecondPersonSummary()],
          }),
        );
      }),
    );

    const queryClient = createQueryClient({ retry: false });
    const router = createRouter({
      routeTree: createRootRoute({
        component: () => (
          <ExtendGrantDialog
            open
            grants={[grant]}
            serverTimeMs={Date.parse("2026-12-01T10:00:00Z")}
            onOpenChange={() => {}}
          />
        ),
      }),
      history: createMemoryHistory(),
    });

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider initialLocale="en">
            <ToastProvider closeLabel="Close">
              <RouterProvider router={router} />
            </ToastProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );

      await screen.findByRole("dialog");
      const { queryKey } = catalogDetailQueryOptions(grant.entitlement.id);
      await waitFor(() => expect(queryClient.getQueryState(queryKey)?.status).toBe(queryStatus));
      expect(screen.getByText(hint)).toBeTruthy();
    } finally {
      releaseCatalog?.();
    }
  },
);

it.each([
  {
    name: "shows only item owners for a standard grant when system owners are overridden",
    currentUserId: 99,
    owners: [
      createOwnerPerson({
        id: 10,
        login: "sergei.system",
        fullName: "Sergei SystemOwner",
        inherited: true,
      }),
      createOwnerPerson({
        id: 20,
        login: "irina.item",
        fullName: "Irina ItemOwner",
        inherited: false,
      }),
    ],
    expected: "Approver: Irina ItemOwner or admin",
  },
  {
    name: "falls back to system owners when the holder is the sole item owner",
    currentUserId: 20,
    owners: [
      createOwnerPerson({
        id: 10,
        login: "sergei.system",
        fullName: "Sergei SystemOwner",
        inherited: true,
      }),
      createOwnerPerson({
        id: 20,
        login: "irina.item",
        fullName: "Irina ItemOwner",
        inherited: false,
      }),
    ],
    expected: "Approver: Sergei SystemOwner or admin",
  },
])("$name", async ({ currentUserId, owners, expected }) => {
  const grant = createMyGrant();
  grant.entitlement.approvalClass = "standard";
  mockServer.use(
    http.get(`*/api/catalog/${grant.entitlement.id}`, () =>
      HttpResponse.json(
        createCatalogDetail({
          id: grant.entitlement.id,
          approvalClass: "standard",
          owners,
        }),
      ),
    ),
  );

  const queryClient = createQueryClient({ retry: false });
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <ExtendGrantDialog
          open
          grants={[grant]}
          serverTimeMs={Date.parse("2026-12-01T10:00:00Z")}
          currentUserId={currentUserId}
          onOpenChange={() => {}}
        />
      ),
    }),
    history: createMemoryHistory(),
  });

  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <ToastProvider closeLabel="Close">
          <RouterProvider router={router} />
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

  await screen.findByRole("dialog");
  const { queryKey } = catalogDetailQueryOptions(grant.entitlement.id);
  await waitFor(() => expect(queryClient.getQueryState(queryKey)?.status).toBe("success"));
  expect(screen.getByText(expected)).toBeDefined();
});
