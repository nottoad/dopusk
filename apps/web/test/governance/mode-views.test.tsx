import {
  createAdminCatalogItem,
  createAdminEntitlementDetail,
  createAdminSettingsResponse,
  createAdminSystemSummary,
  createCatalogDetail,
  createDriftItem,
  createMeResponse,
  createPanelSystem,
  createReconcileRun,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { modeViews } from "../../src/features/governance/modeViews";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";
import { driftKeys } from "../../src/services";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
});
afterAll(() => mockServer.close());

const cases = modeViews.flatMap((entry) =>
  entry.views.flatMap((view) => ["direct", "pending"].map((result) => ({ entry, view, result }))),
);

it.each(cases)(
  "refreshes $view.component after $result mode response, including Retry",
  async ({ entry, view, result }) => {
    let resource = createAdminEntitlementDetail({
      id: 10,
      name: "Managed access",
      reconcileMode: "observe",
      effectiveMode: "observe",
      owners: [],
    });
    let panel = createPanelSystem({ id: 77, name: "Panel target", reconcileCeiling: "observe" });
    const config = createAdminSystemSummary({
      code: "configured-system",
      name: "Configured system",
    });
    let changed = false;
    let fail = false;
    let reads = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = async (target: boolean) => {
      if (changed && target) {
        reads += 1;
        await gate;
        return fail;
      }
      return false;
    };
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/admin/settings", () => HttpResponse.json(createAdminSettingsResponse())),
      http.get("*/api/admin/systems", () => HttpResponse.json({ items: [config] })),
      http.get("*/api/admin/entitlements/10", async () =>
        (await held(view.id === "catalogAdminForm" || view.id === "resourceEdit"))
          ? HttpResponse.json({}, { status: 500 })
          : HttpResponse.json(resource),
      ),
      http.get("*/api/catalog/10", async () =>
        (await held(view.id === "resourceCard"))
          ? HttpResponse.json({}, { status: 500 })
          : HttpResponse.json(
              createCatalogDetail({
                id: 10,
                name: resource.name,
                reconcileMode: resource.reconcileMode,
                effectiveMode: resource.effectiveMode,
              }),
            ),
      ),
      http.get("*/api/admin/catalog", async () =>
        (await held(view.id === "catalogAdminList"))
          ? HttpResponse.json({}, { status: 500 })
          : HttpResponse.json({
              items: [
                createAdminCatalogItem({
                  id: 10,
                  name: resource.name,
                  reconcileMode: resource.reconcileMode,
                  effectiveMode: resource.effectiveMode,
                }),
              ],
              nextCursor: null,
            }),
      ),
      http.get("*/api/drift", async () =>
        (await held(view.id === "driftList" || view.id === "resourceDrift"))
          ? HttpResponse.json({}, { status: 500 })
          : HttpResponse.json({
              items: [createDriftItem({ effectiveMode: resource.effectiveMode })],
              nextCursor: null,
            }),
      ),
      http.get("*/api/admin/panel-systems", async () =>
        (await held(view.id === "systemWizard" || view.id === "systemsList"))
          ? HttpResponse.json({}, { status: 500 })
          : HttpResponse.json({ items: [panel] }),
      ),
      http.patch("*/api/admin/entitlements/10", () => {
        resource = {
          ...resource,
          reconcileMode: "off",
          effectiveMode: "off",
          revision: resource.revision + 1,
        };
        changed = true;
        return result === "pending"
          ? HttpResponse.json({ status: "pending", requestId: 99 })
          : HttpResponse.json(resource);
      }),
      http.patch("*/api/admin/panel-systems/77", () => {
        panel = { ...panel, reconcileCeiling: "off" };
        changed = true;
        return result === "pending"
          ? HttpResponse.json({ status: "pending", requestId: 99 })
          : HttpResponse.json(panel);
      }),
    );

    const initialPaths: Record<string, string> = {
      catalogAdminForm: "/admin/catalog/10",
      resourceEdit: "/catalog/10?tab=edit",
      resourceCard: "/catalog/10?tab=edit",
      catalogAdminList: "/catalog?tab=manage",
      driftList: "/drift",
      resourceDrift: "/catalog/10?tab=drift",
      systemWizard: "/admin/systems?panel=77",
      systemsList: "/admin/systems",
    };
    const initialPath = initialPaths[view.id];
    if (!initialPath) throw new Error(`Missing route for inventory view ${view.id}`);
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [initialPath] }),
      context: { productName: "dopusk" },
    });
    const client = createQueryClient({ retry: false });
    render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    if (view.id === "catalogAdminList") await screen.findByRole("row", { name: /Managed access/ });
    else if (view.id === "driftList") await screen.findByText("Alex Miller");
    else if (view.id === "resourceDrift")
      await screen.findByText("Review the drift and resolve it manually.");
    else if (view.id === "systemsList") {
      await screen.findByText("Panel target");
      expect(screen.getByText("Configured system")).toBeDefined();
    } else if (view.id === "systemWizard") await screen.findByDisplayValue("Panel target");
    else if (
      view.id === "catalogAdminForm" ||
      view.id === "resourceEdit" ||
      view.id === "resourceCard"
    )
      await screen.findByDisplayValue("Managed access");
    else throw new Error("Missing initial assertion for inventory view");

    if (view.id === "catalogAdminList" || view.id === "driftList")
      router.history.push("/admin/catalog/10");
    if (view.id === "resourceDrift") router.history.push("/catalog/10?tab=edit");
    if (view.id === "systemsList") router.history.push("/admin/systems?panel=77");
    if (entry.subject === "system") {
      await screen.findByDisplayValue("Panel target");
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    } else {
      await screen.findByDisplayValue("Managed access");
    }
    fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(changed).toBe(true));
    if (view.kind === "list") router.history.back();
    await waitFor(() => expect(reads).toBeGreaterThan(0));
    if (view.kind === "list") {
      await waitFor(() =>
        expect(
          screen.getAllByRole("status").some((node) => node.textContent?.includes("Loading")),
        ).toBe(true),
      );
    } else {
      await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).not.toBeNull());
    }
    if (view.id === "systemsList") expect(screen.getByText("Configured system")).toBeDefined();
    fail = true;
    release();
    const retry = (await screen.findAllByRole("button", { name: "Retry" }))[0];
    if (!retry) throw new Error("Missing Retry");
    if (view.id === "systemsList") expect(screen.getByText("Configured system")).toBeDefined();
    fail = false;
    fireEvent.click(retry);

    if (view.id === "catalogAdminForm" || view.id === "resourceEdit") {
      await screen.findByDisplayValue("Managed access");
      expect(screen.getAllByText("Off").length).toBeGreaterThan(0);
    } else if (view.id === "resourceCard") {
      await screen.findByDisplayValue("Managed access");
      expect(screen.queryByText("Observe")).toBeNull();
    } else if (view.id === "catalogAdminList") {
      await waitFor(() =>
        expect(
          within(screen.getByRole("row", { name: /Managed access/ })).getByText("Off"),
        ).toBeDefined(),
      );
    } else if (view.id === "driftList") {
      await screen.findByText("Off");
    } else if (view.id === "resourceDrift") {
      await waitFor(() =>
        expect(screen.queryByText("Review the drift and resolve it manually.")).toBeNull(),
      );
    } else if (view.id === "systemWizard") {
      await screen.findByLabelText("Groups");
      expect(
        within(screen.getByRole("group", { name: "Mode ceiling" })).getByText("Off"),
      ).toBeDefined();
    } else if (view.id === "systemsList") {
      await waitFor(() =>
        expect(
          within(screen.getByRole("row", { name: /Panel target/ })).getByText("Off"),
        ).toBeDefined(),
      );
      expect(screen.getByText("Configured system")).toBeDefined();
    } else throw new Error("Missing final assertion for inventory view");
  },
);

const paginatedCases = modeViews.flatMap((entry) =>
  entry.views.flatMap((view) =>
    "paginated" in view && view.paginated
      ? ["direct", "pending"].map((result) => ({ view, result }))
      : [],
  ),
);

it.each(paginatedCases)(
  "keeps the first page refresh for $view.component during Show more after $result",
  async ({ view, result }) => {
    let resource = createAdminEntitlementDetail({
      id: 10,
      name: "Managed access",
      reconcileMode: "observe",
      effectiveMode: "observe",
      owners: [],
    });
    let changed = false;
    let approved = false;
    let firstPageReads = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const list = async (request: Request, kind: "catalog" | "drift") => {
      const cursor = new URL(request.url).searchParams.get("cursor");
      if (changed && !cursor) {
        firstPageReads += 1;
        await gate;
      }
      const mode = approved ? "off" : "observe";
      return HttpResponse.json({
        items: cursor
          ? []
          : kind === "catalog"
            ? [
                createAdminCatalogItem({
                  id: 10,
                  name: resource.name,
                  reconcileMode: mode,
                  effectiveMode: mode,
                }),
              ]
            : [createDriftItem({ effectiveMode: mode })],
        nextCursor: cursor ? null : "next",
      });
    };
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/admin/settings", () => HttpResponse.json(createAdminSettingsResponse())),
      http.get("*/api/admin/entitlements/10", () => HttpResponse.json(resource)),
      http.get("*/api/admin/catalog", ({ request }) => list(request, "catalog")),
      http.get("*/api/drift", ({ request }) => list(request, "drift")),
      http.patch("*/api/admin/entitlements/10", () => {
        changed = true;
        if (result === "direct") {
          approved = true;
          resource = {
            ...resource,
            reconcileMode: "off",
            effectiveMode: "off",
            revision: resource.revision + 1,
          };
          return HttpResponse.json(resource);
        }
        return HttpResponse.json({ status: "pending", requestId: 99 });
      }),
      http.post("*/api/admin/governance/99/approve", ({ request }) => {
        if (request.headers.get("x-test-actor") !== "second-admin") {
          return HttpResponse.json({}, { status: 403 });
        }
        approved = true;
        return HttpResponse.json({});
      }),
    );
    const path = view.id === "catalogAdminList" ? "/catalog?tab=manage" : "/drift";
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [path] }),
      context: { productName: "dopusk" },
    });
    const client = createQueryClient({ retry: false });
    render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    await screen.findByRole("button", { name: "Show more" });
    router.history.push("/admin/catalog/10");
    await screen.findByDisplayValue("Managed access");
    fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(changed).toBe(true));
    router.history.back();
    await waitFor(() => expect(firstPageReads).toBeGreaterThan(0));
    expect(
      screen.getAllByRole("status").some((node) => node.textContent?.includes("Loading")),
    ).toBe(true);
    if (result === "pending") {
      const response = await fetch("/api/admin/governance/99/approve", {
        method: "POST",
        headers: { "x-test-actor": "second-admin" },
      });
      expect(response.status).toBe(200);
    }
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(
      screen.getAllByRole("status").some((node) => node.textContent?.includes("Loading")),
    ).toBe(true);
    release();
    if (view.id === "catalogAdminList") {
      await waitFor(() =>
        expect(
          within(screen.getByRole("row", { name: /Managed access/ })).getByText("Off"),
        ).toBeDefined(),
      );
    } else {
      await screen.findByText("Off");
    }
  },
);

it("shows background refresh on the Runs table", async () => {
  let reads = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    http.get("*/api/reconcile/runs", async () => {
      reads += 1;
      if (reads > 1) await gate;
      return HttpResponse.json({
        items: [createReconcileRun({ system: createSystemSummaryRef({ name: "History system" }) })],
        nextCursor: null,
      });
    }),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/drift?tab=runs"] }),
    context: { productName: "dopusk" },
  });
  const client = createQueryClient({ retry: false });
  render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  await screen.findByText("History system");
  void client.invalidateQueries({ queryKey: driftKeys.runs() });
  await waitFor(() => expect(reads).toBeGreaterThan(1));
  expect(screen.getByText("History system")).toBeDefined();
  await waitFor(() =>
    expect(
      screen.getAllByRole("status").some((node) => node.textContent?.includes("Loading")),
    ).toBe(true),
  );
  release();
});
