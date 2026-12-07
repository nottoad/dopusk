import { type CreateRequestBody, createRequestBodySchema } from "@dopusk/contract";
import {
  createCatalogItem,
  createEffectiveSettings,
  createMeResponse,
  createRequestDetail,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  addDaysLocal,
  catalogItemToDraftItem,
  toLocalIsoDate,
  writeRequestDraft,
} from "../src/features/catalog/draftStore";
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

function setupStep2Scenario() {
  const me = createMeResponse();
  const catalogItem = createCatalogItem({
    id: 10,
    name: "Grafana Editor",
    code: "grafana-editors",
    term: { perpetual: false, defaultDays: 90, maxDays: 180 },
    approvalClass: "standard",
    levels: ["guest", "reporter", "developer", "maintainer"],
    defaultLevel: "developer",
  });
  const settings = createEffectiveSettings({
    justificationRequired: { standard: true, privileged: true },
  });

  const submitted: CreateRequestBody[] = [];
  mockServer.use(
    http.post("*/api/requests", async ({ request }) => {
      submitted.push(createRequestBodySchema.parse(await request.json()));
      return HttpResponse.json(createRequestDetail(), { status: 201 });
    }),
    http.get("*/api/me", () => HttpResponse.json(me)),
    http.get("*/api/settings/effective", () => HttpResponse.json(settings)),
    http.get("*/api/catalog", () =>
      HttpResponse.json({
        items: [catalogItem],
        total: 1,
        nextCursor: null,
        snapshotAt: "2026-11-29T10:00:00Z",
        snapshotStale: false,
      }),
    ),
  );

  writeRequestDraft(me.person.id, {
    recipientMode: "me",
    recipient: null,
    items: [catalogItemToDraftItem(catalogItem)],
    justification: "Valid justification for dashboard access",
    updatedAt: Date.now(),
  });

  const history = createMemoryHistory({ initialEntries: ["/requests/new"] });
  const router = createRouter({
    routeTree,
    history,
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

  return { history, submitted };
}

describe("RequestStep2View duration recovery", () => {
  it("proceeds to review after fixing an invalid date via the 90 days pill", async () => {
    const { history, submitted } = setupStep2Scenario();

    await screen.findByText("Grafana Editor");
    expect(screen.getByRole("button", { name: "Developer" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.queryByRole("button", { name: "Owner" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reporter" }));
    fireEvent.click(screen.getByRole("button", { name: "Until date" }));

    const dateInput = await screen.findByLabelText("Until date");
    const invalidDate = toLocalIsoDate(addDaysLocal(new Date(), 365));
    fireEvent.change(dateInput, { target: { value: invalidDate } });

    fireEvent.click(screen.getByRole("button", { name: "Review request" }));

    await screen.findByRole("alert");
    expect(history.location.pathname).toBe("/requests/new");

    fireEvent.click(screen.getByRole("button", { name: "90 days" }));
    fireEvent.click(screen.getByRole("button", { name: "Review request" }));

    await waitFor(() => {
      expect(history.location.pathname).toBe("/requests/new/review");
    });
    expect(await screen.findByText("Level Reporter")).toBeDefined();
    fireEvent.click(await screen.findByRole("button", { name: "Send request" }));
    await waitFor(() => expect(submitted[0]?.items[0]?.level).toBe("reporter"));
  });

  it("proceeds to review after fixing an invalid date with a valid date", async () => {
    const { history } = setupStep2Scenario();

    await screen.findByText("Grafana Editor");
    fireEvent.click(screen.getByRole("button", { name: "Until date" }));

    const dateInput = await screen.findByLabelText("Until date");
    const invalidDate = toLocalIsoDate(addDaysLocal(new Date(), 365));
    fireEvent.change(dateInput, { target: { value: invalidDate } });

    fireEvent.click(screen.getByRole("button", { name: "Review request" }));

    await screen.findByRole("alert");
    expect(history.location.pathname).toBe("/requests/new");

    const validDate = toLocalIsoDate(addDaysLocal(new Date(), 30));
    fireEvent.change(dateInput, { target: { value: validDate } });
    fireEvent.click(screen.getByRole("button", { name: "Review request" }));

    await waitFor(() => {
      expect(history.location.pathname).toBe("/requests/new/review");
    });
    await screen.findByRole("button", { name: "Send request" });
  });
});
