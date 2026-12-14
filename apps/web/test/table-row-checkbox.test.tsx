import {
  createAdminCatalogItem,
  createApprovalQueueItem,
  createApprovalsListResponse,
  createMeResponse,
  createSecondPersonSummary,
  createSetupCompletion,
  createSetupState,
} from "@dopusk/contract/testing";
import { TableCheckbox, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TableCheckbox as ImportTableCheckbox } from "../src/features/catalog-import/CatalogImportShared";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { resetMockState } from "../src/mocks/controller";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";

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

function renderRoute(initialEntry: string) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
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
  return router;
}

describe("row checkbox in clickable tables", () => {
  it("toggles selection in /admin/catalog without opening the row, while clicking the row link still opens it", async () => {
    const items = [
      createAdminCatalogItem({ id: 11, name: "Grafana Viewer", isRequestable: false }),
      createAdminCatalogItem({ id: 12, name: "Grafana Editor", isRequestable: true }),
    ];
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/setup", () =>
        HttpResponse.json({ ...createSetupState({ openSteps: 0 }), ...createSetupCompletion() }),
      ),
      http.get("*/api/admin/catalog", () => HttpResponse.json({ items, nextCursor: null })),
    );

    const router = renderRoute("/admin/catalog");

    const checkbox = await screen.findByRole("checkbox", { name: "Select: Grafana Viewer" });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/catalog");
      expect(router.state.location.search).toMatchObject({ tab: "manage" });
    });

    const row = checkbox.closest("tr");
    expect(row).not.toBeNull();
    expect(row?.querySelector("a.row-link")).not.toBeNull();

    // The checkbox must sit above `.row-link::after` (native button matching row-link.css + z-1)
    // so pointer clicks hit the checkbox instead of the stretched row link.
    expect(checkbox.tagName).toBe("BUTTON");
    expect(checkbox.getAttribute("type")).toBe("button");
    expect(checkbox.classList.contains("relative")).toBe(true);
    expect(checkbox.classList.contains("z-1")).toBe(true);

    checkbox.focus();
    fireEvent.click(checkbox);

    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(checkbox);
    expect(router.state.location.pathname).toBe("/catalog");
    expect(router.state.location.search).toMatchObject({ tab: "manage" });

    const bulkBar = await screen.findByRole("region", {
      name: "Selected access items",
    });
    expect(within(bulkBar).getByText("Selected: 1")).toBeDefined();

    fireEvent.click(checkbox);

    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    expect(document.activeElement).toBe(checkbox);
    expect(screen.queryByRole("region", { name: "Selected access items" })).toBeNull();
    expect(router.state.location.pathname).toBe("/catalog");

    const rowLink = within(row as HTMLElement).getByRole("link", { name: "Grafana Viewer" });
    fireEvent.click(rowLink);
    await waitFor(() => expect(router.state.location.pathname).toBe("/catalog/11"));
  });

  it("elevates the checkbox label above .row-link and preserves focus on /admin/import members step", async () => {
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/catalog/import/members/preview", () =>
        HttpResponse.json({
          snapshotAt: "2026-12-01T10:00:00.000Z",
          snapshotMissing: false,
          grants: [
            {
              entitlementId: 11,
              entitlementName: "Core Repository",
              count: 3,
              possibleDuplicates: 0,
              perpetual: true,
            },
            {
              entitlementId: 12,
              entitlementName: "Docs Portal",
              count: 1,
              possibleDuplicates: 0,
              perpetual: true,
            },
          ],
          orphans: [],
          newPeople: 2,
          termRange: { perpetualCount: 2 },
        }),
      ),
    );

    const router = renderRoute(
      "/admin/import?step=members&system=gitlab&entitlement=11&entitlement=12",
    );

    const checkbox = await screen.findByRole<HTMLInputElement>("checkbox", {
      name: "Select resource: Core Repository",
    });
    const label = checkbox.closest("label");
    const row = checkbox.closest("tr");
    expect(label).not.toBeNull();
    expect(row).not.toBeNull();
    expect(row?.querySelector("a.row-link")).not.toBeNull();

    // The enclosing label (including mobileLabel on 390 px) must sit above `.row-link::after`.
    expect(label?.classList.contains("relative")).toBe(true);
    expect(label?.classList.contains("z-1")).toBe(true);

    checkbox.focus();
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);

    const checkboxAfterToggle = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Select resource: Core Repository",
    });
    expect(checkboxAfterToggle).toBe(checkbox);
    expect(checkboxAfterToggle.checked).toBe(false);
    expect(document.activeElement).toBe(checkbox);
    expect(router.state.location.pathname).toBe("/admin/import");

    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(document.activeElement).toBe(checkbox);
    expect(router.state.location.pathname).toBe("/admin/import");

    const rowLink = within(row as HTMLElement).getByRole("link", { name: "Core Repository" });
    fireEvent.click(rowLink);
    await waitFor(() => expect(router.state.location.pathname).toBe("/admin/catalog/11"));
  });

  it("toggles selection in /approvals without navigating away", async () => {
    const requester = createSecondPersonSummary();
    const baseItem = createApprovalQueueItem({ author: requester, beneficiary: requester });
    const item = createApprovalQueueItem({
      ...baseItem,
      itemId: 501,
      entitlement: { ...baseItem.entitlement, id: 10, name: "Grafana Editor" },
    });
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/approvals", () =>
        HttpResponse.json(createApprovalsListResponse({ items: [item] })),
      ),
    );

    const router = renderRoute("/approvals?tab=awaiting");

    const checkbox = await screen.findByRole("checkbox", { name: "Select: Grafana Editor" });
    expect(checkbox.tagName).toBe("BUTTON");
    expect(checkbox.classList.contains("relative")).toBe(true);
    expect(checkbox.classList.contains("z-1")).toBe(true);

    checkbox.focus();
    fireEvent.click(checkbox);
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(checkbox);
    expect(router.state.location.pathname).toBe("/approvals");

    fireEvent.click(checkbox);
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    expect(router.state.location.pathname).toBe("/approvals");
  });

  it("prevents clicks on both TableCheckbox components from bubbling to a clickable tr handler", () => {
    const onUiRowClick = vi.fn();
    const onUiCheckedChange = vi.fn();
    const onImportRowClick = vi.fn();
    const onImportToggle = vi.fn();

    render(
      <table className="tbl">
        <tbody>
          <tr onClick={onUiRowClick}>
            <td>
              <TableCheckbox
                ariaLabel="Select shared row"
                checked={false}
                onCheckedChange={onUiCheckedChange}
              />
            </td>
            <td>Shared row body</td>
          </tr>
          <tr onClick={onImportRowClick}>
            <td>
              <ImportTableCheckbox
                ariaLabel="Select import row"
                mobileLabel="Select"
                checked={false}
                onToggle={onImportToggle}
              />
            </td>
            <td>Import row body</td>
          </tr>
        </tbody>
      </table>,
    );

    fireEvent.click(screen.getByRole("checkbox", { name: "Select shared row" }));
    expect(onUiCheckedChange).toHaveBeenCalledTimes(1);
    expect(onUiCheckedChange.mock.calls[0]?.[0]).toBe(true);
    expect(onUiRowClick).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("Shared row body"));
    expect(onUiRowClick).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText("Select"));
    expect(onImportToggle).toHaveBeenCalledTimes(1);
    expect(onImportRowClick).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("Import row body"));
    expect(onImportRowClick).toHaveBeenCalledTimes(1);
  });
});
