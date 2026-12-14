import type { AdminSettingsResponse } from "@dopusk/contract";
import {
  createAdminSettingsResponse,
  createAdminSystemSummary,
  createErrorEnvelope,
  createMeResponse,
  createOwnerPerson,
  createSetupState,
  createUpdateAdminSettingsResponse,
} from "@dopusk/contract/testing";
import type { Locale } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  mockServer.resetHandlers();
  resetMockState();
  window.sessionStorage.clear();
  window.localStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

function renderApp(initialPath: string) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return router;
}

describe("initial setup: step statuses, hints and count", () => {
  it("shows the catalog error before removing the last system owner and allows retry", async () => {
    const owner = createOwnerPerson();
    const system = createAdminSystemSummary({ owners: [owner] });
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/systems", () => HttpResponse.json({ items: [system] })),
      http.get(
        "*/api/admin/catalog",
        () =>
          HttpResponse.json(
            createErrorEnvelope("forbidden", { details: { reason: "visibility" } }),
            {
              status: 403,
            },
          ),
        { once: true },
      ),
      http.get("*/api/admin/catalog", () => HttpResponse.json({ items: [] })),
    );

    renderApp("/admin/setup?step=people");

    const remove = await screen.findByRole("button", { name: `Remove owner: ${owner.fullName}` });
    fireEvent.click(remove);

    const message = "No access: hidden by the visibility setting";
    expect(await screen.findByText(message)).toBeDefined();
    expect(screen.queryByRole("alertdialog")).toBeNull();

    fireEvent.click(remove);

    expect(await screen.findByRole("alertdialog")).toBeDefined();
    expect(screen.queryByText(message)).toBeNull();
  });

  it("shows 4 numbered steps, a distinct summary, and incomplete hints before sign-in is saved", async () => {
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/settings", () =>
        HttpResponse.json(createAdminSettingsResponse({ revision: 1 })),
      ),
      http.get("*/api/admin/setup", () =>
        HttpResponse.json(
          createSetupState({
            openSteps: 3,
            systems: { total: 2, ready: 1 },
            catalog: { entitlements: 0, notRequestable: 0, withoutOwners: 4, bySystem: [] },
            admins: 1,
          }),
        ),
      ),
    );

    renderApp("/admin/setup?step=sign-in");

    await screen.findByText("Step 1 of 4 · Sign-in and language");
    expect(screen.queryByText(/Step 1 of 5/)).toBeNull();

    const list = screen.getByRole("list", { name: "Setup steps" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(5);

    const signInItem = items[0] as HTMLElement;
    expect(signInItem.getAttribute("aria-current")).toBe("step");
    expect(signInItem.querySelector(".nd.n")).not.toBeNull();
    expect(signInItem.querySelector(".nd.d")).toBeNull();
    expect(await within(signInItem).findByText("save or confirm settings")).toBeDefined();

    const systemsItem = items[1] as HTMLElement;
    expect(await within(systemsItem).findByText("ready: 1 of 2")).toBeDefined();

    const importItem = items[2] as HTMLElement;
    expect(within(importItem).getByText("catalog is empty")).toBeDefined();

    const peopleItem = items[3] as HTMLElement;
    expect(
      within(peopleItem).getByText("need a second admin · access items without an owner: 4"),
    ).toBeDefined();

    const summaryItem = items[4] as HTMLElement;
    expect(summaryItem.querySelector(".nd")).toBeNull();
  });

  it("marks sign-in done after saving settings and shows both check and border when current and done", async () => {
    let settings = createAdminSettingsResponse({ revision: 1 });
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/settings", () => HttpResponse.json(settings)),
      http.put("*/api/admin/settings", async ({ request }) => {
        const body = (await request.json()) as {
          settings?: { defaultLanguage?: Locale };
          revision?: number;
        };
        const updated = createUpdateAdminSettingsResponse({
          revision: (body.revision ?? 1) + 1,
          settings: {
            ...settings.settings,
            defaultLanguage: body.settings?.defaultLanguage ?? settings.settings.defaultLanguage,
          },
        });
        settings = {
          ...settings,
          settings: updated.settings,
          revision: updated.revision,
        };
        return HttpResponse.json(updated);
      }),
      http.get("*/api/admin/setup", () =>
        HttpResponse.json(
          createSetupState({
            openSteps: 1,
            systems: { total: 2, ready: 2 },
            catalog: { entitlements: 5, notRequestable: 0, withoutOwners: 0, bySystem: [] },
            admins: 1,
          }),
        ),
      ),
    );

    const router = renderApp("/admin/setup?step=sign-in");

    await screen.findByRole("heading", { name: "Default language" });
    fireEvent.click(screen.getByRole("button", { name: "Russian" }));
    fireEvent.click(
      (await screen.findAllByRole("button", { name: "Save and continue" }))[0] as HTMLElement,
    );

    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(router.state.location.search).toMatchObject({ step: "systems" }));

    const listOnSystems = screen.getByRole("list", { name: "Setup steps" });
    const itemsOnSystems = within(listOnSystems).getAllByRole("listitem");
    expect(itemsOnSystems[0]?.querySelector(".nd.d")).not.toBeNull();
    expect(
      within(itemsOnSystems[0] as HTMLElement).queryByText("save or confirm settings"),
    ).toBeNull();

    // Step 2 (systems) is both done and current: checkmark (.d) and accent border (.n) together.
    expect(itemsOnSystems[1]?.getAttribute("aria-current")).toBe("step");
    expect(itemsOnSystems[1]?.querySelector(".nd.d.n")).not.toBeNull();

    // Going back to step 1 preserves the checkmark alongside the current border.
    await router.navigate({ to: "/admin/setup", search: { step: "sign-in" } });
    await screen.findByText("Step 1 of 4 · Sign-in and language");
    const itemsBackOnSignIn = within(
      screen.getByRole("list", { name: "Setup steps" }),
    ).getAllByRole("listitem");
    expect(itemsBackOnSignIn[0]?.getAttribute("aria-current")).toBe("step");
    expect(itemsBackOnSignIn[0]?.querySelector(".nd.d.n")).not.toBeNull();
    expect(itemsBackOnSignIn[1]?.querySelector(".nd.d")).not.toBeNull();
    expect(itemsBackOnSignIn[2]?.querySelector(".nd.d")).not.toBeNull();
  });

  it("marks sign-in done when explicitly confirmed via Continue and reflects status in summary", async () => {
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/settings", () =>
        HttpResponse.json(createAdminSettingsResponse({ revision: 1 })),
      ),
      http.get("*/api/admin/setup", () =>
        HttpResponse.json(
          createSetupState({
            openSteps: 2,
            systems: { total: 2, ready: 1 },
            catalog: { entitlements: 5, notRequestable: 0, withoutOwners: 0, bySystem: [] },
            admins: 1,
          }),
        ),
      ),
    );

    const router = renderApp("/admin/setup?step=summary");
    const signInSummaryRow = (
      await screen.findByText("Sign-in and language", { selector: ".setup-facts .b" })
    ).closest(".setup-row") as HTMLElement;
    expect(within(signInSummaryRow).getByText("Not done")).toBeDefined();
    expect(screen.getByText("Summary", { selector: ".m-inline" })).toBeDefined();
    expect(screen.queryByText(/Step 5 of 5/)).toBeNull();

    await router.navigate({ to: "/admin/setup", search: { step: "sign-in" } });
    await screen.findByRole("heading", { name: "Default language" });
    fireEvent.click((await screen.findAllByRole("button", { name: "Continue" }))[0] as HTMLElement);

    await waitFor(() => expect(router.state.location.search).toMatchObject({ step: "systems" }));
    const items = within(screen.getByRole("list", { name: "Setup steps" })).getAllByRole(
      "listitem",
    );
    expect(items[0]?.querySelector(".nd.d")).not.toBeNull();

    await router.navigate({ to: "/admin/setup", search: { step: "summary" } });
    const updatedRow = (
      await screen.findByText("Sign-in and language", { selector: ".setup-facts .b" })
    ).closest(".setup-row") as HTMLElement;
    expect(within(updatedRow).getByText("Done")).toBeDefined();
  });

  it("keeps confirmation while the wizard is open when storage rejects writes", async () => {
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/settings", () =>
        HttpResponse.json(createAdminSettingsResponse({ revision: 1 })),
      ),
    );
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Storage unavailable");
    });

    const router = renderApp("/admin/setup?step=sign-in");
    await screen.findByRole("heading", { name: "Default language" });
    fireEvent.click((await screen.findAllByRole("button", { name: "Continue" }))[0] as HTMLElement);
    await waitFor(() => expect(router.state.location.search).toMatchObject({ step: "systems" }));
    const items = within(screen.getByRole("list", { name: "Setup steps" })).getAllByRole(
      "listitem",
    );
    expect(items[0]?.getAttribute("data-done")).toBe("true");

    await router.navigate({ to: "/admin/setup", search: { step: "summary" } });
    const row = (
      await screen.findByText("Sign-in and language", { selector: ".setup-facts .b" })
    ).closest(".setup-row") as HTMLElement;
    expect(within(row).getByText("Done")).toBeDefined();
  });

  it("asks before finishing when the displayed sign-in step is open", async () => {
    let completionRequests = 0;
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/settings", () =>
        HttpResponse.json(createAdminSettingsResponse({ revision: 1 })),
      ),
      http.get("*/api/admin/setup", () =>
        HttpResponse.json(
          createSetupState({
            openSteps: 0,
            systems: { total: 1, ready: 1 },
            catalog: { entitlements: 1, notRequestable: 0, withoutOwners: 0, bySystem: [] },
            admins: 2,
          }),
        ),
      ),
      http.post("*/api/admin/setup/complete", () => {
        completionRequests += 1;
        return new HttpResponse(null, { status: 500 });
      }),
    );

    renderApp("/admin/setup?step=summary");
    const row = (
      await screen.findByText("Sign-in and language", { selector: ".setup-facts .b" })
    ).closest(".setup-row") as HTMLElement;
    await within(row).findByText("Not done");
    fireEvent.click(screen.getAllByRole("button", { name: "Finish setup" })[0] as HTMLElement);
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Finish setup with open steps: 1?")).toBeDefined();
    expect(completionRequests).toBe(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Finish setup" }));
    await waitFor(() => expect(completionRequests).toBe(1));
  });

  it("keeps the admin on sign-in until usage statistics are answered", async () => {
    const base = createAdminSettingsResponse({ revision: 1 });
    let settings: AdminSettingsResponse = {
      ...base,
      settings: { ...base.settings, telemetry: { enabled: null } },
      telemetry: { ...base.telemetry, reason: "unanswered" },
    };
    let sent: unknown;
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/settings", () => HttpResponse.json(settings)),
      http.put("*/api/admin/settings", async ({ request }) => {
        const body = (await request.json()) as {
          settings?: { telemetry?: { enabled: boolean } };
          revision?: number;
        };
        sent = body.settings?.telemetry;
        const updated = createUpdateAdminSettingsResponse({
          revision: (body.revision ?? 1) + 1,
          settings: { ...settings.settings, telemetry: { enabled: false } },
        });
        settings = { ...settings, settings: updated.settings, revision: updated.revision };
        return HttpResponse.json(updated);
      }),
      http.get("*/api/admin/setup", () =>
        HttpResponse.json(
          createSetupState({
            openSteps: 1,
            systems: { total: 2, ready: 2 },
            catalog: { entitlements: 5, notRequestable: 0, withoutOwners: 0, bySystem: [] },
            admins: 1,
          }),
        ),
      ),
    );

    const router = renderApp("/admin/setup?step=sign-in");
    const send = await screen.findByRole("radio", { name: "Send anonymous usage reports" });
    const dontSend = screen.getByRole("radio", { name: "Don’t send" });
    expect(send.getAttribute("aria-checked")).toBe("false");
    expect(dontSend.getAttribute("aria-checked")).toBe("false");

    fireEvent.click((await screen.findAllByRole("button", { name: "Continue" }))[0] as HTMLElement);
    await screen.findByText("Choose whether to send usage reports");
    expect(router.state.location.search).toMatchObject({ step: "sign-in" });

    fireEvent.click(dontSend);
    fireEvent.click(
      (await screen.findAllByRole("button", { name: "Save and continue" }))[0] as HTMLElement,
    );
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(router.state.location.search).toMatchObject({ step: "systems" }));
    expect(sent).toEqual({ enabled: false });
  });
});
