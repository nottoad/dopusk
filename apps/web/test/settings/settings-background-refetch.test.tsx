import type { AdminSettings, UpdateAdminSettingsBody } from "@dopusk/contract";
import {
  createAdminSettingsResponse,
  createErrorEnvelope,
  createMeResponse,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";
import { settingsKeys } from "../../src/services/settings";

const AGENTS = "Allow agents to act through MCP";
const IDENTITIES = "Allow creating service identities";
const OFFBOARDING = "Require a second admin to approve offboarding";
const CONFLICT_BANNER = /Another admin changed the settings/;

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

interface HeldRequest {
  phase: "before" | "after";
  arrived: () => void;
  gate: Promise<void>;
}

function openSettings(initial: Partial<AdminSettings>) {
  const server = {
    settings: { ...createAdminSettingsResponse().settings, ...initial },
    revision: 7,
  };
  const sent: UpdateAdminSettingsBody[] = [];
  let heldPut: HeldRequest | null = null;
  let heldGet: HeldRequest | null = null;
  const saveElsewhere = (change: Partial<AdminSettings>) => {
    server.settings = { ...server.settings, ...change };
    server.revision += 1;
  };
  const readSettings = () =>
    createAdminSettingsResponse({
      ...server,
      updatedAt: "2026-01-02T00:00:00.000Z",
      updatedBy: { id: 2, login: "editor", fullName: `Settings editor ${server.revision}` },
    });
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
    http.get("*/api/admin/settings", async () => {
      const hold = heldGet;
      heldGet = null;
      if (hold?.phase === "before") {
        hold.arrived();
        await hold.gate;
      }
      const snapshot = readSettings();
      if (hold?.phase === "after") {
        hold.arrived();
        await hold.gate;
      }
      return HttpResponse.json(snapshot);
    }),
    http.put("*/api/admin/settings", async ({ request }) => {
      const body = (await request.json()) as UpdateAdminSettingsBody;
      sent.push(body);
      const hold = heldPut;
      heldPut = null;
      if (hold?.phase === "before") {
        hold.arrived();
        await hold.gate;
      }
      if (body.revision !== server.revision) {
        return HttpResponse.json(createErrorEnvelope("conflict", {}, "stale_revision"), {
          status: 409,
        });
      }
      server.settings = { ...server.settings, ...(body.settings as Partial<AdminSettings>) };
      server.revision += 1;
      const saved = {
        settings: server.settings,
        revision: server.revision,
        updatedAt: "2026-01-02T00:00:00.000Z",
        updatedBy: { id: 1, login: "admin", fullName: "Admin Person" },
      };
      if (hold?.phase === "after") {
        hold.arrived();
        await hold.gate;
      }
      return HttpResponse.json(saved);
    }),
  );

  const queryClient = createQueryClient({ retry: false });
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/admin/settings"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );

  return {
    sent,
    saveElsewhere,
    startBackgroundRefetch: () => queryClient.invalidateQueries({ queryKey: settingsKeys.admin }),
    // The settings key is what the telemetry save invalidates; every query is what a decision in
    // the approvals block of the page invalidates.
    async refetchInBackground(
      change?: Partial<AdminSettings>,
      scope: "settings" | "every query" = "settings",
    ) {
      if (change) saveElsewhere(change);
      await act(async () => {
        await queryClient.invalidateQueries(
          scope === "settings" ? { queryKey: settingsKeys.admin } : undefined,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
    // Holds the next save: "before" until the server has seen the request, "after" until it has
    // committed the change, so the response reaches the browser later than any read.
    holdNextPut(phase: HeldRequest["phase"]) {
      const gate = Promise.withResolvers<void>();
      const reached = Promise.withResolvers<void>();
      heldPut = { phase, arrived: reached.resolve, gate: gate.promise };
      return { reached: reached.promise, release: gate.resolve };
    },
    holdNextGet(phase: HeldRequest["phase"]) {
      const gate = Promise.withResolvers<void>();
      const reached = Promise.withResolvers<void>();
      heldGet = { phase, arrived: reached.resolve, gate: gate.promise };
      return { reached: reached.promise, release: gate.resolve };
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

function unsavedBar(count: number) {
  return within(screen.getByRole("region", { name: `Unsaved changes: ${count}` }));
}

async function reload() {
  const [button] = await screen.findAllByRole("button", { name: "Reload" });
  if (!button) throw new Error("Missing Reload button");
  fireEvent.click(button);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Reload" })).toBeNull());
}

async function save() {
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  const dialog = await screen.findByRole("alertdialog");
  const rules = within(dialog)
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell")[0]?.textContent);
  fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
  return rules;
}

describe("Settings: background refetch with a new revision", () => {
  it("keeps the unsaved edit, shows the conflict notice and sends nothing before Reload", async () => {
    const { sent, refetchInBackground } = openSettings({
      agentsEnabled: false,
      serviceIdentitiesEnabled: false,
    });
    await waitForSettings(AGENTS, false);

    toggle(AGENTS);
    await refetchInBackground({ serviceIdentitiesEnabled: true });

    expect(isChecked(AGENTS)).toBe(true);
    expect(isChecked(IDENTITIES)).toBe(false);
    await screen.findByText(CONFLICT_BANNER);
    expect(unsavedBar(1).queryByText("Reload the settings first")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(sent).toEqual([]);
  });

  it("never sends another administrator's field with its old value before Reload", async () => {
    const { sent, refetchInBackground } = openSettings({
      agentsEnabled: false,
      serviceIdentitiesEnabled: false,
    });
    await waitForSettings(AGENTS, false);

    toggle(AGENTS);
    await refetchInBackground({ serviceIdentitiesEnabled: true });
    await screen.findByText(CONFLICT_BANNER);
    const form = field("Extension window").form;
    if (!form) throw new Error("Missing settings form");
    // Enter submits the form although Save is replaced by Reload.
    fireEvent.submit(form);
    const dialog = screen.queryByRole("alertdialog");
    if (dialog) {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    }

    for (const body of sent) {
      expect(body.revision).toBe(7);
      expect(body.settings).toEqual({ agentsEnabled: true });
    }
  });

  it("takes the other field after Reload and saves only the edited one against the new revision", async () => {
    const { sent, refetchInBackground } = openSettings({
      agentsEnabled: false,
      serviceIdentitiesEnabled: false,
    });
    await waitForSettings(AGENTS, false);

    toggle(AGENTS);
    await refetchInBackground({ serviceIdentitiesEnabled: true });
    await screen.findByText(CONFLICT_BANNER);
    await reload();

    expect(isChecked(AGENTS)).toBe(true);
    expect(isChecked(IDENTITIES)).toBe(true);
    expect(screen.queryByText(CONFLICT_BANNER)).toBeNull();
    expect(await save()).toEqual(["Allow agents"]);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ revision: 8, settings: { agentsEnabled: true } });
  });

  it("takes the fresh values without a notice when nothing was edited", async () => {
    const { refetchInBackground } = openSettings({ serviceIdentitiesEnabled: false });
    await waitForSettings(IDENTITIES, false);

    await refetchInBackground({ serviceIdentitiesEnabled: true });

    await waitFor(() => expect(isChecked(IDENTITIES)).toBe(true));
    expect(screen.queryByText(CONFLICT_BANNER)).toBeNull();
    expect(screen.queryByRole("region", { name: /Unsaved changes/ })).toBeNull();
  });

  it("changes nothing when the refetch brings the same revision", async () => {
    const { refetchInBackground } = openSettings({ agentsEnabled: false });
    await waitForSettings(AGENTS, false);

    toggle(AGENTS);
    await refetchInBackground();

    expect(isChecked(AGENTS)).toBe(true);
    expect(screen.queryByText(CONFLICT_BANNER)).toBeNull();
    expect(unsavedBar(1).queryByRole("button", { name: "Save" })).not.toBeNull();
  });

  it("keeps an unreadable draft before and after Reload", async () => {
    const { sent, refetchInBackground } = openSettings({
      offboardingRequiresApproval: false,
      recertificationDueDays: 14,
    });
    await waitForSettings(OFFBOARDING, false);
    await waitFor(() => expect(field("Review deadline").value).toBe("14"));

    fireEvent.change(field("Review deadline"), { target: { value: "x" } });
    await refetchInBackground({ offboardingRequiresApproval: true });

    await screen.findByText(CONFLICT_BANNER);
    expect(field("Review deadline").value).toBe("x");
    expect(isChecked(OFFBOARDING)).toBe(false);

    await reload();

    expect(field("Review deadline").value).toBe("x");
    expect(isChecked(OFFBOARDING)).toBe(true);
    fireEvent.click(unsavedBar(1).getByRole("button", { name: "Save" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sent).toEqual([]);
  });

  it("takes the server state when the edits are reset", async () => {
    const { sent, refetchInBackground } = openSettings({
      agentsEnabled: false,
      serviceIdentitiesEnabled: false,
    });
    await waitForSettings(AGENTS, false);

    toggle(AGENTS);
    await refetchInBackground({ serviceIdentitiesEnabled: true });
    await screen.findByText(CONFLICT_BANNER);
    fireEvent.click(unsavedBar(1).getByRole("button", { name: "Reset" }));

    expect(screen.queryByText(CONFLICT_BANNER)).toBeNull();
    expect(isChecked(AGENTS)).toBe(false);
    expect(isChecked(IDENTITIES)).toBe(true);
    expect(screen.queryByRole("region", { name: /Unsaved changes/ })).toBeNull();

    toggle(AGENTS);
    expect(await save()).toEqual(["Allow agents"]);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ revision: 8, settings: { agentsEnabled: true } });
  });
});

describe("Settings: background refetch around the own save", () => {
  it.each(["settings", "every query"] as const)(
    "shows no conflict when a read of the saved revision beats the save response (%s)",
    async (scope) => {
      const { sent, holdNextPut, refetchInBackground } = openSettings({ agentsEnabled: false });
      await waitForSettings(AGENTS, false);

      toggle(AGENTS);
      const put = holdNextPut("after");
      await save();
      await put.reached;
      await refetchInBackground(undefined, scope);

      expect(screen.queryByText(CONFLICT_BANNER)).toBeNull();
      put.release();
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

      expect(screen.queryByText(CONFLICT_BANNER)).toBeNull();
      expect(isChecked(AGENTS)).toBe(true);
      expect(screen.queryByRole("region", { name: /Unsaved changes/ })).toBeNull();

      toggle(AGENTS);
      expect(await save()).toEqual(["Allow agents"]);
      await waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1]).toEqual({ revision: 8, settings: { agentsEnabled: false } });
    },
  );

  it("shows no conflict when the save response beats a read of the saved revision", async () => {
    const { holdNextPut, refetchInBackground } = openSettings({ agentsEnabled: false });
    await waitForSettings(AGENTS, false);

    toggle(AGENTS);
    const put = holdNextPut("after");
    await save();
    await put.reached;
    put.release();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await refetchInBackground();

    expect(screen.queryByText(CONFLICT_BANNER)).toBeNull();
    expect(isChecked(AGENTS)).toBe(true);
    expect(screen.queryByRole("region", { name: /Unsaved changes/ })).toBeNull();
  });

  it("takes another administrator's later save when its read beats the save response", async () => {
    const { sent, holdNextPut, refetchInBackground } = openSettings({
      agentsEnabled: false,
      serviceIdentitiesEnabled: false,
    });
    await waitForSettings(AGENTS, false);

    toggle(AGENTS);
    const put = holdNextPut("after");
    await save();
    await put.reached;
    await refetchInBackground({ serviceIdentitiesEnabled: true });
    put.release();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    await waitFor(() => expect(isChecked(IDENTITIES)).toBe(true));
    expect(isChecked(AGENTS)).toBe(true);
    expect(screen.queryByText(CONFLICT_BANNER)).toBeNull();
    expect(screen.queryByRole("region", { name: /Unsaved changes/ })).toBeNull();

    toggle(AGENTS);
    expect(await save()).toEqual(["Allow agents"]);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({ revision: 9, settings: { agentsEnabled: false } });
  });

  it("shows the conflict when another administrator saved before the refused own save", async () => {
    const { sent, holdNextPut, refetchInBackground } = openSettings({
      agentsEnabled: false,
      serviceIdentitiesEnabled: false,
    });
    await waitForSettings(AGENTS, false);

    toggle(AGENTS);
    const put = holdNextPut("before");
    await save();
    await put.reached;
    await refetchInBackground({ serviceIdentitiesEnabled: true });
    put.release();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    await screen.findByText(CONFLICT_BANNER);
    expect(isChecked(AGENTS)).toBe(true);
    expect(isChecked(IDENTITIES)).toBe(false);
    await reload();

    expect(isChecked(IDENTITIES)).toBe(true);
    expect(await save()).toEqual(["Allow agents"]);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({ revision: 8, settings: { agentsEnabled: true } });
  });
});

describe("Settings: background refetch after the edit is undone", () => {
  it("takes the next revision and saves against it once the only edit is undone by hand", async () => {
    const { sent, refetchInBackground } = openSettings({
      agentsEnabled: false,
      serviceIdentitiesEnabled: false,
      extensionWindowDays: 7,
    });
    await waitForSettings(AGENTS, false);

    toggle(AGENTS);
    await refetchInBackground({ serviceIdentitiesEnabled: true });
    await screen.findByText(CONFLICT_BANNER);
    toggle(AGENTS);
    await refetchInBackground({ extensionWindowDays: 10 });

    await waitFor(() => expect(field("Extension window").value).toBe("10"));
    expect(isChecked(IDENTITIES)).toBe(true);
    expect(screen.queryByText(CONFLICT_BANNER)).toBeNull();

    toggle(AGENTS);
    expect(screen.queryByText(CONFLICT_BANNER)).toBeNull();
    expect(await save()).toEqual(["Allow agents"]);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ revision: 9, settings: { agentsEnabled: true } });
  });

  it("takes the revision it was waiting for as soon as the only edit is undone by hand", async () => {
    const { sent, refetchInBackground } = openSettings({
      agentsEnabled: false,
      serviceIdentitiesEnabled: false,
    });
    await waitForSettings(AGENTS, false);

    toggle(AGENTS);
    await refetchInBackground({ serviceIdentitiesEnabled: true });
    await screen.findByText(CONFLICT_BANNER);
    toggle(AGENTS);

    await waitFor(() => expect(screen.queryByText(CONFLICT_BANNER)).toBeNull());
    expect(isChecked(AGENTS)).toBe(false);
    expect(isChecked(IDENTITIES)).toBe(true);
    expect(screen.queryByRole("region", { name: /Unsaved changes/ })).toBeNull();

    toggle(AGENTS);
    expect(await save()).toEqual(["Allow agents"]);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ revision: 8, settings: { agentsEnabled: true } });
  });
});

describe("Settings: a read that finishes after the form base has changed", () => {
  it.each([
    ["undo", "before"],
    ["undo", "after"],
    ["reset", "before"],
    ["reset", "after"],
  ] as const)(
    "keeps the newest server value after %s and a new edit %s the Reload response",
    async (discard, editTiming) => {
      const { sent, refetchInBackground, holdNextGet, saveElsewhere } = openSettings({
        agentsEnabled: false,
        extensionWindowDays: 7,
      });
      await waitForSettings(AGENTS, false);
      await waitFor(() => expect(field("Extension window").value).toBe("7"));

      toggle(AGENTS);
      await refetchInBackground({ extensionWindowDays: 8 });
      await screen.findByText(CONFLICT_BANNER);
      const read = holdNextGet("before");
      try {
        fireEvent.click(unsavedBar(1).getByRole("button", { name: "Reload" }));
        await read.reached;

        if (discard === "reset") {
          fireEvent.click(unsavedBar(1).getByRole("button", { name: "Reset" }));
        } else {
          toggle(AGENTS);
        }
        await waitFor(() => expect(field("Extension window").value).toBe("8"));
        expect(isChecked(AGENTS)).toBe(false);
        expect(screen.queryByText(CONFLICT_BANNER)).toBeNull();

        if (editTiming === "before") toggle(AGENTS);
        saveElsewhere({ extensionWindowDays: 9 });
      } finally {
        read.release();
      }

      await screen.findByRole("link", { name: "Settings editor 9" });
      if (editTiming === "after") toggle(AGENTS);

      await save();
      await waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toEqual({ revision: 9, settings: { agentsEnabled: true } });
      expect(field("Extension window").value).toBe("9");
    },
  );

  it("keeps the confirmed revision when an older background response arrives after PUT", async () => {
    const { sent, startBackgroundRefetch, holdNextGet } = openSettings({
      agentsEnabled: false,
      serviceIdentitiesEnabled: false,
    });
    await waitForSettings(AGENTS, false);

    toggle(AGENTS);
    const read = holdNextGet("after");
    const background = startBackgroundRefetch();
    try {
      await read.reached;
      await save();
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(isChecked(AGENTS)).toBe(true);
    } finally {
      await act(async () => {
        read.release();
        await background;
      });
    }

    await screen.findByRole("link", { name: "Settings editor 7" });
    toggle(IDENTITIES);
    await save();
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({ revision: 8, settings: { serviceIdentitiesEnabled: true } });
    expect(isChecked(AGENTS)).toBe(true);
    expect(screen.queryByText(CONFLICT_BANNER)).toBeNull();
  });
});
