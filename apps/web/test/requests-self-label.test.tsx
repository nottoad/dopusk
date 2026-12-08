import type { RequestDetail, RequestListItem } from "@dopusk/contract";
import {
  createApprovalQueueItem,
  createApprovalsListResponse,
  createMeResponse,
  createPersonSummary,
  createRequestDetail,
  createRequestListItem,
  createSecondPersonSummary,
} from "@dopusk/contract/testing";
import { ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { formatRequestParticipants } from "../src/features/requests/requestFormatters";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterAll(() => mockServer.close());

function renderApp(path: string, locale: "en" | "ru") {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { productName: "dopusk" },
  });

  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale={locale}>
        <ToastProvider closeLabel="Close">
          <RouterProvider router={router} />
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe("self-request recipient formatting", () => {
  it("omits '(for themselves)' in All requests while preserving arrows and Sent placeholder", async () => {
    const me = createMeResponse({ locale: "ru" });
    const author = createPersonSummary({ fullName: "Алексей Петров", login: "apetrov" });
    const recipient = createSecondPersonSummary({ fullName: "Елена Соколова", login: "esokolova" });

    const items: RequestListItem[] = [
      createRequestListItem({ id: 401, author, beneficiary: author }),
      createRequestListItem({ id: 402, author, beneficiary: recipient }),
    ];

    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(me)),
      http.get("*/api/requests", () => HttpResponse.json({ items, nextCursor: null })),
    );

    renderApp("/requests?tab=all", "ru");
    const table = await screen.findByRole("table");
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("Алексей Петров");
    expect(rows[0]?.textContent).not.toContain("для себя");
    expect(rows[1]?.textContent).toContain("Алексей Петров");
    expect(rows[1]?.textContent).toContain("→");
    expect(rows[1]?.textContent).toContain("Елена Соколова");

    cleanup();
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(me)),
      http.get("*/api/requests", () => HttpResponse.json({ items: [items[0]], nextCursor: null })),
    );
    renderApp("/requests?tab=sent", "ru");
    const sentTable = await screen.findByRole("table");
    expect(sentTable.textContent).toContain("для себя");
  });

  it("omits redundant self text in request detail header, activity formatter, and approvals queue", async () => {
    const me = createMeResponse({ role: "admin", locale: "ru" });
    const author = createSecondPersonSummary({ fullName: "Елена Соколова", login: "esokolova" });
    const recipient = createPersonSummary({ id: 99, fullName: "Дмитрий Орлов", login: "dorlov" });

    expect(formatRequestParticipants(author, author).text).toBe("Елена Соколова");
    expect(formatRequestParticipants(author, recipient).text).toBe(
      "Елена Соколова → Дмитрий Орлов",
    );

    const detail: RequestDetail = createRequestDetail({
      id: 403,
      author,
      beneficiary: author,
    });
    const queueItem = createApprovalQueueItem({
      itemId: 505,
      requestId: 404,
      author,
      beneficiary: author,
    });

    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(me)),
      http.get("*/api/requests/:id", () => HttpResponse.json(detail)),
      http.get("*/api/approvals", () =>
        HttpResponse.json(createApprovalsListResponse({ items: [queueItem] })),
      ),
    );

    renderApp("/requests/403", "ru");
    await screen.findByRole("heading", { name: "Позиции" });
    expect(screen.queryByText(/запросил для себя/)).toBeNull();

    cleanup();
    renderApp("/approvals", "ru");
    const approvalsTable = await screen.findByRole("table");
    expect(approvalsTable.textContent).toContain("Елена Соколова");
    expect(approvalsTable.textContent).not.toContain("запросил для себя");
  });
});
