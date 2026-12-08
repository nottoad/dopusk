import {
  createMeResponse,
  createSetupCompletion,
  createSetupState,
} from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SnapshotData } from "../../src/features/snapshot/SnapshotData";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { browserMockHandlers } from "../../src/mocks/registry";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

// Hoisted above the imports: mock fixtures read the clock when their module loads.
vi.hoisted(() => {
  vi.setSystemTime(new Date("2027-03-01T12:00:00Z"));
});

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
});

afterAll(() => {
  mockServer.close();
  vi.useRealTimers();
});

function renderWithBrowserMocks(initialPath: string) {
  mockServer.use(
    ...browserMockHandlers,
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    http.get("*/api/admin/setup", () =>
      HttpResponse.json({ ...createSetupState({ openSteps: 0 }), ...createSetupCompletion() }),
    ),
  );

  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const router = createRouter({
    routeTree,
    history,
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });

  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <ToastProvider closeLabel="Close">
            <RouterProvider router={router} />
          </ToastProvider>
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

  return { ...rendered, router, queryClient };
}

describe("@dopusk/web dev mocks pagination and #45 table markup", () => {
  it("keeps catalog owners and duration visible and marks the main column", async () => {
    const { container } = renderWithBrowserMocks("/catalog");
    await screen.findByRole("link", { name: "Grafana Editor" });
    const row = container.querySelector("tbody tr:not(.grp-row)");
    const owners = row?.querySelector("td[data-label='Owners']");
    const duration = row?.querySelector("td[data-label='Duration']");
    expect(owners?.classList.contains("col-p-med")).toBe(false);
    expect(duration?.classList.contains("col-p-med")).toBe(false);
    expect(row?.querySelector("td.col-main")).not.toBeNull();
    expect(row?.querySelector("td[data-label='Holders']")).toBeNull();
  });
  it("keeps audit time visible and moves only the actor into compact metadata", async () => {
    const { container } = renderWithBrowserMocks("/audit");
    await waitFor(() =>
      expect(
        screen.queryByRole("columnheader", { name: "Time" }) ?? screen.queryByText("Nothing found"),
      ).not.toBeNull(),
    );
    expect(screen.queryByText("Nothing found")).toBeNull();
    const row = container.querySelector("tbody tr:not(.grp-row)");
    expect(row?.querySelector("td[data-label='Time']")?.classList.contains("col-p-med")).toBe(
      false,
    );
    expect(row?.querySelector("td[data-label='Actor']")?.classList.contains("col-p-med")).toBe(
      true,
    );
    const compact = row?.querySelector("td.col-main .tbl-meta-med");
    expect(compact?.textContent?.trim().length).toBeGreaterThan(0);
    const details = row?.querySelector("td[data-label='Details']")?.textContent?.trim();
    if (details) expect(compact?.textContent).not.toContain(details);
  });

  it("keeps drift weeks in the default metrics period", async () => {
    renderWithBrowserMocks("/admin/metrics");
    await screen.findAllByText("Request to grant");
    expect(screen.queryByText("Week of 01/03/2027: extra access")).not.toBeNull();
  });

  it("keeps decided approval comments with their decision", async () => {
    const { container } = renderWithBrowserMocks("/approvals?tab=decided");
    await screen.findByRole("columnheader", { name: "Decision" });
    expect(screen.queryByRole("columnheader", { name: "Comment" })).toBeNull();
    const comment = screen.getByText(
      "Use Maintainer role for CI variables instead of Group Admin.",
    );
    expect(comment.closest("td")?.getAttribute("data-label")).toBe("Decision");
    const row = container.querySelector("tbody tr:not(.grp-row)");
    expect(row?.querySelector("td.col-main .tbl-meta-med")).not.toBeNull();
    expect(row?.querySelector("td[data-label='Decision']")).not.toBeNull();
  });
  it("keeps role and sign-in in compact table metadata", async () => {
    const { container } = renderWithBrowserMocks("/admin/users");
    await screen.findByRole("columnheader", { name: "Last sign-in" });
    const primary = container.querySelector("tbody tr:not(.grp-row) td.col-main");
    expect(primary?.querySelector(".tbl-meta-low")?.textContent).toMatch(
      /Signed in|Never signed in/,
    );
    expect(primary?.querySelector(".tbl-meta-med")?.textContent).toMatch(/Admin|User/);
    expect(primary?.querySelector(".tbl-meta-med")?.textContent).toMatch(
      /Signed in|Never signed in/,
    );
  });
  it("offers approval as the primary action and rejection in the row menu", async () => {
    const { container } = renderWithBrowserMocks("/approvals");
    await screen.findByText("Grafana Editor");
    const cell = container.querySelector("td.act");
    expect(cell).not.toBeNull();
    if (!cell) throw new Error("Missing action cell");
    expect(within(cell as HTMLElement).getByRole("button", { name: "Approve" })).toBeDefined();
    expect(within(cell as HTMLElement).queryByRole("button", { name: "Reject" })).toBeNull();
    fireEvent.click(within(cell as HTMLElement).getByRole("button", { name: /More actions/ }));
    expect(screen.getByRole("menuitem", { name: "Reject" })).toBeDefined();
  });
  it("dev mock handlers return >50 rows and nextCursor across the 8 paginated lists", async () => {
    mockServer.use(...browserMockHandlers);

    const endpoints = [
      "/api/admin/users",
      "/api/admin/catalog",
      "/api/drift?open=true",
      "/api/drift?open=false",
      "/api/reconcile/runs",
      "/api/entitlements/10/holders",
      "/api/grants/mine?history=true",
      "/api/approvals",
      "/api/approvals/decided",
    ];

    for (const path of endpoints) {
      const res1 = await fetch(`http://localhost:3000${path}`);
      expect(res1.status).toBe(200);
      const page1 = (await res1.json()) as { items: unknown[]; nextCursor: string | null };
      expect(page1.items.length, `${path} page 1 length`).toBe(50);
      expect(page1.nextCursor, `${path} page 1 nextCursor`).not.toBeNull();

      const sep = path.includes("?") ? "&" : "?";
      const res2 = await fetch(
        `http://localhost:3000${path}${sep}cursor=${encodeURIComponent(page1.nextCursor ?? "")}`,
      );
      expect(res2.status).toBe(200);
      const page2 = (await res2.json()) as { items: unknown[]; nextCursor: string | null };
      expect(page2.items.length, `${path} page 2 length`).toBeGreaterThan(0);
    }
  });

  it("renders responsive data-label, cell-cut, priority classes, and removes md: in ApprovalsQueueTable", async () => {
    const { container } = renderWithBrowserMocks("/approvals");
    await screen.findByText("Grafana Editor");

    const scrollWrap = container.querySelector(".tbl-scroll");
    expect(scrollWrap).not.toBeNull();
    expect(container.querySelector(".cell-cut")).not.toBeNull();
    expect(container.querySelector("th.col-p-med")).not.toBeNull();
    expect(container.querySelector("th.col-p-low")).not.toBeNull();
    expect(container.querySelector("td[data-label='Duration']")).not.toBeNull();
    expect(container.querySelector("td[data-label='Approval']")).not.toBeNull();
    expect(container.querySelector("td.act[data-label]")).toBeNull();

    const html = container.innerHTML;
    expect(html).not.toMatch(/\bmd:/);
  });

  it("renders SnapshotData in one row with inline tertiary Refresh button", () => {
    const { container } = render(
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <SnapshotData snapshotAt="2026-11-27T12:40:00Z" onRefresh={() => {}} />
        </ThemeProvider>
      </I18nProvider>,
    );
    const root = container.querySelector(".dk")?.firstElementChild;
    expect(root?.className).toContain("row");
    expect(root?.className).toContain("items-center");
    expect(root?.className).toContain("flex-wrap");
    expect(screen.getByText(/Data as of/)).toBeDefined();
    const refreshBtn = screen.getByRole("button", { name: "Refresh" });
    expect(refreshBtn.className).toContain("btn");
    expect(refreshBtn.className).toContain("t");
    expect(refreshBtn.className).toContain("inline");
  });

  it("renders CatalogView without tbl-fixed and with data-label", async () => {
    const { container } = renderWithBrowserMocks("/catalog");
    await screen.findByText("Grafana Editor");

    const tbl = container.querySelector("table.tbl");
    expect(tbl).not.toBeNull();
    expect(tbl?.classList.contains("tbl-fixed")).toBe(false);
    expect(container.querySelector("td[data-label='Owners']")).not.toBeNull();
    expect(container.querySelector("td[data-label='Duration']")).not.toBeNull();
    expect(container.querySelector("td[data-label='Holders']")).toBeNull();
  });
});
