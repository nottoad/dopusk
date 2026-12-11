import {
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
    renderForm(path);
    const name = (await screen.findByDisplayValue("Access name")) as HTMLInputElement;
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
    expect(name.value).toBe("Access name");
  },
);

it.each(paths)("uses the PATCH DTO even when a later GET fails at %s", async (path) => {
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
      return HttpResponse.json({ ...detail, revision: detail.revision + 1, reconcileMode: "off" });
    }),
  );
  const queryClient = renderForm(path);
  await screen.findByDisplayValue("Access name");
  fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
  const dialog = screen.getByRole("dialog", { name: "Change mode" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Change mode" })).toBeNull());
  await queryClient.refetchQueries({ queryKey: ["catalog", "adminDetail", 10] });
  expect(await screen.findByDisplayValue("Access name")).toBeDefined();
  expect(screen.getByText("Off")).toBeDefined();
});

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
    expect((screen.getByDisplayValue("Concurrent summary") as HTMLTextAreaElement).value).toBe(
      "Concurrent summary",
    );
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
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByDisplayValue("Access name")).toBeNull();
    await waitFor(() =>
      expect(client.getQueryData(["catalog", "adminDetail", 10])).toBeUndefined(),
    );
    failRead = false;
    fireEvent.click(retry);
    expect(await screen.findByDisplayValue("Access name")).toBeDefined();
  },
);
