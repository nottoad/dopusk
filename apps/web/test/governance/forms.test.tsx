import {
  createAdminCatalogItem,
  createAdminEntitlementDetail,
  createAdminSettingsResponse,
  createCatalogDetail,
  createMeResponse,
  createPersonDirectoryItem,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

const paths = ["/admin/catalog/10", "/catalog/10?tab=edit"];

function renderForm(path: string) {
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
  return queryClient;
}

function commonHandlers() {
  return [
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    http.get("*/api/admin/settings", () => HttpResponse.json(createAdminSettingsResponse())),
    http.get("*/api/catalog/10", () => HttpResponse.json(createCatalogDetail({ id: 10 }))),
  ];
}

it.each(paths)("separates the access mode dialog and ordinary PATCH at %s", async (path) => {
  let server = createAdminEntitlementDetail({
    id: 10,
    name: "Access name",
    reconcileMode: "observe",
    owners: [],
  });
  const bodies: Record<string, unknown>[] = [];
  mockServer.use(
    ...commonHandlers(),
    http.get("*/api/admin/entitlements/10", () => HttpResponse.json(server)),
    http.patch("*/api/admin/entitlements/10", async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      bodies.push(body);
      server = { ...server, name: String(body.name ?? server.name), revision: server.revision + 1 };
      return HttpResponse.json(server);
    }),
  );
  renderForm(path);
  const name = (await screen.findByDisplayValue("Access name")) as HTMLInputElement;
  fireEvent.change(name, { target: { value: "Edited name" } });
  expect(screen.getByRole("button", { name: "Change mode" }).hasAttribute("disabled")).toBe(true);
  expect(
    screen.getByText("Save or cancel other changes before changing the reconciliation mode."),
  ).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(bodies).toHaveLength(1));
  expect(bodies[0]).not.toHaveProperty("reconcileMode");
});

it.each(paths)("blocks changing the mode while owners have unsaved edits at %s", async (path) => {
  const detail = createAdminEntitlementDetail({
    id: 10,
    name: "Access name",
    reconcileMode: "observe",
    owners: [],
  });
  mockServer.use(
    ...commonHandlers(),
    http.get("*/api/admin/entitlements/10", () => HttpResponse.json(detail)),
    http.get("*/api/people", () =>
      HttpResponse.json({
        items: [createPersonDirectoryItem({ id: 3, login: "owner", fullName: "New Owner" })],
        nextCursor: null,
      }),
    ),
  );
  renderForm(path);
  await screen.findByDisplayValue("Access name");
  const owners = screen.getByLabelText("Add access owner");
  fireEvent.focus(owners);
  fireEvent.change(owners, { target: { value: "owner" } });
  fireEvent.mouseDown(await screen.findByRole("option", { name: /New Owner/ }));
  expect(screen.getByText("New Owner")).toBeDefined();
  expect(screen.getByRole("button", { name: "Change mode" }).hasAttribute("disabled")).toBe(true);
});

it.each(paths)(
  "keeps the mode dialog locked while its request is in flight at %s",
  async (path) => {
    const detail = createAdminEntitlementDetail({
      id: 10,
      name: "Access name",
      reconcileMode: "observe",
      owners: [],
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bodies: unknown[] = [];
    mockServer.use(
      ...commonHandlers(),
      http.get("*/api/admin/entitlements/10", () => HttpResponse.json(detail)),
      http.patch("*/api/admin/entitlements/10", async ({ request }) => {
        bodies.push(await request.json());
        await gate;
        return HttpResponse.json({ status: "pending", requestId: 99 });
      }),
    );
    const client = renderForm(path);
    const name = (await screen.findByDisplayValue("Access name")) as HTMLInputElement;
    const observed: unknown[] = [];
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] === "catalog") observed.push(event.query.state.data);
    });
    fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(bodies).toEqual([{ revision: detail.revision, reconcileMode: "off" }]),
    );
    expect(
      within(dialog).getByRole("button", { name: "Observe" }).closest("fieldset[disabled]"),
    ).not.toBeNull();
    expect(within(dialog).getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(
      true,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Change mode" })).toBeDefined();
    expect(name.value).toBe("Access name");
    expect(name.closest("[data-base-ui-inert]")).not.toBeNull();
    release();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Change mode" })).toBeNull());
    expect(
      await screen.findByText("Request sent for approval. The change has not been applied."),
    ).toBeDefined();
    expect(await screen.findByDisplayValue("Access name")).toBeDefined();
    expect(JSON.stringify(observed)).not.toContain('"requestId":99');
    unsubscribe();
  },
);

it.each(paths)(
  "blocks editing when the read after a direct mode change fails at %s",
  async (path) => {
    const detail = createAdminEntitlementDetail({
      id: 10,
      name: "Access name",
      reconcileMode: "observe",
      owners: [],
    });
    let failRead = false;
    mockServer.use(
      ...commonHandlers(),
      http.get("*/api/admin/entitlements/10", () =>
        failRead ? HttpResponse.json({}, { status: 500 }) : HttpResponse.json(detail),
      ),
      http.patch("*/api/admin/entitlements/10", () => {
        failRead = true;
        return HttpResponse.json({
          ...detail,
          revision: detail.revision + 1,
          reconcileMode: "off",
        });
      }),
    );
    const queryClient = renderForm(path);
    await screen.findByDisplayValue("Access name");
    fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Resource saved")).toBeDefined();
    expect((await screen.findAllByRole("button", { name: "Retry" })).length).toBeGreaterThan(0);
    expect(screen.queryByDisplayValue("Access name")).toBeNull();
    expect(queryClient.getQueryData(["catalog", "adminDetail", 10])).toBeUndefined();
    failRead = false;
    const retry = screen.getAllByRole("button", { name: "Retry" })[0];
    if (!retry) throw new Error("Missing Retry");
    fireEvent.click(retry);
    expect(await screen.findByDisplayValue("Access name")).toBeDefined();
  },
);

it("hides the entire resource card when its public read fails after a direct mode change", async () => {
  const detail = createAdminEntitlementDetail({
    id: 10,
    name: "Access name",
    reconcileMode: "observe",
    owners: [],
  });
  let failPublic = false;
  mockServer.use(
    http.get("*/api/catalog/10", () =>
      failPublic
        ? HttpResponse.json({}, { status: 500 })
        : HttpResponse.json(createCatalogDetail({ id: 10, reconcileMode: "observe" })),
    ),
    ...commonHandlers(),
    http.get("*/api/admin/entitlements/10", () => HttpResponse.json(detail)),
    http.patch("*/api/admin/entitlements/10", () => {
      failPublic = true;
      return HttpResponse.json({ ...detail, revision: detail.revision + 1, reconcileMode: "off" });
    }),
  );
  renderForm("/catalog/10?tab=edit");
  await screen.findByDisplayValue("Access name");
  fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
  const dialog = screen.getByRole("dialog", { name: "Change mode" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
  const retry = await screen.findByRole("button", { name: "Retry" });
  expect(screen.queryByText("Observe")).toBeNull();
  expect(screen.queryByDisplayValue("Access name")).toBeNull();
  failPublic = false;
  fireEvent.click(retry);
  expect(await screen.findByDisplayValue("Access name")).toBeDefined();
});

it.each(
  paths.flatMap((path) =>
    ["direct", "pending"].flatMap((result) =>
      [false, true].map((readFails) => ({ path, result, readFails })),
    ),
  ),
)(
  "refreshes the management list after a $result mode response at $path (read failure: $readFails)",
  async ({ path, result, readFails }) => {
    let detail = createAdminEntitlementDetail({
      id: 10,
      name: "Managed access",
      reconcileMode: "observe",
      effectiveMode: "observe",
      owners: [],
    });
    let holdList = false;
    let failList = false;
    let listReads = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockServer.use(
      ...commonHandlers(),
      http.get("*/api/admin/catalog", async () => {
        listReads += 1;
        if (holdList) await gate;
        if (failList) return HttpResponse.json({}, { status: 500 });
        return HttpResponse.json({
          items: [
            createAdminCatalogItem({
              id: 10,
              name: detail.name,
              reconcileMode: detail.reconcileMode,
              effectiveMode: detail.effectiveMode,
            }),
          ],
          nextCursor: "next",
        });
      }),
      http.get("*/api/admin/entitlements/10", () => HttpResponse.json(detail)),
      http.patch("*/api/admin/entitlements/10", () => {
        detail = {
          ...detail,
          reconcileMode: "off",
          effectiveMode: "off",
          revision: detail.revision + 1,
        };
        holdList = true;
        failList = readFails;
        return result === "pending"
          ? HttpResponse.json({ status: "pending", requestId: 99 })
          : HttpResponse.json(detail);
      }),
    );
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/catalog?tab=manage"] }),
      context: { productName: "dopusk" },
    });
    const client = createQueryClient({ retry: false });
    client.setQueryData(["drift", "list", {}], { items: [], nextCursor: null });
    render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    const initialRow = await screen.findByRole("row", { name: /Managed access/ });
    expect(within(initialRow).getByText("Observe")).toBeDefined();
    await screen.findByRole("button", { name: "Show more" });
    const initialReads = listReads;
    router.history.push(path);
    await screen.findByDisplayValue("Managed access");
    fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByText(
      result === "pending"
        ? "Request sent for approval. The change has not been applied."
        : "Resource saved",
    );
    expect(client.getQueryData(["drift", "list", {}])).toBeUndefined();
    router.history.back();
    await waitFor(() => expect(listReads).toBeGreaterThan(initialReads));
    const listPanel = (await screen.findByLabelText("Group by")).closest("section.panel");
    if (!listPanel) throw new Error("Missing catalog list panel");
    await waitFor(() =>
      expect(listPanel.querySelector(".sk-rows[aria-busy='true']")).not.toBeNull(),
    );
    expect(screen.queryByRole("row", { name: /Managed access/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    release();
    if (readFails) {
      const retry = await screen.findByRole("button", { name: "Retry" });
      expect(screen.queryByRole("row", { name: /Managed access/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
      failList = false;
      fireEvent.click(retry);
    }
    await waitFor(() =>
      expect(
        within(screen.getByRole("row", { name: /Managed access/ })).getByText("Off"),
      ).toBeDefined(),
    );
    expect(screen.getByRole("button", { name: "Show more" })).toBeDefined();
  },
);

it.each(paths)(
  "does not cache the direct mode response while a fresh read is pending at %s",
  async (path) => {
    const detail = createAdminEntitlementDetail({
      id: 10,
      name: "Access name",
      reconcileMode: "observe",
      owners: [],
    });
    let hold = false;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockServer.use(
      ...commonHandlers(),
      http.get("*/api/admin/entitlements/10", async () => {
        if (hold) await gate;
        return HttpResponse.json({ ...detail, name: "Fresh read" });
      }),
      http.patch("*/api/admin/entitlements/10", () => {
        hold = true;
        return HttpResponse.json({ ...detail, name: "Response only", reconcileMode: "off" });
      }),
    );
    const client = renderForm(path);
    await screen.findByDisplayValue("Fresh read");
    const observed: unknown[] = [];
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] === "catalog" && event.query.queryKey[1] === "adminDetail")
        observed.push(event.query.state.data);
    });
    fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByText("Resource saved");
    await waitFor(() =>
      expect(client.getQueryData(["catalog", "adminDetail", 10])).toBeUndefined(),
    );
    expect(observed).not.toContainEqual(expect.objectContaining({ name: "Response only" }));
    expect(screen.queryByDisplayValue("Response only")).toBeNull();
    release();
    expect(await screen.findByDisplayValue("Fresh read")).toBeDefined();
    unsubscribe();
  },
);

it.each(paths)(
  "refreshes concurrent access edits after pending mode approval at %s",
  async (path) => {
    let server = createAdminEntitlementDetail({
      id: 10,
      name: "Access name",
      description: "Initial summary",
      reconcileMode: "observe",
      owners: [],
    });
    const bodies: Record<string, unknown>[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockServer.use(
      ...commonHandlers(),
      http.get("*/api/admin/entitlements/10", () => HttpResponse.json(server)),
      http.patch("*/api/admin/entitlements/10", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        if ("reconcileMode" in body) {
          await gate;
          return HttpResponse.json({ status: "pending", requestId: 99 });
        }
        if (body.revision !== server.revision) return HttpResponse.json({}, { status: 409 });
        server = {
          ...server,
          name: String(body.name),
          description: typeof body.description === "string" ? body.description : server.description,
          revision: server.revision + 1,
        };
        return HttpResponse.json(server);
      }),
    );
    renderForm(path);
    await screen.findByDisplayValue("Access name");
    fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    server = { ...server, description: "Concurrent summary", revision: server.revision + 1 };
    release();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Change mode" })).toBeNull());
    expect(
      ((await screen.findByDisplayValue("Concurrent summary")) as HTMLTextAreaElement).value,
    ).toBe("Concurrent summary");
    fireEvent.change(screen.getByDisplayValue("Access name"), { target: { value: "Edited name" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).not.toHaveProperty("reconcileMode");
    expect(bodies[1]?.revision).toBe(2);
    expect(server.description).toBe("Concurrent summary");
  },
);

it.each(paths)(
  "blocks access editing until a failed refresh can be retried at %s",
  async (path) => {
    const detail = createAdminEntitlementDetail({
      id: 10,
      name: "Access name",
      reconcileMode: "observe",
      owners: [],
    });
    let failRead = false;
    mockServer.use(
      ...commonHandlers(),
      http.get("*/api/admin/entitlements/10", () =>
        failRead ? HttpResponse.json({}, { status: 500 }) : HttpResponse.json(detail),
      ),
      http.patch("*/api/admin/entitlements/10", () => {
        failRead = true;
        return HttpResponse.json({ status: "pending", requestId: 99 });
      }),
    );
    const client = renderForm(path);
    await screen.findByDisplayValue("Access name");
    fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    const retry = (await screen.findAllByRole("button", { name: "Retry" }))[0];
    if (!retry) throw new Error("Missing Retry");
    expect(screen.queryByDisplayValue("Access name")).toBeNull();
    await waitFor(() =>
      expect(client.getQueryData(["catalog", "adminDetail", 10])).toBeUndefined(),
    );
    failRead = false;
    fireEvent.click(retry);
    expect(await screen.findByDisplayValue("Access name")).toBeDefined();
  },
);
