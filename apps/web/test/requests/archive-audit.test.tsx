import {
  createMeResponse,
  createRequestDetail,
  createRequestItemDetail,
} from "@dopusk/contract/testing";
import { getReasonText } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

it("invalidates every filtered audit query after archiving a request", async () => {
  const detail = createRequestDetail({
    id: 725,
    status: "failed",
    canCancel: false,
    canArchive: true,
    items: [createRequestItemDetail({ status: "failed", canCancel: false, canDecide: false })],
  });
  let posts = 0;
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse())),
    http.get("*/api/requests/:id", () => HttpResponse.json(detail)),
    http.post("*/api/requests/:id/archive", () => {
      posts += 1;
      return HttpResponse.json({
        ...detail,
        canArchive: false,
        archivedAt: "2026-11-29T12:00:00Z",
      });
    }),
  );
  const queryClient = createQueryClient({ retry: false });
  const auditKeys = [
    ["admin", "audit", { action: "request.archived" }],
    ["admin", "audit", { actor: "sample" }],
  ] as const;
  for (const key of auditKeys)
    queryClient.setQueryData(key, {
      pages: [{ items: [], nextCursor: null }],
      pageParams: [undefined],
    });
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/requests/725"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  const archiveButton = (await screen.findAllByRole("button", { name: "Archive request" }))[0];
  if (!archiveButton) throw new Error("Missing archive button");
  fireEvent.click(archiveButton);
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.change(within(dialog).getByLabelText("Comment"), { target: { value: "Done" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Archive request" }));
  await waitFor(() => expect(posts).toBe(1));
  await waitFor(() => {
    for (const key of auditKeys) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });
});

it("keeps the failure reason when the detail refresh after archiving fails", async () => {
  const detail = createRequestDetail({
    id: 725,
    status: "failed",
    canCancel: false,
    canArchive: true,
    items: [
      createRequestItemDetail({
        status: "failed",
        canCancel: false,
        canDecide: false,
        timeline: [{ stage: "failed", at: "2026-11-27T12:40:00Z", reason: "system_denied" }],
      }),
    ],
  });
  let archived = false;
  let refreshes = 0;
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse())),
    http.get("*/api/requests/:id", () => {
      if (!archived) return HttpResponse.json(detail);
      refreshes += 1;
      return HttpResponse.json({ code: "internal", message: "Unavailable" }, { status: 503 });
    }),
    http.post("*/api/requests/:id/archive", () => {
      archived = true;
      return HttpResponse.json({
        ...detail,
        canArchive: false,
        archivedAt: "2026-11-29T12:00:00Z",
        items: detail.items.map((item) => ({ ...item, timeline: [] })),
      });
    }),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/requests/725"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  const reason = getReasonText("en", "connector", "system_denied");
  expect((await screen.findAllByText(reason)).length).toBeGreaterThan(0);
  const archiveButton = (await screen.findAllByRole("button", { name: "Archive request" }))[0];
  if (!archiveButton) throw new Error("Missing archive button");
  fireEvent.click(archiveButton);
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.change(within(dialog).getByLabelText("Comment"), { target: { value: "Done" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Archive request" }));
  await waitFor(() => expect(refreshes).toBeGreaterThan(0));
  expect(screen.getAllByText(reason).length).toBeGreaterThan(0);
});

it("keeps item history when the detail refresh after cancellation fails", async () => {
  const failed = createRequestItemDetail({
    id: 1,
    status: "failed",
    canCancel: false,
    timeline: [{ stage: "failed", at: "2026-11-27T12:40:00Z", reason: "system_denied" }],
  });
  const pending = createRequestItemDetail({ id: 2, status: "pending", canCancel: true });
  const detail = createRequestDetail({
    id: 725,
    status: "in_progress",
    canCancel: true,
    items: [failed, pending],
  });
  let cancelled = false;
  let refreshes = 0;
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse())),
    http.get("*/api/requests/:id", () => {
      if (!cancelled) return HttpResponse.json(detail);
      refreshes += 1;
      return HttpResponse.json({ code: "internal", message: "Unavailable" }, { status: 503 });
    }),
    http.post("*/api/requests/:id/cancel", () => {
      cancelled = true;
      return HttpResponse.json({
        ...detail,
        canCancel: false,
        items: detail.items.map((item) => ({
          ...item,
          status: item.id === pending.id ? "cancelled" : item.status,
          timeline: [],
        })),
      });
    }),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/requests/725"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  const reason = getReasonText("en", "connector", "system_denied");
  expect((await screen.findAllByText(reason)).length).toBeGreaterThan(0);
  const cancelButton = (await screen.findAllByRole("button", { name: "Cancel request" }))[0];
  if (!cancelButton) throw new Error("Missing cancel button");
  fireEvent.click(cancelButton);
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel request" }));
  await waitFor(() => expect(refreshes).toBeGreaterThan(0));
  expect(screen.getAllByText(reason).length).toBeGreaterThan(0);
});
