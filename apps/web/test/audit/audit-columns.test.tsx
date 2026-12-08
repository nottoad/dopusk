import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createAuditEvent, createMeResponse } from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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

describe("@dopusk/web audit object and details column classes", () => {
  it("assigns audit-table, audit-col-object, and audit-col-details in AuditView and tokens in audit-table.css", async () => {
    const css = readFileSync(
      resolve(__dirname, "../../../../packages/ui/src/styles/components/audit-table.css"),
      "utf8",
    );
    expect(css).toContain("var(--size-200)");
    expect(css).toContain("var(--size-240)");
    expect(css).toContain("@variant app-mobile");

    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/audit", () =>
        HttpResponse.json({
          items: [
            createAuditEvent({
              id: 1001,
              action: "grant.created",
              details: { entitlementId: 10, entitlementName: "Grafana Editor", personId: 5 },
            }),
          ],
          nextCursor: null,
        }),
      ),
    );

    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/audit?period=all"] }),
      context: { productName: "dopusk" },
    });

    const { container } = render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    await screen.findByText("Grafana Editor");

    const table = container.querySelector("table.tbl.audit-table");
    expect(table).not.toBeNull();
    expect(table?.querySelector("th.audit-col-object")).not.toBeNull();
    expect(table?.querySelector("td.audit-col-object")).not.toBeNull();
    expect(table?.querySelector("th.col-p-low.audit-col-details")).not.toBeNull();
    expect(table?.querySelector("td.col-p-low.audit-col-details")).not.toBeNull();
  });
});
