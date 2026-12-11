import {
  createAdminCatalogItem,
  createAdminEntitlementDetail,
  createAdminSettingsResponse,
  createAdminSystemSummary,
  createCatalogDetail,
  createDriftItem,
  createMeResponse,
  createPanelSystem,
  createPersonSummary,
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

// The signed-in administrator is the second one, so the queue lets them approve a request.
const me = () =>
  createMeResponse({
    role: "admin",
    adminCount: 2,
    person: createPersonSummary({ id: 2, fullName: "Second Admin" }),
  });

// A mode change of the `subject` answered by the dialog with `result`; the queue holds one request
// of the `queued` kind. Once `armed`, reads of the `target` endpoint wait at the gate while `hold`
// is set and answer 500 while `fail` is set. Every entrance changes the mode the same way; the
// server's member import switches off to observe.
function stubModeChange(
  result: "direct" | "pending",
  subject: Subject,
  target: string,
  queued: "mode" | "import" = "mode",
) {
  let resource = createAdminEntitlementDetail({
    id: 10,
    name: "Managed access",
    reconcileMode: "observe",
    effectiveMode: "observe",
    owners: [],
  });
  let panel = createPanelSystem({ id: 77, name: "Panel target", reconcileCeiling: "observe" });
  const apply = () => {
    resource = { ...resource, reconcileMode: "off", effectiveMode: "off" };
    panel = { ...panel, reconcileCeiling: "off" };
  };
  let decide = () => {};
  const state = {
    changed: false,
    armed: false,
    fail: false,
    hold: true,
    reads: 0,
    cursorReads: 0,
  };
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
    if (!state.armed || endpoint !== target) return undefined;
    state.reads += 1;
    if (state.hold) await gate;
    return state.fail ? HttpResponse.json({}, { status: 500 }) : undefined;
  };
  const queuedRequest = {
    id: 99,
    status: "pending",
    containsOwnAccount: false,
    initiatedBy: 1,
    initiatorName: "First Admin",
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    createdAt: "2026-12-11T00:00:00.000Z",
    ...(queued === "import"
      ? {
          kind: "member_import",
          entitlementId: null,
          systemId: null,
          previousMode: null,
          targetMode: null,
          summary: {
            system: "gitlab",
            systemName: "GitLab",
            entitlementIds: [10],
            entitlements: [{ id: 10, name: "Managed access", code: "managed-access" }],
            memberCount: 4,
          },
        }
      : subject === "system"
        ? {
            kind: "system_ceiling",
            entitlementId: null,
            systemId: 77,
            previousMode: "observe",
            targetMode: "off",
            summary: { code: "gitlab-panel", name: "Panel target" },
          }
        : {
            kind: "reconcile_mode",
            entitlementId: 10,
            systemId: null,
            previousMode: "observe",
            targetMode: "off",
            summary: {
              name: "Managed access",
              code: "managed-access",
              system: "identity",
              externalRef: null,
            },
          }),
  };
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(me())),
    http.get("*/api/admin/settings", () => HttpResponse.json(createAdminSettingsResponse())),
    http.get("*/api/admin/systems", () =>
      HttpResponse.json({
        items: [
          createAdminSystemSummary({ code: "configured-system", name: "Configured system" }),
          createAdminSystemSummary({ code: "gitlab", name: "GitLab", type: "gitlab" }),
        ],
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
    http.get("*/api/drift", async ({ request: req }) => {
      if (new URL(req.url).searchParams.get("cursor")) {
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
      if (result !== "direct") return HttpResponse.json({ status: "pending", requestId: 99 });
      apply();
      return HttpResponse.json(resource);
    }),
    http.patch("*/api/admin/panel-systems/77", () => {
      state.changed = true;
      if (result !== "direct") return HttpResponse.json({ status: "pending", requestId: 99 });
      apply();
      return HttpResponse.json(panel);
    }),
    http.get("*/api/admin/governance", () =>
      HttpResponse.json({ requests: state.changed ? [] : [queuedRequest] }),
    ),
    http.post("*/api/admin/governance/99/approve", ({ request: req }) => {
      // A direct call names its actor; the panel approves as the signed-in administrator.
      const actor = req.headers.get("x-test-actor");
      if (actor !== null && actor !== "second-admin") return HttpResponse.json({}, { status: 403 });
      apply();
      decide();
      state.changed = true;
      return HttpResponse.json({});
    }),
    http.get("*/api/admin/catalog/import/members/preview", () =>
      HttpResponse.json({
        snapshotAt: "2026-12-01T10:00:00.000Z",
        snapshotMissing: false,
        grants: [
          { entitlementId: 10, entitlementName: "Managed access", count: 4, perpetual: true },
        ],
        orphans: [],
        termRange: { perpetualCount: 1 },
      }),
    ),
    http.post("*/api/admin/catalog/import/members/apply", () => {
      apply();
      state.changed = true;
      return HttpResponse.json({
        created: 4,
        skipped: 0,
        byEntitlement: [{ entitlementId: 10, created: 4, skipped: 0 }],
        orphans: [],
        emptyEntitlements: [],
      });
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

const wizardPath = "/admin/systems?panel=77";

async function openEditor(router: ReturnType<typeof renderRoute>["router"], editor: string) {
  router.history.push(editor);
  await screen.findByDisplayValue(editor === wizardPath ? "Panel target" : "Managed access");
}

async function changeMode(router: ReturnType<typeof renderRoute>["router"], editor: string) {
  await openEditor(router, editor);
  if (editor === wizardPath) fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
  const dialog = screen.getByRole("dialog", { name: "Change mode" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
}

async function importMembers(router: ReturnType<typeof renderRoute>["router"]) {
  router.history.push("/admin/import?step=members&system=gitlab&entitlement=10");
  fireEvent.click(await screen.findByRole("button", { name: "Import members" }));
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Import members" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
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
      path: wizardPath,
      editor: wizardPath,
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
      editor: wizardPath,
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
const decidedOutcomes = ["held read", "500 then Retry"] as const;

// Every entrance through which the panel learns that the mode of an object changed.
const entrances = [
  "a direct mode response",
  "a pending mode response",
  "a queue approval",
  "a member import",
  "an approved member import",
] as const;
type Entrance = (typeof entrances)[number];

const cases = modeViews.flatMap((entry) =>
  entry.views.flatMap((view) => {
    const views = pages[view.id];
    if (!views) throw new Error(`Missing pages for inventory view ${view.id}`);
    const of = (page: Page, entrance: Entrance, outcome: string) => ({
      entrance,
      outcome,
      subject: entry.subject,
      kind: view.kind,
      paginated: "paginated" in view && view.paginated,
      name: `${view.id}${page.tab ?? ""}`,
      page,
    });
    return views.flatMap((page) => [
      ...(["a direct mode response", "a pending mode response"] as const).flatMap((entrance) =>
        outcomes.map((outcome) => of(page, entrance, outcome)),
      ),
      ...decidedOutcomes.map((outcome) => of(page, "a queue approval", outcome)),
      ...(entry.subject === "resource"
        ? (["a member import", "an approved member import"] as const).flatMap((entrance) =>
            decidedOutcomes.map((outcome) => of(page, entrance, outcome)),
          )
        : []),
    ]);
  }),
);

it.each(cases)(
  "redraws $name from a fresh read after $entrance ($outcome)",
  async ({ entrance, outcome, subject, kind, paginated, page }) => {
    const inDialog =
      entrance === "a direct mode response" || entrance === "a pending mode response";
    const inQueue = entrance === "a queue approval" || entrance === "an approved member import";
    const { state, release, approve } = stubModeChange(
      entrance === "a pending mode response" ? "pending" : "direct",
      subject,
      page.read,
      entrance === "an approved member import" ? "import" : "mode",
    );
    const { router } = renderRoute(page.path);
    await page.shown();
    if (paginated) await screen.findByRole("button", { name: "Show more" });
    if (outcome === "500 then Retry") state.fail = true;
    if (outcome === "revisit") state.hold = false;

    if (inDialog) {
      state.armed = true;
      await changeMode(router, page.editor);
      await waitFor(() => expect(state.changed).toBe(true));
      if (entrance === "a pending mode response") await approve();
      if (kind === "list") router.history.back();
    } else {
      if (inQueue) {
        router.history.push("/admin/settings");
        fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
        await waitFor(() => expect(screen.queryByRole("button", { name: "Approve" })).toBeNull());
      } else {
        await importMembers(router);
      }
      state.armed = true;
      router.history.push(page.path);
    }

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
    if (!inDialog && page.path === wizardPath) {
      fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    }
    await page.fresh();
    if (paginated) expect(showMore()).not.toBeNull();
    if (outcome === "revisit" && kind === "list") {
      await openEditor(router, page.editor);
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
  searchPaths.flatMap(({ page, label }) =>
    (["direct", "pending"] as const).map((result) => ({ page, label, result })),
  ),
)(
  "keeps the read error on the $label drift tab while searching after a $result mode response",
  async ({ page, result }) => {
    const { state, approve } = stubModeChange(result, "resource", "drift");
    const { router } = renderRoute(page.path);
    await page.shown();
    await screen.findByRole("button", { name: "Show more" });
    state.fail = true;
    state.hold = false;
    state.armed = true;
    await changeMode(router, page.editor);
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
  searchPaths.flatMap(({ page, label }) =>
    (["direct", "pending"] as const).map((result) => ({ page, label, result })),
  ),
)(
  "redraws the $label drift tab left during its search load after a $result mode response",
  async ({ page, result }) => {
    const { state, release, approve } = stubModeChange(result, "resource", "drift");
    const { router } = renderRoute(`${page.path}${page.path.includes("?") ? "&" : "?"}q=a`);
    await page.shown();
    await waitFor(() => expect(state.cursorReads).toBe(1));
    state.fail = true;
    state.armed = true;
    await changeMode(router, page.editor);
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

it("drops the old list pages on a queue approval while an unrelated read is still pending", async () => {
  const { state, release } = stubModeChange("direct", "resource", "adminCatalog");
  let releaseSettings = () => {};
  const settingsGate = new Promise<void>((resolve) => {
    releaseSettings = resolve;
  });
  mockServer.use(
    http.get("*/api/admin/settings", async () => {
      if (state.changed) await settingsGate;
      return HttpResponse.json(createAdminSettingsResponse());
    }),
  );
  const { router } = renderRoute("/catalog?tab=manage");
  await modeInRow(/Managed access/, "Observe");
  await screen.findByRole("button", { name: "Show more" });

  router.history.push("/admin/settings");
  fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Approve" })).toBeNull());
  state.armed = true;
  router.history.push("/catalog?tab=manage");

  await waitFor(() => expect(state.reads).toBeGreaterThan(0));
  await waitFor(() => {
    noRow(/Managed access/);
    expect(showMore()).toBeNull();
  });
  release();
  await modeInRow(/Managed access/, "Off");
  releaseSettings();
});

it("shows background refresh on the Runs table", async () => {
  let reads = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(me())),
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
