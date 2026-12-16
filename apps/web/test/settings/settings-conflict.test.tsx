import type {
  AdminSettings,
  ClassTermPatch,
  ClassTermSetting,
  UpdateAdminSettingsBody,
} from "@dopusk/contract";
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
const PERPETUAL = "No expiry by default";
const DURATION = "Default duration, days";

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

type FlatSettings = Partial<Omit<AdminSettings, "approvals" | "registration" | "terms">>;

function mergeTerm(term: ClassTermSetting, patch?: ClassTermPatch): ClassTermSetting {
  return {
    ...term,
    ...patch,
    maxDays: patch?.maxDays === null ? undefined : (patch?.maxDays ?? term.maxDays),
  };
}

function openSettings(initial: Partial<AdminSettings>) {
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
      const { terms, ...flatPatch } = body.settings;
      server.settings = {
        ...server.settings,
        ...(flatPatch as FlatSettings),
        terms: {
          standard: mergeTerm(server.settings.terms.standard, terms?.standard),
          privileged: mergeTerm(server.settings.terms.privileged, terms?.privileged),
        },
      };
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
    saveElsewhere(change: Partial<AdminSettings>) {
      server.settings = { ...server.settings, ...change };
      server.revision += 1;
    },
  };
}

function isChecked(name: string, scope: Pick<typeof screen, "getByRole"> = screen): boolean {
  return scope.getByRole("checkbox", { name }).getAttribute("aria-checked") === "true";
}

function toggle(name: string, scope: Pick<typeof screen, "getByRole"> = screen) {
  const control = scope.getByRole("checkbox", { name });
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

describe.each([
  { accessClass: "standard", title: "Standard" },
  { accessClass: "privileged", title: "Privileged" },
] as const)("Settings: $accessClass duration", ({ accessClass, title }) => {
  function termGroup() {
    const group = screen.getByText(title, { selector: ".setting-option-label .b" }).closest(".li");
    if (!(group instanceof HTMLElement)) throw new Error("Missing duration group");
    return within(group);
  }

  function duration() {
    return termGroup().getByRole<HTMLInputElement>("textbox", { name: DURATION });
  }

  function terms(perpetualDefault: boolean, defaultDays?: number): AdminSettings["terms"] {
    const base = createAdminSettingsResponse().settings.terms;
    return {
      ...base,
      [accessClass]: { ...base[accessClass], perpetualDefault, defaultDays },
    };
  }

  async function enableFiniteTerm(defaultDays?: number) {
    await screen.findByText(title, { selector: ".setting-option-label .b" });
    await waitFor(() => {
      expect(isChecked(PERPETUAL, termGroup())).toBe(true);
      expect(duration().value).toBe(String(defaultDays ?? 30));
    });
    toggle(PERPETUAL, termGroup());
  }

  it("takes the fresh duration and saves only the locally changed expiry mode", async () => {
    const { sent, saveElsewhere } = openSettings({ terms: terms(true, 90) });
    await enableFiniteTerm(90);
    saveElsewhere({ terms: terms(true, 45) });

    await saveIntoConflictAndReload();

    expect(isChecked(PERPETUAL, termGroup())).toBe(false);
    expect(duration().value).toBe("45");
    expect(await save()).toEqual([`${title} · Default duration`]);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({
      revision: 8,
      settings: { terms: { [accessClass]: { perpetualDefault: false } } },
    });
  });

  it("takes the fresh duration and offers no save when the expiry mode already matches", async () => {
    const { sent, saveElsewhere } = openSettings({ terms: terms(true, 90) });
    await enableFiniteTerm(90);
    saveElsewhere({ terms: terms(false, 45) });

    await saveIntoConflictAndReload();

    expect(isChecked(PERPETUAL, termGroup())).toBe(false);
    expect(duration().value).toBe("45");
    expect(screen.queryByText(/Unsaved changes/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    const form = duration().form;
    if (!form) throw new Error("Missing settings form");
    fireEvent.submit(form);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("keeps and saves the explicitly edited duration after a conflict", async () => {
    const { sent, saveElsewhere } = openSettings({ terms: terms(true, 90) });
    await enableFiniteTerm(90);
    fireEvent.change(duration(), { target: { value: "60" } });
    saveElsewhere({ terms: terms(true, 45) });

    await saveIntoConflictAndReload();

    expect(duration().value).toBe("60");
    expect(await save()).toEqual([`${title} · Default duration`]);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({
      revision: 8,
      settings: { terms: { [accessClass]: { perpetualDefault: false, defaultDays: 60 } } },
    });
  });

  it("saves the form's suggested duration after Reload when the server has no duration", async () => {
    const { sent, saveElsewhere } = openSettings({ terms: terms(true) });
    await enableFiniteTerm();
    saveElsewhere({ offboardingRequiresApproval: true });

    await saveIntoConflictAndReload();

    expect(isChecked(PERPETUAL, termGroup())).toBe(false);
    expect(duration().value).toBe("30");
    expect(isChecked(OFFBOARDING)).toBe(true);
    expect(await save()).toEqual([`${title} · Default duration`]);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({
      revision: 8,
      settings: { terms: { [accessClass]: { perpetualDefault: false, defaultDays: 30 } } },
    });
  });

  it("saves an entered duration on the first attempt when the server has no duration", async () => {
    const { sent } = openSettings({ terms: terms(true) });
    await enableFiniteTerm();
    fireEvent.change(duration(), { target: { value: "14" } });

    expect(await save()).toEqual([`${title} · Default duration`]);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      revision: 7,
      settings: { terms: { [accessClass]: { perpetualDefault: false, defaultDays: 14 } } },
    });
  });
});
