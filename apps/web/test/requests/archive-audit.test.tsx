import {
  createMeResponse,
  createRequestDetail,
  createRequestItemDetail,
} from "@dopusk/contract/testing";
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
