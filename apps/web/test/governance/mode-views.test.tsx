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

const results = ["direct", "pending"] as const;
type Result = (typeof results)[number];
type Subject = (typeof modeViews)[number]["subject"];

function renderRoute(path: string) {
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
  return { router, client };
}

// A mode change answered with `result`; a pending one is decided by a second administrator before
// any later read is answered. Reads of the `target` endpoint requested after the change wait at the
// gate while `hold` is set and answer 500 while `fail` is set.
function stubModeChange(result: Result, target: string) {
  let resource = createAdminEntitlementDetail({
    id: 10,
    name: "Managed access",
    reconcileMode: "observe",
    effectiveMode: "observe",
    owners: [],
  });
  let panel = createPanelSystem({ id: 77, name: "Panel target", reconcileCeiling: "observe" });
  let apply = () => {};
  let decide = () => {};
  const state = { changed: false, fail: false, hold: true, reads: 0, cursorReads: 0 };
  const decision = new Promise<void>((resolve) => {
    decide = resolve;
  });
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = async (endpoint: string) => {
    if (!state.changed) return undefined;
    if (result === "pending") await decision;
    if (endpoint !== target) return undefined;
    state.reads += 1;
    if (state.hold) await gate;
    return state.fail ? HttpResponse.json({}, { status: 500 }) : undefined;
  };
  const pending = () => HttpResponse.json({ status: "pending", requestId: 99 });
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    http.get("*/api/admin/settings", () => HttpResponse.json(createAdminSettingsResponse())),
    http.get("*/api/admin/systems", () =>
      HttpResponse.json({
        items: [createAdminSystemSummary({ code: "configured-system", name: "Configured system" })],
      }),
    ),
    http.get(
      "*/api/admin/entitlements/10",
      async () => (await read("adminDetail")) ?? HttpResponse.json(resource),
    ),
    http.get(
      "*/api/catalog/10",
      async () =>
        (await read("catalogDetail")) ??
        HttpResponse.json(
          createCatalogDetail({
            id: 10,
            name: resource.name,
            reconcileMode: resource.reconcileMode,
            effectiveMode: resource.effectiveMode,
          }),
        ),
    ),
    http.get(
      "*/api/admin/catalog",
      async () =>
        (await read("adminCatalog")) ??
        HttpResponse.json({
          items: [
            createAdminCatalogItem({
              id: 10,
              name: resource.name,
              reconcileMode: resource.reconcileMode,
              effectiveMode: resource.effectiveMode,
            }),
          ],
          nextCursor: "next",
        }),
    ),
    http.get("*/api/drift", async ({ request }) => {
      if (new URL(request.url).searchParams.get("cursor")) {
        state.cursorReads += 1;
        await gate;
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      return (
        (await read("drift")) ??
        HttpResponse.json({
          items: [createDriftItem({ effectiveMode: resource.effectiveMode })],
          nextCursor: "next",
        })
      );
    }),
    http.get(
      "*/api/admin/panel-systems",
      async () => (await read("panelSystems")) ?? HttpResponse.json({ items: [panel] }),
    ),
    http.patch("*/api/admin/entitlements/10", () => {
      state.changed = true;
      apply = () => {
        resource = { ...resource, reconcileMode: "off", effectiveMode: "off" };
      };
      if (result !== "direct") return pending();
      apply();
      return HttpResponse.json(resource);
    }),
    http.patch("*/api/admin/panel-systems/77", () => {
      state.changed = true;
      apply = () => {
        panel = { ...panel, reconcileCeiling: "off" };
      };
      if (result !== "direct") return pending();
      apply();
      return HttpResponse.json(panel);
    }),
    http.post("*/api/admin/governance/99/approve", ({ request }) => {
      if (request.headers.get("x-test-actor") !== "second-admin") {
        return HttpResponse.json({}, { status: 403 });
      }
      apply();
      decide();
      return HttpResponse.json({});
    }),
  );
  const approve = async () => {
    const response = await fetch("/api/admin/governance/99/approve", {
      method: "POST",
      headers: { "x-test-actor": "second-admin" },
    });
    expect(response.status).toBe(200);
  };
  return { state, release, approve };
}

async function changeMode(
  router: ReturnType<typeof renderRoute>["router"],
  editor: string,
  subject: Subject,
) {
  router.history.push(editor);
  await screen.findByDisplayValue(subject === "system" ? "Panel target" : "Managed access");
  if (subject === "system") fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
  const dialog = screen.getByRole("dialog", { name: "Change mode" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
}

// What one inventory view looks like with its current value, without any value, and with the new one.
// `region` is the element that holds the list, so that a skeleton elsewhere on the page does not pass.
interface Page {
  path: string;
  editor: string;
  read: string;
  tab?: string;
  region?: () => HTMLElement;
  indicator?: boolean;
  shown: () => Promise<void>;
  bare: () => void;
  fresh: () => Promise<void>;
}

const driftRow = /Alex Miller/;
const showMore = () => screen.queryByRole("button", { name: "Show more" });
const noRow = (name: RegExp) => expect(screen.queryByRole("row", { name })).toBeNull();
const modeInRow = async (name: RegExp, mode: string) => {
  expect(within(await screen.findByRole("row", { name })).getByText(mode)).toBeDefined();
};
const showForm = async () => {
  await screen.findByDisplayValue("Managed access");
};
const panelOf = (anchor: HTMLElement) => anchor.closest("section.panel") as HTMLElement;
const driftRegion = () =>
  panelOf(screen.getByRole("searchbox", { name: "Search drift items and runs" }));

const resourceForm = (path: string): Page => ({
  path,
  editor: path,
  read: "adminDetail",
  shown: showForm,
  bare: () => expect(screen.queryByDisplayValue("Managed access")).toBeNull(),
  fresh: async () => {
    await showForm();
    expect(screen.getAllByText("Off").length).toBeGreaterThan(0);
  },
});

const driftPage = (tab: "drift" | "closed"): Page => ({
  path: tab === "closed" ? "/drift?tab=closed" : "/drift",
  tab: tab === "closed" ? " (Closed tab)" : "",
  editor: "/admin/catalog/10",
  read: "drift",
  region: driftRegion,
  shown: () => modeInRow(driftRow, "Observe"),
  bare: () => noRow(driftRow),
  fresh: () => modeInRow(driftRow, "Off"),
});

const pages: Record<string, readonly Page[]> = {
  catalogAdminForm: [resourceForm("/admin/catalog/10")],
  resourceEdit: [resourceForm("/catalog/10?tab=edit")],
  resourceCard: [
    {
      path: "/catalog/10?tab=edit",
      editor: "/catalog/10?tab=edit",
      read: "catalogDetail",
      shown: showForm,
      bare: () => expect(screen.queryByText("Observe")).toBeNull(),
      fresh: async () => {
        await showForm();
        expect(screen.queryByText("Observe")).toBeNull();
      },
    },
  ],
  catalogAdminList: [
    {
      path: "/catalog?tab=manage",
      editor: "/admin/catalog/10",
      read: "adminCatalog",
      region: () => panelOf(screen.getByLabelText("Group by")),
      shown: () => modeInRow(/Managed access/, "Observe"),
      bare: () => noRow(/Managed access/),
      fresh: () => modeInRow(/Managed access/, "Off"),
    },
  ],
  driftList: [driftPage("drift"), driftPage("closed")],
  resourceDrift: [
    {
      path: "/catalog/10?tab=drift",
      editor: "/catalog/10?tab=edit",
      read: "drift",
      region: () => panelOf(screen.getByRole("heading", { name: "Open drift" })),
      shown: () =>
        screen.findByText("Review the drift and resolve it manually.").then(() => undefined),
      bare: () => {
        noRow(driftRow);
        expect(screen.queryByText("Review the drift and resolve it manually.")).toBeNull();
      },
      fresh: async () => {
        await screen.findByRole("row", { name: driftRow });
        expect(screen.queryByText("Review the drift and resolve it manually.")).toBeNull();
      },
    },
  ],
  systemWizard: [
    {
      path: "/admin/systems?panel=77",
      editor: "/admin/systems?panel=77",
      read: "panelSystems",
      shown: () => screen.findByDisplayValue("Panel target").then(() => undefined),
      bare: () => expect(screen.queryByDisplayValue("Panel target")).toBeNull(),
      fresh: async () => {
        await screen.findByLabelText("Groups");
        expect(
          within(screen.getByRole("group", { name: "Mode ceiling" })).getByText("Off"),
        ).toBeDefined();
      },
    },
  ],
  systemsList: [
    {
      path: "/admin/systems",
      editor: "/admin/systems?panel=77",
      read: "panelSystems",
      indicator: true,
      shown: async () => {
        await screen.findByText("Panel target");
        expect(screen.getByText("Configured system")).toBeDefined();
      },
      bare: () => {
        noRow(/Panel target/);
        expect(screen.getByText("Configured system")).toBeDefined();
      },
      fresh: async () => {
        await modeInRow(/Panel target/, "Off");
        expect(screen.getByText("Configured system")).toBeDefined();
      },
    },
  ],
};

function expectReading(page: Page) {
  if (page.indicator) {
    expect(
      screen.getAllByRole("status").some((node) => node.textContent?.includes("Loading")),
    ).toBe(true);
  } else {
    const scope: ParentNode = page.region?.() ?? document;
    expect(scope.querySelector(".sk-rows[aria-busy='true']")).not.toBeNull();
  }
}

function expectNothingStale(page: Page, paginated: boolean) {
  page.bare();
  if (paginated) expect(showMore()).toBeNull();
}

const outcomes = ["held read", "500 then Retry", "revisit"] as const;

const cases = modeViews.flatMap((entry) =>
  entry.views.flatMap((view) => {
    const views = pages[view.id];
    if (!views) throw new Error(`Missing pages for inventory view ${view.id}`);
    return views.flatMap((page) =>
      results.flatMap((result) =>
        outcomes.map((outcome) => ({
          subject: entry.subject,
          kind: view.kind,
          paginated: "paginated" in view && view.paginated,
          name: `${view.id}${page.tab ?? ""}`,
          page,
          result,
          outcome,
        })),
      ),
    );
  }),
);

it.each(cases)(
  "redraws $name from a fresh read after a $result mode response ($outcome)",
  async ({ subject, kind, paginated, page, result, outcome }) => {
    const { state, release, approve } = stubModeChange(result, page.read);
    const { router } = renderRoute(page.path);
    await page.shown();
    if (paginated) await screen.findByRole("button", { name: "Show more" });
    if (outcome === "500 then Retry") state.fail = true;
    if (outcome === "revisit") state.hold = false;

    await changeMode(router, page.editor, subject);
    await waitFor(() => expect(state.changed).toBe(true));
    if (result === "pending") await approve();
    if (kind === "list") router.history.back();

    if (outcome !== "revisit") {
      await waitFor(() => expect(state.reads).toBeGreaterThan(0));
      await waitFor(() => {
        expectNothingStale(page, paginated);
        expectReading(page);
      });
      release();
    }
    if (outcome === "500 then Retry") {
      const retry = (await screen.findAllByRole("button", { name: "Retry" }))[0];
      if (!retry) throw new Error("Missing Retry");
      expectNothingStale(page, paginated);
      state.fail = false;
      fireEvent.click(retry);
    }
    await page.fresh();
    if (paginated) expect(showMore()).not.toBeNull();
    if (outcome === "revisit" && kind === "list") {
      router.history.push(page.editor);
      await screen.findByDisplayValue(subject === "system" ? "Panel target" : "Managed access");
      router.history.back();
      await page.fresh();
      if (paginated) expect(showMore()).not.toBeNull();
    }
  },
);

const searchPaths = [
  { page: driftPage("drift"), label: "Open" },
  { page: driftPage("closed"), label: "Closed" },
];

it.each(
  searchPaths.flatMap(({ page, label }) => results.map((result) => ({ page, label, result }))),
)(
  "keeps the read error on the $label drift tab while searching after a $result mode response",
  async ({ page, result }) => {
    const { state, approve } = stubModeChange(result, "drift");
    const { router } = renderRoute(page.path);
    await page.shown();
    await screen.findByRole("button", { name: "Show more" });
    state.fail = true;
    state.hold = false;
    await changeMode(router, page.editor, "resource");
    await waitFor(() => expect(state.changed).toBe(true));
    if (result === "pending") await approve();
    router.history.back();
    const retry = (await screen.findAllByRole("button", { name: "Retry" }))[0];
    if (!retry) throw new Error("Missing Retry");
    expectNothingStale(page, true);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search drift items and runs" }), {
      target: { value: "a" },
    });
    await screen.findByRole("button", { name: "Reset filters" });
    expect(screen.getAllByRole("button", { name: "Retry" }).length).toBeGreaterThan(0);
    expectNothingStale(page, true);
    expect(state.cursorReads).toBe(0);

    state.fail = false;
    fireEvent.click(retry);
    await page.fresh();
  },
);

it.each(
  searchPaths.flatMap(({ page, label }) => results.map((result) => ({ page, label, result }))),
)(
  "redraws the $label drift tab left during its search load after a $result mode response",
  async ({ page, result }) => {
    const { state, release, approve } = stubModeChange(result, "drift");
    const { router } = renderRoute(`${page.path}${page.path.includes("?") ? "&" : "?"}q=a`);
    await page.shown();
    await waitFor(() => expect(state.cursorReads).toBe(1));
    state.fail = true;
    await changeMode(router, page.editor, "resource");
    await waitFor(() => expect(state.changed).toBe(true));
    if (result === "pending") await approve();
    router.history.back();

    await waitFor(() => expect(state.reads).toBeGreaterThan(0));
    await waitFor(() => {
      expectNothingStale(page, true);
      expectReading(page);
    });
    release();
    const retry = (await screen.findAllByRole("button", { name: "Retry" }))[0];
    if (!retry) throw new Error("Missing Retry");
    expectNothingStale(page, true);
    expect(state.cursorReads).toBe(1);

    state.fail = false;
    fireEvent.click(retry);
    await page.fresh();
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
  const { client } = renderRoute("/drift?tab=runs");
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
