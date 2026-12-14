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
import { requestsDevHandlers, saveCreatedRequest } from "../../src/mocks/requestsHandlers";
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

it("archives a completed request without a comment and sends an empty body", async () => {
  const detail = createRequestDetail({
    id: 726,
    status: "completed",
    closedAt: "2026-11-28T10:00:00Z",
    canCancel: false,
    canArchive: true,
    items: [createRequestItemDetail({ status: "provisioned", canCancel: false, canDecide: false })],
  });
  let receivedBody: unknown;
  let posts = 0;
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse())),
    http.get("*/api/requests/:id", () =>
      HttpResponse.json(
        posts > 0 ? { ...detail, canArchive: false, archivedAt: "2026-11-29T12:00:00Z" } : detail,
      ),
    ),
    http.post("*/api/requests/:id/archive", async ({ request }) => {
      posts += 1;
      receivedBody = await request.json();
      return HttpResponse.json({
        ...detail,
        canArchive: false,
        archivedAt: "2026-11-29T12:00:00Z",
      });
    }),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/requests/726"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  const archiveButton = (await screen.findAllByRole("button", { name: "Archive request" }))[0];
  if (!archiveButton) throw new Error("Missing archive button");
  fireEvent.click(archiveButton);
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText("Optional.")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Archive request" }));
  await waitFor(() => expect(posts).toBe(1));
  expect(receivedBody).toEqual({});
});

it("requires a comment when archiving a failed request and accepts an optional comment for completed offboarding", async () => {
  const failedDetail = createRequestDetail({
    id: 727,
    kind: "onboarding",
    status: "failed",
    canCancel: false,
    canArchive: true,
    accountStep: { status: "failed", error: "system_unavailable" },
    items: [createRequestItemDetail({ status: "provisioned", canCancel: false, canDecide: false })],
  });
  const bodies: unknown[] = [];
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse())),
    http.get("*/api/requests/:id", () => HttpResponse.json(failedDetail)),
    http.post("*/api/requests/:id/archive", async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({
        ...failedDetail,
        canArchive: false,
        archivedAt: "2026-11-29T12:00:00Z",
      });
    }),
  );
  const failedRouter = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/requests/727"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={failedRouter} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  const failedArchiveButton = (
    await screen.findAllByRole("button", { name: "Archive request" })
  )[0];
  if (!failedArchiveButton) throw new Error("Missing archive button");
  fireEvent.click(failedArchiveButton);
  const failedDialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(failedDialog).getByRole("button", { name: "Archive request" }));
  await waitFor(() =>
    expect(failedDialog.querySelector(".err-tx")?.textContent).toBe("Enter a comment."),
  );
  expect(bodies).toHaveLength(0);

  fireEvent.change(within(failedDialog).getByLabelText("Comment"), {
    target: { value: "  Account failed  " },
  });
  fireEvent.click(within(failedDialog).getByRole("button", { name: "Archive request" }));
  await waitFor(() => expect(bodies).toEqual([{ comment: "Account failed" }]));

  cleanup();
  bodies.length = 0;

  const offboardingDetail = createRequestDetail({
    id: 728,
    kind: "offboarding",
    status: "completed",
    closedAt: "2026-11-28T10:00:00Z",
    canCancel: false,
    canArchive: true,
    items: [],
  });
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse())),
    http.get("*/api/requests/:id", () => HttpResponse.json(offboardingDetail)),
    http.post("*/api/requests/:id/archive", async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({
        ...offboardingDetail,
        canArchive: false,
        archivedAt: "2026-11-29T12:00:00Z",
      });
    }),
  );
  const offboardRouter = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/requests/728"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={offboardRouter} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  const offboardArchiveButton = (
    await screen.findAllByRole("button", { name: "Archive request" })
  )[0];
  if (!offboardArchiveButton) throw new Error("Missing archive button");
  fireEvent.click(offboardArchiveButton);
  const offboardDialog = await screen.findByRole("alertdialog");
  expect(within(offboardDialog).getByText("Optional.")).toBeTruthy();
  fireEvent.change(within(offboardDialog).getByLabelText("Comment"), {
    target: { value: "  Done  " },
  });
  fireEvent.click(within(offboardDialog).getByRole("button", { name: "Archive request" }));
  await waitFor(() => expect(bodies).toEqual([{ comment: "Done" }]));
});

it("requires a comment when archiving an access request with a failed item", async () => {
  const detail = createRequestDetail({
    id: 729,
    kind: "access",
    status: "failed",
    canCancel: false,
    canArchive: true,
    items: [createRequestItemDetail({ status: "failed", canCancel: false, canDecide: false })],
  });
  const bodies: unknown[] = [];
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse())),
    http.get("*/api/requests/:id", () => HttpResponse.json(detail)),
    http.post("*/api/requests/:id/archive", async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({
        ...detail,
        canArchive: false,
        archivedAt: "2026-11-29T12:00:00Z",
      });
    }),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/requests/729"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  const archiveButton = (await screen.findAllByRole("button", { name: "Archive request" }))[0];
  if (!archiveButton) throw new Error("Missing archive button");
  fireEvent.click(archiveButton);
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Archive request" }));
  await waitFor(() =>
    expect(dialog.querySelector(".err-tx")?.textContent).toBe("Enter a comment."),
  );
  expect(bodies).toHaveLength(0);

  fireEvent.change(within(dialog).getByLabelText("Comment"), {
    target: { value: "  Resolved manually  " },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Archive request" }));
  await waitFor(() => expect(bodies).toEqual([{ comment: "Resolved manually" }]));
});

it("demo archive handler archives completed requests without a comment and requires one for failed items", async () => {
  mockServer.use(...requestsDevHandlers);
  const completed = saveCreatedRequest(
    createRequestDetail({
      kind: "access",
      status: "completed",
      closedAt: "2026-11-28T10:00:00Z",
      canCancel: false,
      canArchive: false,
      items: [
        createRequestItemDetail({ status: "provisioned", canCancel: false, canDecide: false }),
      ],
    }),
  );
  const failed = saveCreatedRequest(
    createRequestDetail({
      kind: "access",
      status: "failed",
      canCancel: false,
      canArchive: false,
      items: [createRequestItemDetail({ status: "failed", canCancel: false, canDecide: false })],
    }),
  );

  const completedGet = await fetch(`http://localhost:3000/api/requests/${completed.id}`);
  expect(completedGet.status).toBe(200);
  expect((await completedGet.json()).canArchive).toBe(true);

  const completedPost = await fetch(`http://localhost:3000/api/requests/${completed.id}/archive`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(completedPost.status).toBe(200);
  const archivedCompleted = await completedPost.json();
  expect(archivedCompleted.archivedAt).toBeDefined();
  expect(archivedCompleted.canArchive).toBe(false);

  const failedEmptyPost = await fetch(`http://localhost:3000/api/requests/${failed.id}/archive`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(failedEmptyPost.status).toBe(422);

  const failedWithComment = await fetch(`http://localhost:3000/api/requests/${failed.id}/archive`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ comment: "Handled" }),
  });
  expect(failedWithComment.status).toBe(200);
});
