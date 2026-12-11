import type { MeResponse, SnapshotObject } from "@dopusk/contract";
import {
  createAdminEntitlementDetail,
  createAdminSettingsResponse,
  createAdminSystemSummary,
  createCatalogDetail,
  createMeResponse,
  createOwnerPerson,
  createPersonDirectoryItem,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { createCatalogAdminDevHandlers } from "../src/mocks/catalogAdmin";
import { resetMockState } from "../src/mocks/controller";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";
import { settingsKeys } from "../src/services/settings";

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

function renderCatalogApp(initialPath = "/admin/catalog") {
  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const router = createRouter({
    routeTree,
    history,
    context: { productName: "dopusk" },
  });

  const queryClient = createQueryClient({
    retry: false,
  });

  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );

  return { ...result, router, queryClient, history };
}

function mockMe(me: MeResponse) {
  mockServer.use(http.get("*/api/me", () => HttpResponse.json(me)));
}

// Base UI toggles through a hidden native input; happy-dom drops the click the visible control dispatches.
function nativeCheckbox(control: HTMLElement): HTMLInputElement {
  const input = control.parentElement?.querySelector<HTMLInputElement>("input[type=checkbox]");
  if (!input) {
    throw new Error("Native checkbox input is not rendered next to the control");
  }
  return input;
}

const SNAPSHOT_AT = "2026-11-27T12:40:00Z";

// Objects as the API returns them after a Keycloak snapshot refresh.
const REALM_VIEWER: SnapshotObject = {
  externalId: "realm:app-viewer",
  kind: "role",
  name: "app-viewer",
  attrs: { scope: "realm", role: "app-viewer" },
  forbidden: false,
  seenAt: SNAPSHOT_AT,
};

const REALM_AUDITOR: SnapshotObject = {
  externalId: "realm:app-auditor",
  kind: "role",
  name: "app-auditor",
  attrs: { scope: "realm", role: "app-auditor" },
  forbidden: false,
  seenAt: SNAPSHOT_AT,
};

const CLIENT_READER: SnapshotObject = {
  externalId: "client:sample-app:sample-reader",
  kind: "role",
  name: "sample-app:sample-reader",
  parentExternalId: "sample-app",
  attrs: { scope: "client", client: "sample-app", role: "sample-reader" },
  forbidden: false,
  seenAt: SNAPSHOT_AT,
};

function mockKeycloakSystem() {
  mockServer.use(
    http.get("*/api/admin/systems", () =>
      HttpResponse.json({
        items: [
          createAdminSystemSummary({
            code: "kc-corp",
            name: "Corp Keycloak",
            type: "keycloak",
            snapshotAt: SNAPSHOT_AT,
            snapshotMissing: false,
          }),
        ],
      }),
    ),
  );
}

describe("@dopusk/web catalog-admin review fixes", () => {
  it.each(["/admin/catalog/new", "/admin/catalog/10", "/catalog/10?tab=edit"])(
    "offers the leads mode at %s only after the setting is enabled",
    async (path) => {
      mockMe(createMeResponse({ role: "admin" }));
      mockServer.use(
        http.get("*/api/admin/settings", () => HttpResponse.json(createAdminSettingsResponse())),
        http.get("*/api/admin/entitlements/10", () =>
          HttpResponse.json(createAdminEntitlementDetail({ id: 10 })),
        ),
        http.get("*/api/catalog/10", () => HttpResponse.json(createCatalogDetail({ id: 10 }))),
      );
      const { queryClient } = renderCatalogApp(path);
      await screen.findByRole("group", { name: "Reconciliation mode" });
      expect(screen.queryByRole("button", { name: "Leads manage" })).toBeNull();

      const settings = createAdminSettingsResponse();
      queryClient.setQueryData(settingsKeys.admin, {
        ...settings,
        settings: { ...settings.settings, leadsManagementEnabled: true },
      });
      expect(await screen.findByRole("button", { name: "Leads manage" })).toBeDefined();
    },
  );

  it.each(["/admin/catalog/10", "/catalog/10?tab=edit"])(
    "lets an admin undo a draft change from leads to dopusk at %s",
    async (path) => {
      mockMe(createMeResponse({ role: "admin" }));
      mockServer.use(
        http.get("*/api/admin/settings", () => HttpResponse.json(createAdminSettingsResponse())),
        http.get("*/api/admin/entitlements/10", () =>
          HttpResponse.json(
            createAdminEntitlementDetail({ id: 10, managedBy: "leads", reconcileMode: "observe" }),
          ),
        ),
        http.get("*/api/catalog/10", () =>
          HttpResponse.json(createCatalogDetail({ id: 10, managedBy: "leads" })),
        ),
      );
      renderCatalogApp(path);
      const name = "Switch management to dopusk";
      const mode = await screen.findByRole("group", { name: "Reconciliation mode" });
      const changeMode = within(mode).getByRole("button", { name: "Change mode" });
      fireEvent.click(changeMode);
      let dialog = screen.getByRole("dialog", { name: "Change mode" });
      expect(within(dialog).queryByRole("button", { name: "Enforce" })).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("button", { name: "Leads manage" })).toBeNull();

      fireEvent.click(nativeCheckbox(screen.getByRole("checkbox", { name })));
      const pendingSwitch = screen.getByRole("checkbox", { name });
      expect(pendingSwitch.getAttribute("aria-checked")).toBe("true");
      expect(changeMode.hasAttribute("disabled")).toBe(true);
      expect(
        screen.getByText("Save or cancel other changes before changing the reconciliation mode."),
      ).toBeDefined();

      fireEvent.click(nativeCheckbox(pendingSwitch));
      expect(screen.getByRole("checkbox", { name }).getAttribute("aria-checked")).toBe("false");
      expect(changeMode.hasAttribute("disabled")).toBe(false);
      fireEvent.click(changeMode);
      dialog = screen.getByRole("dialog", { name: "Change mode" });
      expect(within(dialog).queryByRole("button", { name: "Enforce" })).toBeNull();
    },
  );

  it("renders NoAccessState without hook errors when GET /api/admin/catalog returns 403 forbidden (F-01)", async () => {
    mockMe(createMeResponse({ role: "user", owns: [10], adminCount: undefined }));
    mockServer.use(
      http.get("*/api/admin/catalog", () =>
        HttpResponse.json(
          {
            code: "forbidden",
            message: "Forbidden",
            details: { reason: "visibility" },
          },
          { status: 403 },
        ),
      ),
    );

    renderCatalogApp("/admin/catalog");

    await waitFor(() => {
      expect(screen.getByText("No access")).toBeDefined();
    });
    expect(screen.queryByText("Something went wrong!")).toBeNull();
  });

  it("allows owner read-only access on /admin/catalog/ with trailing slash (F-09)", async () => {
    mockMe(createMeResponse({ role: "user", owns: [10], adminCount: undefined }));
    mockServer.use(...createCatalogAdminDevHandlers());

    renderCatalogApp("/admin/catalog/");

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My resources" })).toBeDefined();
      expect(screen.getByText("Grafana Editor")).toBeDefined();
    });
  });

  it("blocks DELETE in list dialog when resource has active grants or pending requests (F-06)", async () => {
    let deleteCalls = 0;
    mockMe(createMeResponse({ role: "admin", owns: [10], adminCount: 2 }));
    mockServer.use(
      http.delete("*/api/admin/entitlements/:id", () => {
        deleteCalls += 1;
        return HttpResponse.json({ deleted: true, id: 10 });
      }),
      ...createCatalogAdminDevHandlers(),
    );

    renderCatalogApp("/admin/catalog");

    await waitFor(() => {
      expect(screen.getByText("Grafana Editor")).toBeDefined();
    });

    const row = screen.getByRole("row", { name: /Grafana Editor/ });
    fireEvent.click(within(row).getByRole("button", { name: "More actions" }));

    const deleteMenuItem = await screen.findByRole("menuitem", { name: "Delete resource" });
    fireEvent.click(deleteMenuItem);

    await waitFor(() => {
      expect(
        screen.getByText(
          "Not available: the resource has access or requests. You can retire it: pending requests are cancelled, access stays.",
        ),
      ).toBeDefined();
    });

    expect(screen.queryByRole("button", { name: "Delete resource" })).toBeNull();
    expect(deleteCalls).toBe(0);
  });

  it("shows the text of the reason code, not the stale_revision one, when DELETE returns 409 (F-06)", async () => {
    mockMe(createMeResponse({ role: "admin", owns: [], adminCount: 2 }));
    mockServer.use(
      http.get("*/api/admin/catalog", () =>
        HttpResponse.json({
          items: [
            createAdminEntitlementDetail({
              id: 25,
              system: createSystemSummaryRef(),
              code: "temp-role",
              name: "Temp Role",
              activeGrantsCount: 0,
              pendingItemsCount: 0,
            }),
          ],
          nextCursor: null,
        }),
      ),
      http.get("*/api/admin/entitlements/25", () =>
        HttpResponse.json(
          createAdminEntitlementDetail({
            id: 25,
            system: createSystemSummaryRef(),
            code: "temp-role",
            name: "Temp Role",
            activeGrantsCount: 0,
            pendingItemsCount: 0,
          }),
        ),
      ),
      http.delete("*/api/admin/entitlements/25", () =>
        HttpResponse.json(
          {
            code: "conflict",
            message: "Resource has active grants or requests",
            details: { reason: "has_history" },
          },
          { status: 409 },
        ),
      ),
    );

    renderCatalogApp("/admin/catalog");

    await waitFor(() => {
      expect(screen.getByText("Temp Role")).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete resource" }));

    const confirmBtn = await screen.findByRole("button", { name: "Delete resource" });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(
        screen.getByText(
          "Cannot delete: the access has grants, requests or drift. Retire it instead.",
        ),
      ).toBeDefined();
    });
    expect(screen.queryByText(/Another admin changed/)).toBeNull();
  });

  it("selects first available system without hardcoding keycloak and formats Date snapshotAt (F-04, F-07)", async () => {
    const requestedObjectSystems: string[] = [];
    mockMe(createMeResponse({ role: "admin", owns: [], adminCount: 2 }));
    mockServer.use(
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [
            createAdminSystemSummary({
              code: "kc-corp",
              name: "Corp Keycloak",
              type: "keycloak",
              reconcileCeiling: "enforce",
              effectiveCeiling: "enforce",
              snapshotAt: "2026-11-27T12:40:00Z",
              snapshotMissing: false,
            }),
          ],
        }),
      ),
      http.get("*/api/admin/systems/:code/objects", ({ params }) => {
        requestedObjectSystems.push(String(params.code));
        return HttpResponse.json({
          items: [
            {
              externalId: "grp-1",
              kind: "group",
              name: "Corp Readers",
              attrs: { path: "/corp/readers" },
              seenAt: "2026-11-27T12:40:00Z",
            },
          ],
          nextCursor: null,
          snapshotAt: "2026-11-27T12:40:00Z",
          snapshotMissing: false,
        });
      }),
    );

    renderCatalogApp("/admin/catalog/new");

    await waitFor(() => {
      expect(requestedObjectSystems).toContain("kc-corp");
      expect(screen.queryByText("No data yet")).toBeNull();
      expect(screen.getByText(/Data as of/)).toBeDefined();
    });
    expect(requestedObjectSystems).not.toContain("keycloak");
  });

  it("polls pending entitlement until applied and shows toast (F-07)", async () => {
    let detailCalls = 0;
    mockMe(createMeResponse({ role: "admin", owns: [], adminCount: 2 }));
    mockServer.use(
      http.get("*/api/admin/entitlements/33", () => {
        detailCalls += 1;
        return HttpResponse.json(
          createAdminEntitlementDetail({
            id: 33,
            system: createSystemSummaryRef(),
            code: "kc-new",
            name: "KC New",
            applyState: detailCalls >= 2 ? "applied" : "pending",
          }),
        );
      }),
      ...createCatalogAdminDevHandlers(),
    );

    renderCatalogApp("/admin/catalog/33");

    await waitFor(() => {
      expect(screen.getByText("Waiting to apply")).toBeDefined();
    });

    await waitFor(
      () => {
        expect(screen.getByText("Applied")).toBeDefined();
        expect(screen.getByText("Resource applied")).toBeDefined();
      },
      { timeout: 5000 },
    );
  });

  it("shows ceiling-off copy in enforce dialog when system ceiling is off (F-08)", async () => {
    mockMe(createMeResponse({ role: "admin", owns: [], adminCount: 2 }));
    mockServer.use(
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [
            createAdminSystemSummary({
              code: "gitlab",
              name: "GitLab",
              type: "gitlab",
              reconcileCeiling: "off",
              effectiveCeiling: "off",
            }),
          ],
        }),
      ),
      http.get("*/api/admin/entitlements/40", () =>
        HttpResponse.json(
          createAdminEntitlementDetail({
            id: 40,
            system: { code: "gitlab", name: "GitLab", mark: 1 },
            code: "gl-core",
            name: "Core Repo",
            externalObject: "group:engineering/core",
            externalRef: { object: "group:engineering/core", level: "developer" },
            reconcileMode: "off",
            effectiveMode: "off",
            ceiling: "off",
          }),
        ),
      ),
    );

    renderCatalogApp("/admin/catalog/40");

    await waitFor(() => {
      expect(screen.getByDisplayValue("Core Repo")).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Enforce" }));

    await waitFor(() => {
      expect(
        within(dialog).getByText(/reconciliation is off for the entire GitLab system/i),
      ).toBeDefined();
    });
  });

  it("renders Retired without trailing separator when retiredAt is missing (F-10)", async () => {
    mockMe(createMeResponse({ role: "admin", owns: [], adminCount: 2 }));
    mockServer.use(
      http.get("*/api/admin/catalog", () =>
        HttpResponse.json({
          items: [
            createAdminEntitlementDetail({
              id: 50,
              system: createSystemSummaryRef(),
              code: "no-date-retired",
              name: "Retired Without Date",
              retired: true,
              retiredAt: undefined,
            }),
          ],
          nextCursor: null,
        }),
      ),
    );

    renderCatalogApp("/admin/catalog?retired=true");

    await waitFor(() => {
      expect(screen.getByText("Retired Without Date")).toBeDefined();
      expect(screen.getByText("Retired")).toBeDefined();
    });
    expect(screen.queryByText("Retired ·")).toBeNull();
  });

  it("lists client roles in their own block and submits the bare role name", async () => {
    let createdBody: Record<string, unknown> | undefined;
    const created = createAdminEntitlementDetail({
      id: 61,
      system: createSystemSummaryRef(),
      code: "sample-reader-access",
      name: "Sample Reader",
    });
    mockMe(createMeResponse({ role: "admin", owns: [], adminCount: 2 }));
    mockKeycloakSystem();
    mockServer.use(
      http.get("*/api/admin/systems/:code/objects", () =>
        HttpResponse.json({
          items: [REALM_VIEWER, CLIENT_READER],
          nextCursor: null,
          snapshotAt: SNAPSHOT_AT,
          snapshotMissing: false,
        }),
      ),
      http.post("*/api/admin/entitlements", async ({ request }) => {
        createdBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(created, { status: 201 });
      }),
      http.get("*/api/admin/entitlements/61", () => HttpResponse.json(created)),
      ...createCatalogAdminDevHandlers(),
    );

    renderCatalogApp("/admin/catalog/new");

    const clientRole = await screen.findByRole("checkbox", { name: "sample-reader" });
    expect(screen.getByText("Client roles")).toBeDefined();
    expect(clientRole.closest(".sunk")?.textContent).toContain("sample-app");
    expect(screen.getByRole("checkbox", { name: "app-viewer" })).toBeDefined();
    expect(screen.queryByRole("checkbox", { name: "sample-app:sample-reader" })).toBeNull();

    fireEvent.click(nativeCheckbox(clientRole));
    fireEvent.change(screen.getByLabelText("Code"), { target: { value: "sample-reader-access" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Sample Reader" } });
    fireEvent.change(screen.getByLabelText("Group path"), { target: { value: "/sample" } });
    fireEvent.click(screen.getByRole("button", { name: "Create resource" }));

    await waitFor(() => {
      expect(createdBody).toBeDefined();
    });
    expect(createdBody).toMatchObject({
      externalRef: {
        object: "/sample",
        realmRoles: [],
        clientRoles: { "sample-app": ["sample-reader"] },
      },
    });
  });

  it("reads the snapshot objects to the last cursor page", async () => {
    const requestedCursors: Array<string | null> = [];
    mockMe(createMeResponse({ role: "admin", owns: [], adminCount: 2 }));
    mockKeycloakSystem();
    mockServer.use(
      http.get("*/api/admin/systems/:code/objects", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        requestedCursors.push(cursor);
        const lastPage = cursor === "page-2";
        return HttpResponse.json({
          items: lastPage ? [REALM_AUDITOR] : [REALM_VIEWER],
          nextCursor: lastPage ? null : "page-2",
          snapshotAt: SNAPSHOT_AT,
          snapshotMissing: false,
        });
      }),
      ...createCatalogAdminDevHandlers(),
    );

    renderCatalogApp("/admin/catalog/new");

    expect(await screen.findByRole("checkbox", { name: "app-auditor" })).toBeDefined();
    expect(screen.getByRole("checkbox", { name: "app-viewer" })).toBeDefined();
    expect(requestedCursors).toEqual([null, "page-2"]);
  });

  it("keeps dual-level owners and lets admins pick a system owner into access-specific owners", async () => {
    const dualOwner = createOwnerPerson({
      id: 2,
      login: "sergei.system",
      fullName: "Sergei SystemOwner",
      inherited: true,
      direct: true,
    });
    const sysOnlyOwner = createOwnerPerson({
      id: 3,
      login: "oleg.system",
      fullName: "Oleg OnlySystem",
      inherited: true,
    });
    const detail = createAdminEntitlementDetail({
      id: 10,
      system: createSystemSummaryRef({ code: "kc-corp", name: "Corp Keycloak" }),
      code: "kc-ops",
      name: "KC Ops",
      externalRef: { object: "/ops", realmRoles: [], clientRoles: {} },
      owners: [dualOwner, sysOnlyOwner],
    });
    let savedPersonIds: number[] | undefined;

    mockMe(createMeResponse({ role: "admin", owns: [], adminCount: 2 }));
    mockKeycloakSystem();
    mockServer.use(
      http.get("*/api/admin/settings", () => HttpResponse.json(createAdminSettingsResponse())),
      http.get("*/api/admin/systems/:code/objects", () =>
        HttpResponse.json({
          items: [REALM_VIEWER],
          nextCursor: null,
          snapshotAt: SNAPSHOT_AT,
          snapshotMissing: false,
        }),
      ),
      http.get("*/api/admin/entitlements/10", () => HttpResponse.json(detail)),
      http.get("*/api/people", () =>
        HttpResponse.json({
          items: [
            createPersonDirectoryItem({
              id: 2,
              login: "sergei.system",
              fullName: "Sergei SystemOwner",
            }),
            createPersonDirectoryItem({
              id: 3,
              login: "oleg.system",
              fullName: "Oleg OnlySystem",
            }),
          ],
          nextCursor: null,
        }),
      ),
      http.patch("*/api/admin/entitlements/10", () => HttpResponse.json(detail)),
      http.put("*/api/admin/entitlements/10/owners", async ({ request }) => {
        const body = (await request.json()) as { personIds: number[] };
        savedPersonIds = body.personIds;
        return HttpResponse.json({
          entitlementId: 10,
          owners: [dualOwner, { ...sysOnlyOwner, direct: true }],
        });
      }),
      ...createCatalogAdminDevHandlers(),
    );

    renderCatalogApp("/admin/catalog/10");

    await screen.findByDisplayValue("KC Ops");
    expect(screen.getAllByText("Sergei SystemOwner").length).toBe(2);
    expect(screen.getAllByText("Oleg OnlySystem").length).toBe(1);

    const search = screen.getByLabelText("Add access owner");
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "oleg" } });

    const option = await screen.findByRole("option", { name: /Oleg OnlySystem/ });
    expect(screen.queryByRole("option", { name: /Sergei SystemOwner/ })).toBeNull();
    fireEvent.mouseDown(option);

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(savedPersonIds).toEqual([2, 3]);
    });
  });
});
