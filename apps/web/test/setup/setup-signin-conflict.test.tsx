import type { AdminSettings, TelemetryStatus, UpdateAdminSettingsBody } from "@dopusk/contract";
import {
  createAdminSettingsResponse,
  createErrorEnvelope,
  createMeResponse,
  createUpdateAdminSettingsResponse,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

const REGISTRATION = "Who can sign in for the first time";
const OPEN = "Everyone the sign-in service lets in";
const RUSSIAN = "Russian";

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

function openSignIn(telemetryEnabled: boolean | null = true) {
  let server = createAdminSettingsResponse({ revision: 7 });
  server.settings.telemetry = { enabled: telemetryEnabled };
  server.telemetry.reason = "config";
  const sent: UpdateAdminSettingsBody[] = [];

  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
    http.get("*/api/admin/settings", () => HttpResponse.json(server)),
    http.put("*/api/admin/settings", async ({ request }) => {
      const body = (await request.json()) as UpdateAdminSettingsBody;
      sent.push(body);
      if (body.revision !== server.revision) {
        return HttpResponse.json(createErrorEnvelope("conflict", {}, "stale_revision"), {
          status: 409,
        });
      }

      const { defaultLanguage, registration, telemetry } = body.settings;
      const updated = createUpdateAdminSettingsResponse({
        revision: server.revision + 1,
        settings: {
          ...server.settings,
          defaultLanguage: defaultLanguage ?? server.settings.defaultLanguage,
          registration: { ...server.settings.registration, ...registration },
          telemetry: telemetry ?? server.settings.telemetry,
        },
      });
      server = { ...server, ...updated };
      return HttpResponse.json(updated);
    }),
  );

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/admin/setup?step=sign-in"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );

  return {
    router,
    sent,
    saveElsewhere(settings: Partial<AdminSettings>, telemetry?: Partial<TelemetryStatus>) {
      server = {
        ...server,
        settings: { ...server.settings, ...settings },
        revision: server.revision + 1,
        telemetry: { ...server.telemetry, ...telemetry },
      };
    },
  };
}

async function clickAction(name: string) {
  fireEvent.click((await screen.findAllByRole("button", { name }))[0] as HTMLElement);
}

async function save() {
  await clickAction("Save and continue");
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
}

async function saveIntoConflictAndReload() {
  await save();
  await clickAction("Reload");
  await waitFor(() => expect(screen.queryAllByRole("button", { name: "Reload" })).toHaveLength(0));
}

describe("initial setup: sign-in settings revision conflict", () => {
  it("loads the other admin's registration mode and retries with only the edited language", async () => {
    const { router, sent, saveElsewhere } = openSignIn();
    fireEvent.click(await screen.findByRole("button", { name: RUSSIAN }));
    saveElsewhere({ registration: { mode: "open", allowedDomains: ["example.com"] } });

    await saveIntoConflictAndReload();
    expect.soft(screen.getByRole("combobox", { name: REGISTRATION }).textContent).toBe(OPEN);
    expect(screen.getByRole("button", { name: RUSSIAN }).getAttribute("aria-pressed")).toBe("true");

    await save();
    await waitFor(() => expect(router.state.location.search).toMatchObject({ step: "systems" }));
    expect(sent).toEqual([
      { revision: 7, settings: { defaultLanguage: "ru" } },
      { revision: 8, settings: { defaultLanguage: "ru" } },
    ]);
  });

  it("loads the other admin's language and retries with only the edited registration mode", async () => {
    const { router, sent, saveElsewhere } = openSignIn();
    fireEvent.click(await screen.findByRole("combobox", { name: REGISTRATION }));
    const option = await screen.findByRole("option", { name: OPEN });
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    saveElsewhere({ defaultLanguage: "ru" });

    await saveIntoConflictAndReload();
    expect(screen.getByRole("combobox", { name: REGISTRATION }).textContent).toBe(OPEN);
    expect
      .soft(screen.getByRole("button", { name: RUSSIAN }).getAttribute("aria-pressed"))
      .toBe("true");

    await save();
    await waitFor(() => expect(router.state.location.search).toMatchObject({ step: "systems" }));
    expect(sent).toEqual([
      { revision: 7, settings: { registration: { mode: "open" } } },
      { revision: 8, settings: { registration: { mode: "open" } } },
    ]);
  });

  it("continues without another PUT when the other admin saved the same language", async () => {
    const { router, sent, saveElsewhere } = openSignIn();
    fireEvent.click(await screen.findByRole("button", { name: RUSSIAN }));
    saveElsewhere({ defaultLanguage: "ru" });

    await saveIntoConflictAndReload();
    expect(screen.getByRole("button", { name: RUSSIAN }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryAllByRole("button", { name: "Save and continue" })).toHaveLength(0);

    await clickAction("Continue");
    await waitFor(() => expect(router.state.location.search).toMatchObject({ step: "systems" }));
    expect(sent).toEqual([{ revision: 7, settings: { defaultLanguage: "ru" } }]);
  });

  it("loads the other admin's telemetry consent and leaves it out of the retry", async () => {
    const { router, sent, saveElsewhere } = openSignIn(null);
    fireEvent.click(await screen.findByRole("button", { name: RUSSIAN }));
    saveElsewhere({ telemetry: { enabled: true } }, { status: "notice", reason: undefined });

    await saveIntoConflictAndReload();
    const send = screen.getByRole("radio", { name: "Send anonymous usage reports" });
    expect(send.getAttribute("aria-checked")).toBe("true");

    await save();
    await waitFor(() => expect(router.state.location.search).toMatchObject({ step: "systems" }));
    expect(sent).toEqual([
      { revision: 7, settings: { defaultLanguage: "ru" } },
      { revision: 8, settings: { defaultLanguage: "ru" } },
    ]);
  });
});
