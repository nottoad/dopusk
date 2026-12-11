import {
  createAdminEntitlementDetail,
  createAdminSettingsResponse,
  createCatalogDetail,
  createErrorEnvelope,
  createMeResponse,
  createPersonDirectoryItem,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
});
afterAll(() => mockServer.close());

it.each([
  ["/admin/catalog/10", true],
  ["/catalog/10?tab=edit", true],
  ["/admin/catalog/10", false],
  ["/catalog/10?tab=edit", false],
])("separates other edits from a mode change at %s (pending: %s)", async (path, pending) => {
  const detail = createAdminEntitlementDetail({
    id: 10,
    name: "Access name",
    reconcileMode: "observe",
    owners: [],
  });
  const settings = createAdminSettingsResponse();
  let serverMode: "observe" | "off" = "observe";
  const bodies: unknown[] = [];
  const ownerBodies: unknown[] = [];
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    http.get("*/api/admin/settings", () =>
      HttpResponse.json({
        ...settings,
        settings: { ...settings.settings, reconcileModeRequiresApproval: true },
      }),
    ),
    http.get("*/api/admin/entitlements/10", () =>
      HttpResponse.json({
        ...detail,
        revision: serverMode === "off" ? detail.revision + 1 : detail.revision,
        reconcileMode: serverMode,
      }),
    ),
    http.get("*/api/catalog/10", () =>
      HttpResponse.json(
        createCatalogDetail({ id: 10, reconcileMode: serverMode, effectiveMode: serverMode }),
      ),
    ),
    http.get("*/api/people", () =>
      HttpResponse.json({
        items: [createPersonDirectoryItem({ id: 3, login: "owner", fullName: "New Owner" })],
        nextCursor: null,
      }),
    ),
    http.patch("*/api/admin/entitlements/10", async ({ request }) => {
      bodies.push(await request.json());
      if (!pending) serverMode = "off";
      return HttpResponse.json(
        pending
          ? { status: "pending", requestId: 99 }
          : { ...detail, revision: detail.revision + 1, reconcileMode: "off" },
      );
    }),
    http.put("*/api/admin/entitlements/10/owners", async ({ request }) => {
      ownerBodies.push(await request.json());
      return HttpResponse.json({});
    }),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData(["catalog", "list", {}], { items: [] });
  queryClient.setQueryData(["panel-systems", "list"], { items: [] });
  queryClient.setQueryData(["governance", "pending"], { requests: [] });
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  const name = (await screen.findByDisplayValue("Access name")) as HTMLInputElement;
  fireEvent.change(name, { target: { value: "Unsaved name" } });
  const off = screen.getByRole("button", { name: "Off" });
  expect(off.closest("fieldset[disabled]")).not.toBeNull();
  expect(
    screen.getByText("Save or cancel other changes before changing the reconciliation mode."),
  ).toBeDefined();
  fireEvent.change(name, { target: { value: "Access name" } });
  const owners = screen.getByLabelText("Add access owner");
  fireEvent.focus(owners);
  fireEvent.change(owners, { target: { value: "owner" } });
  fireEvent.mouseDown(await screen.findByRole("option", { name: /New Owner/ }));
  expect(off.closest("fieldset[disabled]")).not.toBeNull();
  cleanup();
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  const cleanName = (await screen.findByDisplayValue("Access name")) as HTMLInputElement;
  fireEvent.click(screen.getByRole("button", { name: "Off" }));
  expect(cleanName.closest("fieldset[disabled]")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(bodies).toEqual([{ revision: detail.revision, reconcileMode: "off" }]),
  );
  await screen.findByText(
    pending ? "Request sent for approval. The change has not been applied." : "Resource saved",
  );
  expect(
    screen.getByRole("button", { name: pending ? "Observe" : "Off" }).getAttribute("aria-pressed"),
  ).toBe("true");
  expect(cleanName.closest("fieldset[disabled]")).toBeNull();
  expect(ownerBodies).toEqual([]);
  expect(cleanName.value).toBe("Access name");
  expect(screen.queryByText("New Owner")).toBeNull();
  expect(queryClient.getQueryState(["catalog", "list", {}])?.isInvalidated).toBe(true);
  expect(queryClient.getQueryState(["panel-systems", "list"])?.isInvalidated).toBe(true);
  expect(queryClient.getQueryState(["governance", "pending"])?.isInvalidated).toBe(true);
  await router.navigate({ to: "/catalog/$id", params: { id: "10" } });
  const label = await screen.findByText("Reconciliation mode");
  await waitFor(() =>
    expect(label.parentElement?.textContent).toContain(pending ? "Observe" : "Off"),
  );
});

it.each(["/admin/catalog/10", "/catalog/10?tab=edit"])(
  "keeps the form revision when a background read sees a concurrent edit at %s",
  async (path) => {
    const detail = createAdminEntitlementDetail({
      id: 10,
      name: "Access name",
      description: "Initial summary",
      reconcileMode: "observe",
      owners: [],
    });
    const settings = createAdminSettingsResponse();
    let server = detail;
    const bodies: Record<string, unknown>[] = [];
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/admin/settings", () =>
        HttpResponse.json({
          ...settings,
          settings: { ...settings.settings, reconcileModeRequiresApproval: true },
        }),
      ),
      http.get("*/api/admin/entitlements/10", () => HttpResponse.json(server)),
      http.get("*/api/catalog/10", () => HttpResponse.json(createCatalogDetail({ id: 10 }))),
      http.patch("*/api/admin/entitlements/10", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        if (body.revision !== server.revision)
          return HttpResponse.json(
            { code: "conflict", details: { reason: "stale_revision" } },
            { status: 409 },
          );
        server = { ...server, reconcileMode: "off", revision: server.revision + 1 };
        return HttpResponse.json(server);
      }),
    );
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
    await screen.findByDisplayValue("Access name");
    fireEvent.click(screen.getByRole("button", { name: "Off" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Resource saved");
    fireEvent.change(screen.getByDisplayValue("Access name"), {
      target: { value: "Unsaved name" },
    });
    server = {
      ...server,
      ceiling: "off",
      description: "Concurrent summary",
      revision: server.revision + 1,
    };
    await queryClient.refetchQueries({ queryKey: ["catalog", "adminDetail", 10] });
    await screen.findByText(/System ceiling for .*: Off/);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]?.revision).toBe(detail.revision + 1);
    expect(server.description).toBe("Concurrent summary");
  },
);

it.each(["/admin/catalog/10", "/catalog/10?tab=edit"])(
  "preserves mixed edits when the server has enabled approval at %s",
  async (path) => {
    const detail = createAdminEntitlementDetail({
      id: 10,
      name: "Access name",
      reconcileMode: "observe",
      owners: [],
    });
    const settings = createAdminSettingsResponse();
    let approvalRequired = false;
    const bodies: Record<string, unknown>[] = [];
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/admin/settings", () =>
        HttpResponse.json({
          ...settings,
          settings: { ...settings.settings, reconcileModeRequiresApproval: approvalRequired },
        }),
      ),
      http.get("*/api/admin/entitlements/10", () => HttpResponse.json(detail)),
      http.get("*/api/catalog/10", () => HttpResponse.json(createCatalogDetail({ id: 10 }))),
      http.patch("*/api/admin/entitlements/10", async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(
          createErrorEnvelope("conflict", {}, "governance_separate_change"),
          { status: 409 },
        );
      }),
    );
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
    const name = (await screen.findByDisplayValue("Access name")) as HTMLInputElement;
    fireEvent.change(name, { target: { value: "Unsaved name" } });
    fireEvent.click(screen.getByRole("button", { name: "Off" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(
      await screen.findByText(
        "Submit the reconciliation change for approval first, then save other changes.",
      ),
    ).toBeDefined();
    expect(name.value).toBe("Unsaved name");
    expect(screen.getByRole("button", { name: "Off" }).getAttribute("aria-pressed")).toBe("true");
    approvalRequired = true;
    await queryClient.refetchQueries({ queryKey: ["settings", "admin"] });
    await screen.findByText("Submit the mode change for approval first, then save other changes.");
    expect(name.closest("fieldset[disabled]")).not.toBeNull();
    expect(bodies).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(
      "Save or cancel other changes before changing the reconciliation mode.",
    );
    expect(bodies).toHaveLength(1);
    expect(name.value).toBe("Unsaved name");
    fireEvent.click(screen.getByRole("button", { name: "Observe" }));
    expect(name.value).toBe("Unsaved name");
    expect(
      screen.getByRole("button", { name: "Off" }).closest("fieldset[disabled]"),
    ).not.toBeNull();
  },
);
