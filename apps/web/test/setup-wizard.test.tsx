import {
  createAdminSettingsResponse,
  createMeResponse,
  createSetupCompletion,
  createSetupState,
  createTaskResponse,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  getCheckedStepStatuses,
  SETUP_DEFERRED_STORAGE_KEY,
  shouldAutoOpenSetup,
} from "../src/features/setup/setupModel";
import { getNavGroups } from "../src/features/shell/navigation";
import { isJobNotPickedUp, useJobPoll } from "../src/features/tasks/useJobPoll";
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
  window.sessionStorage.clear();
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

function mockAdminWithSetupOpen(openSteps = 2) {
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
    http.get("*/api/admin/settings", () =>
      HttpResponse.json(createAdminSettingsResponse({ revision: 2 })),
    ),
    http.get("*/api/admin/setup", () =>
      HttpResponse.json(
        createSetupState(
          openSteps === 0
            ? {
                openSteps,
                systems: { total: 2, ready: 2 },
                catalog: { entitlements: 15, notRequestable: 0, withoutOwners: 0, bySystem: [] },
                admins: 2,
              }
            : { openSteps },
        ),
      ),
    ),
  );
}

describe("initial setup: navigation and auto-open", () => {
  it("shows the menu item with the open-step counter only to an admin while setup is open", () => {
    const admin = createMeResponse({ role: "admin" });
    const adminGroup = (setupOpenSteps?: number) =>
      getNavGroups(admin, 0, setupOpenSteps).find((group) => group.id === "admin");

    const open = adminGroup(2);
    expect(open?.items[0]).toMatchObject({ id: "setup", badgeCount: 2, badgeTone: "warn" });
    expect(adminGroup(0)?.items[0]).toMatchObject({ id: "setup", badgeCount: undefined });
    expect(adminGroup(undefined)?.items.some((item) => item.id === "setup")).toBe(false);

    const owner = createMeResponse({ role: "user", owns: [10] });
    expect(getNavGroups(owner, 0, 2).some((group) => group.id === "admin")).toBe(false);
  });

  it("opens the wizard only for an admin on a bare / once per session while setup is open", () => {
    const base = { isAdmin: true, completed: false, deferred: false, hasSearch: false };
    expect(shouldAutoOpenSetup(base)).toBe(true);
    expect(shouldAutoOpenSetup({ ...base, isAdmin: false })).toBe(false);
    expect(shouldAutoOpenSetup({ ...base, completed: true })).toBe(false);
    expect(shouldAutoOpenSetup({ ...base, completed: undefined })).toBe(false);
    expect(shouldAutoOpenSetup({ ...base, deferred: true })).toBe(false);
    expect(shouldAutoOpenSetup({ ...base, hasSearch: true })).toBe(false);
  });

  it("redirects a bare / to the wizard, then leaves later visits to / alone", async () => {
    mockAdminWithSetupOpen(2);
    const router = renderApp("/");

    await waitFor(() => expect(router.state.location.pathname).toBe("/admin/setup"));
    expect(window.sessionStorage.getItem(SETUP_DEFERRED_STORAGE_KEY)).toBe("1");

    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => expect(within(nav).getByText("Initial setup")).toBeDefined());
    expect(within(nav).getByText("2")).toBeDefined();

    fireEvent.click(screen.getByRole("link", { name: "Not now" }));
    await screen.findByRole("heading", { name: "My access" });
    expect(router.state.location.pathname).toBe("/access");

    await router.navigate({ to: "/" });
    await screen.findByRole("heading", { name: "Home" });
    expect(router.state.location.pathname).toBe("/");
  });

  it("opens legacy extension links in My access without opening the wizard", async () => {
    mockAdminWithSetupOpen(2);
    const router = renderApp("/?extend=7");

    await screen.findByRole("heading", { name: "My access" });
    await waitFor(() => expect(screen.getByText("Initial setup")).toBeDefined());
    expect(router.state.location.href).toBe("/access?extend=7");
    expect(window.sessionStorage.getItem(SETUP_DEFERRED_STORAGE_KEY)).toBeNull();
  });
});

describe("initial setup: summary step", () => {
  it("asks before finishing with open steps and stores completion on confirm", async () => {
    mockAdminWithSetupOpen(2);
    let completed = 0;
    mockServer.use(
      http.post("*/api/admin/setup/complete", () => {
        completed += 1;
        return HttpResponse.json(createSetupCompletion());
      }),
    );
    renderApp("/admin/setup?step=summary");
    const signInRow = (
      await screen.findByText("Sign-in and language", { selector: ".setup-facts .b" })
    ).closest(".setup-row") as HTMLElement;
    await within(signInRow).findByText("Done");

    fireEvent.click(
      (await screen.findAllByRole("button", { name: "Finish setup" }))[0] as HTMLElement,
    );
    await screen.findByText("Finish setup with open steps: 2?");
    expect(completed).toBe(0);

    const dialog = screen.getByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Finish setup" }));
    await waitFor(() => expect(completed).toBe(1));
    await screen.findByText("Initial setup finished");
  });

  it("finishes without a dialog when no step is open", async () => {
    mockAdminWithSetupOpen(0);
    let completed = 0;
    mockServer.use(
      http.post("*/api/admin/setup/complete", () => {
        completed += 1;
        return HttpResponse.json(createSetupCompletion());
      }),
    );
    renderApp("/admin/setup?step=summary");
    const signInRow = (
      await screen.findByText("Sign-in and language", { selector: ".setup-facts .b" })
    ).closest(".setup-row") as HTMLElement;
    await within(signInRow).findByText("Done");

    fireEvent.click(
      (await screen.findAllByRole("button", { name: "Finish setup" }))[0] as HTMLElement,
    );
    await waitFor(() => expect(completed).toBe(1));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("shows the failure on the screen when finishing without a dialog fails", async () => {
    mockAdminWithSetupOpen(0);
    mockServer.use(
      http.post("*/api/admin/setup/complete", () =>
        HttpResponse.json({ code: "internal", message: "Internal error" }, { status: 500 }),
      ),
    );
    renderApp("/admin/setup?step=summary");
    const signInRow = (
      await screen.findByText("Sign-in and language", { selector: ".setup-facts .b" })
    ).closest(".setup-row") as HTMLElement;
    await within(signInRow).findByText("Done");

    fireEvent.click(
      (await screen.findAllByRole("button", { name: "Finish setup" }))[0] as HTMLElement,
    );
    await screen.findByRole("alert");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByText("Initial setup finished")).toBeNull();
  });

  it("derives step statuses from the setup facts like the server does", () => {
    const state = createSetupState({
      openSteps: 0,
      systems: { total: 2, ready: 2 },
      catalog: { entitlements: 3, notRequestable: 0, withoutOwners: 0, bySystem: [] },
      admins: 2,
    });
    expect(getCheckedStepStatuses(state)).toEqual({
      systems: "done",
      import: "done",
      people: "done",
    });
    expect(getCheckedStepStatuses({ ...state, systems: { total: 0, ready: 0 } }).systems).toBe(
      "open",
    );
    expect(getCheckedStepStatuses({ ...state, admins: 1 }).people).toBe("open");
    expect(
      getCheckedStepStatuses({ ...state, catalog: { ...state.catalog, withoutOwners: 1 } }).people,
    ).toBe("open");
  });
});

describe("job polling: worker did not pick up the job", () => {
  function wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        {children}
      </QueryClientProvider>
    );
  }

  it("reports a job still queued with no attempts when polling gives up", async () => {
    mockServer.use(
      http.get("*/api/tasks/:id", () =>
        HttpResponse.json(createTaskResponse({ status: "queued", attempts: 0 })),
      ),
    );
    const onError = vi.fn();
    renderHook(
      () =>
        useJobPoll({
          taskId: 5,
          pollIntervalsMs: [10, 10],
          maxDurationMs: 60,
          onError,
        }),
      { wrapper },
    );

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0]?.[2]).toMatchObject({ notPickedUp: true });
  });

  it("does not blame the worker when the job was attempted", async () => {
    mockServer.use(
      http.get("*/api/tasks/:id", () =>
        HttpResponse.json(createTaskResponse({ status: "queued", attempts: 2 })),
      ),
    );
    const onError = vi.fn();
    renderHook(
      () => useJobPoll({ taskId: 5, pollIntervalsMs: [10, 10], maxDurationMs: 60, onError }),
      { wrapper },
    );

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0]?.[2]).toMatchObject({ notPickedUp: false });
    expect(isJobNotPickedUp(createTaskResponse({ status: "queued", attempts: 2 }))).toBe(false);
  });
});
