import {
  type CreateRequestBody,
  createRequestBodySchema,
  type PersonSummary,
} from "@dopusk/contract";
import {
  createCatalogItem,
  createEffectiveSettings,
  createMeResponse,
  createRequestDetail,
  createSecondPersonSummary,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { catalogItemToDraftItem, writeRequestDraft } from "../../src/features/catalog/draftStore";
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

const firstItem = createCatalogItem({ id: 10, name: "First Page Access" });
const laterItem = createCatalogItem({ id: 51, name: "Second Page Access" });

function renderRequestStep(
  path: string,
  {
    recipient = null,
    failNextPage = false,
  }: { recipient?: PersonSummary | null; failNextPage?: boolean } = {},
) {
  const me = createMeResponse();
  const settings = createEffectiveSettings();
  const submitted: CreateRequestBody[] = [];
  const catalogQueries: { cursor: string | null; recipientId: string | null }[] = [];
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(me)),
    http.get("*/api/settings/effective", () => HttpResponse.json(settings)),
    http.get("*/api/catalog", ({ request }) => {
      const params = new URL(request.url).searchParams;
      const cursor = params.get("cursor");
      catalogQueries.push({ cursor, recipientId: params.get("for") });
      if (cursor === "page-2") {
        if (failNextPage) {
          failNextPage = false;
          return new HttpResponse(null, { status: 500 });
        }
        return HttpResponse.json({ items: [laterItem], nextCursor: null });
      }
      return HttpResponse.json({ items: [firstItem], nextCursor: "page-2" });
    }),
    http.post("*/api/requests", async ({ request }) => {
      submitted.push(createRequestBodySchema.parse(await request.json()));
      return HttpResponse.json(createRequestDetail(), { status: 201 });
    }),
  );
  writeRequestDraft(me.person.id, {
    recipientMode: recipient ? "other" : "me",
    recipient,
    items: [firstItem, laterItem].map(catalogItemToDraftItem),
    justification: "Access needed for the planned maintenance",
    updatedAt: Date.now(),
  });

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { catalogQueries, submitted };
}

it("keeps a second-page item in the request form", async () => {
  renderRequestStep("/requests/new");

  await screen.findByText(firstItem.name);
  expect(screen.queryAllByText(laterItem.name).map((item) => item.textContent)).toEqual([
    laterItem.name,
  ]);
});

it("submits a second-page item for the selected recipient", async () => {
  const recipient = createSecondPersonSummary();
  const { catalogQueries, submitted } = renderRequestStep("/requests/new/review", { recipient });

  await screen.findByText(firstItem.name);
  fireEvent.click(screen.getByRole("button", { name: "Send request" }));

  await waitFor(() => expect(submitted).toHaveLength(1));
  expect(submitted[0]?.items.map((item) => item.entitlementId)).toEqual([
    firstItem.id,
    laterItem.id,
  ]);
  expect(submitted[0]?.beneficiaryId).toBe(recipient.id);
  expect(catalogQueries).toEqual([
    { cursor: null, recipientId: String(recipient.id) },
    { cursor: "page-2", recipientId: String(recipient.id) },
  ]);
});

it("waits for a failed second page to be retried before allowing submission", async () => {
  const { catalogQueries } = renderRequestStep("/requests/new/review", { failNextPage: true });

  await screen.findByRole("button", { name: /^(Retry|Send request)$/ });
  expect(screen.queryByRole("button", { name: "Send request" })?.textContent).toBeUndefined();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));

  await screen.findByRole("button", { name: "Send request" });
  expect(catalogQueries.map(({ cursor }) => cursor)).toEqual([null, "page-2", "page-2"]);
});
