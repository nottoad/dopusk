import {
  createApprovalQueueItem,
  createApprovalsListResponse,
  createDecidedApprovalItem,
  createMeResponse,
  createSecondPersonSummary,
} from "@dopusk/contract/testing";
import { ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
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
});

afterAll(() => {
  mockServer.close();
});

function renderApprovals(path: string, stepsTotal: 1 | 2) {
  const requester = createSecondPersonSummary();
  const baseItem = createApprovalQueueItem({ author: requester, beneficiary: requester });
  const item = createApprovalQueueItem({
    ...baseItem,
    stepsTotal,
    entitlement: { ...baseItem.entitlement, approvalClass: "privileged" },
  });
  const secondItem = createApprovalQueueItem({
    ...baseItem,
    itemId: 502,
    entitlement: { ...baseItem.entitlement, id: 11, name: "Core Repository" },
  });
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
    ),
    http.get("*/api/approvals", () =>
      HttpResponse.json(createApprovalsListResponse({ items: [item, secondItem] })),
    ),
    http.get("*/api/approvals/decided", () =>
      HttpResponse.json({ items: [createDecidedApprovalItem({ item })], nextCursor: null }),
    ),
  );

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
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

it.each([1, 2] as const)(
  "uses the queued privileged item's %i approval steps in the hint",
  async (stepsTotal) => {
    renderApprovals("/approvals?tab=awaiting", stepsTotal);

    await screen.findByText("Grafana Editor");
    const hint = screen.getByText(/^A comment is required to reject\./);
    expect(hint.textContent?.includes("two different admins")).toBe(stepsTotal === 2);
  },
);

it("does not imply another approval for a decided one-step privileged item", async () => {
  renderApprovals("/approvals?tab=decided", 1);

  await screen.findByText("Grafana Editor");
  const hint = screen.getByText(/^Decisions are final\./);
  expect(hint.textContent).not.toContain("second approval");
});

it("toggles only the clicked row and follows the resource link without selecting it", async () => {
  const router = renderApprovals("/approvals?tab=awaiting", 1);
  const checkbox = await screen.findByRole("checkbox", { name: "Select: Grafana Editor" });
  const otherCheckbox = screen.getByRole("checkbox", { name: "Select: Core Repository" });

  const row = screen.getByRole("row", { name: /Select: Grafana Editor/ });
  fireEvent.click(row);

  expect(checkbox.getAttribute("aria-checked")).toBe("true");
  expect(otherCheckbox.getAttribute("aria-checked")).toBe("false");
  expect(router.state.location.pathname).toBe("/approvals");

  fireEvent.click(row);
  expect(checkbox.getAttribute("aria-checked")).toBe("false");

  fireEvent.click(screen.getByRole("button", { name: "More actions: Grafana Editor" }));
  await screen.findByRole("menuitem", { name: "Reject" });
  expect(checkbox.getAttribute("aria-checked")).toBe("false");
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

  fireEvent.click(within(row).getByRole("link", { name: "Grafana Editor" }));
  expect(checkbox.getAttribute("aria-checked")).toBe("false");
  expect(otherCheckbox.getAttribute("aria-checked")).toBe("false");
  await waitFor(() => expect(router.state.location.pathname).toBe("/catalog/10"));
});

it("opens the request from the group link", async () => {
  const router = renderApprovals("/approvals?tab=awaiting", 1);
  fireEvent.click(await screen.findByRole("link", { name: "Open request 0214" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/requests/214"));
});

it("toggles the focused item checkbox with Enter and keeps focus on it", async () => {
  renderApprovals("/approvals?tab=awaiting", 1);
  const checkbox = await screen.findByRole("checkbox", { name: "Select: Grafana Editor" });
  checkbox.focus();

  fireEvent.keyDown(checkbox, { key: "Enter" });
  expect(checkbox.getAttribute("aria-checked")).toBe("true");

  fireEvent.keyDown(checkbox, { key: "Enter" });
  expect(checkbox.getAttribute("aria-checked")).toBe("false");
  expect(document.activeElement).toBe(checkbox);
});
