import type { MyGrant } from "@dopusk/contract";
import {
  createCatalogDetail,
  createMeResponse,
  createMyGrant,
  createRequestDetail,
  createRequestItemDetail,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  computeDaysLeft,
  isGrantEligibleForExtendButton,
  resolveExtensionBounds,
} from "../src/features/my-access/grantDates";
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

function renderMyAccess(initialPath = "/access") {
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

describe("@dopusk/web My access", () => {
  it("computes days left from serverTime and allows Extend button only for eligible expiring grants", () => {
    const serverMs = Date.parse("2026-11-27T12:40:00Z");
    const expiringGrant = createMyGrant({
      id: 101,
      expiresAt: "2026-12-06T00:00:00Z",
      canExtend: true,
    });
    const perpetualGrant = createMyGrant({
      id: 102,
      expiresAt: undefined,
      canExtend: false,
    });
    const pendingExtensionGrant = createMyGrant({
      id: 103,
      expiresAt: "2026-12-02T00:00:00Z",
      canExtend: true,
      pendingExtensionItemId: 505,
    });
    const farExpiryGrant = createMyGrant({
      id: 104,
      expiresAt: "2026-12-20T00:00:00Z",
      canExtend: true,
    });
    const pendingStatusGrant = createMyGrant({
      id: 105,
      status: "pending",
      expiresAt: "2026-12-02T00:00:00Z",
      canExtend: true,
    });
    const revokingStatusGrant = createMyGrant({
      id: 106,
      status: "revoking",
      expiresAt: "2026-12-02T00:00:00Z",
      canExtend: true,
    });
    const nonExtendableGrant = createMyGrant({
      id: 107,
      expiresAt: "2026-12-02T00:00:00Z",
      canExtend: false,
    });

    expect(computeDaysLeft("2026-12-06T00:00:00Z", serverMs)).toBe(9);
    expect(isGrantEligibleForExtendButton(expiringGrant, serverMs)).toBe(true);
    expect(isGrantEligibleForExtendButton(perpetualGrant, serverMs)).toBe(false);
    expect(isGrantEligibleForExtendButton(pendingExtensionGrant, serverMs)).toBe(false);
    expect(isGrantEligibleForExtendButton(farExpiryGrant, serverMs)).toBe(false);
    expect(isGrantEligibleForExtendButton(pendingStatusGrant, serverMs)).toBe(false);
    expect(isGrantEligibleForExtendButton(revokingStatusGrant, serverMs)).toBe(false);
    expect(isGrantEligibleForExtendButton(nonExtendableGrant, serverMs)).toBe(false);

    const longTermGrant = createMyGrant({
      id: 108,
      entitlement: {
        id: 19,
        code: "long-term-role",
        name: "Long-term Role",
        approvalClass: "standard",
        term: { perpetual: false, defaultDays: 120, maxDays: 365 },
      },
      expiresAt: "2026-12-02T00:00:00Z",
      canExtend: true,
    });
    const longBounds = resolveExtensionBounds([longTermGrant], serverMs);
    expect(longBounds.maxDays).toBe(365);
    expect(longBounds.defaultPreset).toBe("max");
  });

  it("blocks extension beyond maximum duration, submits valid extension -> Extension pending, and handles Give up -> given_up", async () => {
    const serverTime = "2026-11-27T12:40:00Z";
    let extendCalls = 0;
    let revokeBody: { giveUp?: boolean; comment?: string } | null = null;

    let activeItems: MyGrant[] = [
      createMyGrant({
        id: 101,
        entitlement: {
          id: 10,
          code: "grafana-admins",
          name: "Grafana Admin",
          approvalClass: "privileged",
          term: { perpetual: false, defaultDays: 30, maxDays: 90 },
        },
        system: createSystemSummaryRef({ code: "grafana", name: "Grafana", mark: 0 }),
        expiresAt: "2026-12-06T00:00:00Z",
        canExtend: true,
      }),
      createMyGrant({
        id: 102,
        entitlement: {
          id: 11,
          code: "grafana-editors",
          name: "Dashboard Editor",
          approvalClass: "standard",
          term: { perpetual: true },
        },
        system: createSystemSummaryRef({ code: "grafana", name: "Grafana", mark: 0 }),
        expiresAt: undefined,
        canExtend: false,
      }),
    ];

    let historyItems: MyGrant[] = [
      createMyGrant({
        id: 92,
        entitlement: {
          id: 21,
          code: "billing-readers",
          name: "Billing Reader",
          approvalClass: "standard",
          term: { perpetual: true },
        },
        status: "revoked",
        expiresAt: undefined,
        revokeReason: "manual",
        revokedAt: "2026-11-18T14:20:00Z",
        canExtend: false,
      }),
    ];

    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "user", owns: [] }))),
      http.get("*/api/grants/mine", ({ request }) => {
        const isHistory = new URL(request.url).searchParams.get("history") === "true";
        return HttpResponse.json({
          items: isHistory ? historyItems : activeItems,
          nextCursor: null,
          serverTime,
        });
      }),
      http.get("*/api/catalog/:id", ({ params }) =>
        HttpResponse.json(
          createCatalogDetail({
            id: Number(params.id),
            approvalsRequired: 2,
          }),
        ),
      ),
      http.post("*/api/grants/:id/extend", ({ params }) => {
        extendCalls += 1;
        const id = Number(params.id);
        activeItems = activeItems.map((g) =>
          g.id === id ? { ...g, pendingExtensionItemId: 510, pendingExtensionRequestId: 215 } : g,
        );
        return HttpResponse.json(
          createRequestDetail({
            id: 215,
            items: [createRequestItemDetail({ id: 510, kind: "extension", grantId: id })],
          }),
          { status: 201 },
        );
      }),
      http.post("*/api/grants/:id/revoke", async ({ params, request }) => {
        const id = Number(params.id);
        revokeBody = (await request.json()) as { giveUp?: boolean; comment?: string };
        const target = activeItems.find((g) => g.id === id);
        activeItems = activeItems.map((g) =>
          g.id === id ? { ...g, status: "revoking", canExtend: false } : g,
        );
        if (target) {
          historyItems = [
            {
              ...target,
              status: "revoked",
              revokeReason: revokeBody.giveUp ? "given_up" : "manual",
              revokedAt: serverTime,
              canExtend: false,
            },
            ...historyItems,
          ];
        }
        return HttpResponse.json({
          id,
          status: "revoking",
          revokeReason: revokeBody.giveUp ? "given_up" : "manual",
        });
      }),
    );

    renderMyAccess("/?extend=101");

    await waitFor(() => {
      expect(screen.getByText("Extend “Grafana Admin”?")).toBeDefined();
    });

    const dateInput = screen.getByLabelText("Duration: until date") as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: "2027-02-26" } });
    fireEvent.change(screen.getByLabelText("Justification"), {
      target: { value: "Need Grafana access for release monitoring" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Extend until/ }));

    await waitFor(() => {
      expect(screen.getByText("Expiry must be no later than 25 February 2027.")).toBeDefined();
    });
    expect(extendCalls).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "30 days" }));
    fireEvent.click(screen.getByRole("button", { name: /Extend until/ }));

    await waitFor(() => {
      expect(extendCalls).toBe(1);
      expect(screen.getByText("Extension pending")).toBeDefined();
      expect(screen.getByText("request #215")).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "More actions: Dashboard Editor" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Give up access" }));
    fireEvent.click(await screen.findByRole("button", { name: "Give up access" }));

    await waitFor(() => {
      expect(revokeBody).toEqual({ giveUp: true });
      expect(screen.getByText("Revoking")).toBeDefined();
    });

    fireEvent.click(screen.getByRole("tab", { name: /History/ }));

    await waitFor(() => {
      expect(screen.getByText("You gave it up")).toBeDefined();
      expect(screen.getByText("revoked manually")).toBeDefined();
    });
  });

  it("renders loading skeleton and block error state with Retry when grants.mine fails", async () => {
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "user", owns: [] }))),
      http.get("*/api/grants/mine", () =>
        HttpResponse.json({ code: "internal", message: "Internal error" }, { status: 500 }),
      ),
    );

    const { container } = renderMyAccess("/access");

    await waitFor(() => {
      expect(container.querySelector(".sk-rows")).not.toBeNull();
    });

    await waitFor(() => {
      expect(screen.getByText("Couldn’t load access")).toBeDefined();
      expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
    });
  });

  it("filters active access with a Show select in the toolbar and keeps it in the Filters drawer", async () => {
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "user", owns: [] }))),
      http.get("*/api/grants/mine", () =>
        HttpResponse.json({
          items: [createMyGrant({ id: 301 })],
          nextCursor: null,
          serverTime: "2026-11-27T12:40:00Z",
        }),
      ),
    );

    renderMyAccess("/access?filter=privileged");
    const toolbar = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(".panel-h.tools");
      if (!found) throw new Error("toolbar not rendered yet");
      return found;
    });

    expect(within(toolbar).getByRole("combobox", { name: /Show/ }).textContent).toContain(
      "Privileged",
    );
    expect(toolbar.querySelector(".pills")).toBeNull();
    expect(within(toolbar).getByRole("button", { name: /^Filters/ }).textContent).toBe(
      "Filters · 1",
    );

    fireEvent.click(within(toolbar).getByRole("button", { name: /^Filters/ }));
    const drawer = await screen.findByRole("dialog", { name: "Filters" });
    expect(within(drawer).getByLabelText("Show")).toBeTruthy();

    fireEvent.click(within(drawer).getByRole("button", { name: "Reset filters" }));
    await waitFor(() =>
      expect(
        within(toolbar).queryByRole("button", { name: "Reset filters", hidden: true }),
      ).toBeNull(),
    );
    expect(
      within(toolbar).getByRole("combobox", { name: /Show/, hidden: true }).textContent,
    ).toContain("All");
  });
});
