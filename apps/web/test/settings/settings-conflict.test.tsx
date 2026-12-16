import type { AdminSettings, UpdateAdminSettingsBody } from "@dopusk/contract";
import {
  createAdminSettingsResponse,
  createErrorEnvelope,
  createMeResponse,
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

const AGENTS = "Allow agents to act through MCP";
const IDENTITIES = "Allow creating service identities";
const OFFBOARDING = "Require a second admin to approve offboarding";
const RECERTIFICATION = "Enable recertification";

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
});

afterAll(() => {
  mockServer.close();
});

type FlatSettings = Partial<Omit<AdminSettings, "approvals" | "terms" | "registration">>;

function openSettings(initial: FlatSettings) {
  const server = {
    settings: { ...createAdminSettingsResponse().settings, ...initial },
    revision: 7,
  };
  const sent: UpdateAdminSettingsBody[] = [];
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
    http.get("*/api/admin/settings", () =>
      HttpResponse.json(createAdminSettingsResponse({ ...server })),
    ),
    http.put("*/api/admin/settings", async ({ request }) => {
      const body = (await request.json()) as UpdateAdminSettingsBody;
      sent.push(body);
      if (body.revision !== server.revision) {
        return HttpResponse.json(createErrorEnvelope("conflict", {}, "stale_revision"), {
          status: 409,
        });
      }
      server.settings = { ...server.settings, ...(body.settings as FlatSettings) };
      server.revision += 1;
      return HttpResponse.json({
        settings: server.settings,
        revision: server.revision,
        updatedAt: "2026-01-02T00:00:00.000Z",
        updatedBy: { id: 1, login: "admin", fullName: "Admin Person" },
      });
    }),
  );

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/admin/settings"] }),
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
    sent,
    saveElsewhere(change: FlatSettings) {
      server.settings = { ...server.settings, ...change };
      server.revision += 1;
    },
  };
}

function isChecked(name: string): boolean {
  return screen.getByRole("checkbox", { name }).getAttribute("aria-checked") === "true";
}

function toggle(name: string) {
  const control = screen.getByRole("checkbox", { name });
  const native = control.parentElement?.querySelector<HTMLInputElement>("input[type=checkbox]");
  if (!native) throw new Error("Missing native checkbox");
  fireEvent.click(native);
}

function field(name: string): HTMLInputElement {
  return screen.getByRole<HTMLInputElement>("textbox", { name });
}

// Controls appear with default values first, so wait until the server value is applied.
async function waitForSettings(name: string, checked: boolean) {
  await screen.findByRole("checkbox", { name });
  await waitFor(() => expect(isChecked(name)).toBe(checked));
}

async function openSaveDialog() {
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  const dialog = await screen.findByRole("alertdialog");
  const rules = within(dialog)
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell")[0]?.textContent);
  return { dialog, rules };
}

async function save() {
  const { dialog, rules } = await openSaveDialog();
  fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
  return rules;
}

async function reload() {
  const [button] = await screen.findAllByRole("button", { name: "Reload" });
  if (!button) throw new Error("Missing Reload button");
  fireEvent.click(button);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Reload" })).toBeNull());
}

async function saveIntoConflictAndReload() {
  await save();
  await reload();
}

describe("Settings: saving again after a revision conflict", () => {
  it.each([true, false])(
    "takes the other administrator's Allow agents change over the old value %s",
    async (before) => {
      const { sent, saveElsewhere } = openSettings({
        agentsEnabled: before,
        serviceIdentitiesEnabled: false,
      });
      await waitForSettings(AGENTS, before);

      toggle(IDENTITIES);
      saveElsewhere({ agentsEnabled: !before });
      await saveIntoConflictAndReload();

      await waitFor(() => expect(isChecked(AGENTS)).toBe(!before));
      expect(isChecked(IDENTITIES)).toBe(true);
      expect(await save()).toEqual(["Service identity creation"]);
      await waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1]).toEqual({ revision: 8, settings: { serviceIdentitiesEnabled: true } });
    },
  );

  it("keeps the edited Allow agents box and takes the other field from the server", async () => {
    const { sent, saveElsewhere } = openSettings({
      agentsEnabled: false,
      serviceIdentitiesEnabled: false,
    });
    await waitForSettings(AGENTS, false);

    toggle(AGENTS);
    saveElsewhere({ serviceIdentitiesEnabled: true });
    await saveIntoConflictAndReload();

    await waitFor(() => expect(isChecked(IDENTITIES)).toBe(true));
    expect(isChecked(AGENTS)).toBe(true);
    expect(await save()).toEqual(["Allow agents"]);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({ revision: 8, settings: { agentsEnabled: true } });
  });

  it("has nothing left to save when the other administrator made the same change", async () => {
    const { sent, saveElsewhere } = openSettings({ agentsEnabled: false });
    await waitForSettings(AGENTS, false);

    toggle(AGENTS);
    saveElsewhere({ agentsEnabled: true });
    await saveIntoConflictAndReload();

    await waitFor(() => expect(screen.queryByText(/Unsaved changes/)).toBeNull());
    expect(screen.queryByText(/Current value/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(isChecked(AGENTS)).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("does not undo neighbouring checkboxes and numbers changed elsewhere", async () => {
    const { sent, saveElsewhere } = openSettings({
      serviceIdentitiesEnabled: false,
      offboardingRequiresApproval: false,
      recertificationEnabled: false,
      recertificationPeriodDays: 90,
      recertificationDueDays: 14,
      autoCancelDays: 14,
    });
    await waitForSettings(IDENTITIES, false);
    await waitFor(() => expect(field("Campaign interval").value).toBe("90"));

    toggle(IDENTITIES);
    fireEvent.change(field("Review deadline"), { target: { value: "7" } });
    saveElsewhere({
      offboardingRequiresApproval: true,
      recertificationEnabled: true,
      recertificationPeriodDays: 30,
      autoCancelDays: 21,
    });
    await saveIntoConflictAndReload();

    await waitFor(() => expect(isChecked(OFFBOARDING)).toBe(true));
    expect(isChecked(RECERTIFICATION)).toBe(true);
    expect(field("Campaign interval").value).toBe("30");
    expect(field("Review deadline").value).toBe("7");
    expect(await save()).toEqual(["Service identity creation", "Review deadline"]);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({
      revision: 8,
      settings: { serviceIdentitiesEnabled: true, recertificationDueDays: 7 },
    });
  });
});
