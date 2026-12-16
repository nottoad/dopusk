import {
  createAdminSettingsResponse,
  createAuditEvent,
  createMeResponse,
} from "@dopusk/contract/testing";
import { translate } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { getResponse, HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { formatAuditRowBriefDetails } from "../../src/features/audit/auditFormat";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { browserMockHandlers } from "../../src/mocks/registry";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

const CHECKBOX = { name: "Allow agents to act through MCP" };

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

function openSettings(agentsEnabled: boolean) {
  const response = createAdminSettingsResponse({
    revision: 7,
    settings: { ...createAdminSettingsResponse().settings, agentsEnabled },
  });
  const sent: unknown[] = [];
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
    http.get("*/api/admin/settings", () => HttpResponse.json(response)),
    http.put("*/api/admin/settings", async ({ request }) => {
      sent.push(await request.json());
      return HttpResponse.json({
        settings: { ...response.settings, agentsEnabled: !agentsEnabled },
        revision: 8,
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
  return sent;
}

function toggle(control: HTMLElement) {
  const native = control.parentElement?.querySelector<HTMLInputElement>("input[type=checkbox]");
  if (!native) throw new Error("Missing native checkbox");
  fireEvent.click(native);
}

// The row appears with default values first, so wait until the server value is applied.
async function findSwitch(checked: boolean) {
  await screen.findByText("Allow agents");
  const control = screen.getByRole("checkbox", CHECKBOX);
  await waitFor(() => expect(control.getAttribute("aria-checked")).toBe(String(checked)));
  return control;
}

describe("Settings: allow agents", () => {
  it.each([false, true])("shows the server value %s without marking it changed", async (value) => {
    openSettings(value);

    await findSwitch(value);

    expect(screen.queryByText(/Unsaved changes/)).toBeNull();
    expect(screen.queryByText(/Current value/)).toBeNull();
  });

  it("confirms the change and saves only agentsEnabled with the current revision", async () => {
    const sent = openSettings(false);
    const control = await findSwitch(false);

    toggle(control);
    await screen.findByText("Unsaved changes: 1");
    expect(screen.getByText("Not saved. Current value: Off")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("alertdialog");
    const row = within(dialog).getByRole("row", { name: /Allow agents/ });
    expect(
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toEqual(["Allow agents", "Off", "On"]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByText("Unsaved changes: 1")).toBeNull());
    expect(sent).toEqual([{ revision: 7, settings: { agentsEnabled: true } }]);
    expect(screen.getByRole("checkbox", CHECKBOX).getAttribute("aria-checked")).toBe("true");
  });

  it("drops the change when the box is switched back before saving", async () => {
    openSettings(true);
    const control = await findSwitch(true);

    toggle(control);
    await screen.findByText("Unsaved changes: 1");
    toggle(control);

    await waitFor(() => expect(screen.queryByText(/Unsaved changes/)).toBeNull());
    expect(screen.queryByText(/Current value/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(control.getAttribute("aria-checked")).toBe("true");
  });
});

async function callDevMock(method: "GET" | "PUT", path: string, body?: unknown) {
  const response = await getResponse(
    browserMockHandlers,
    new Request(`http://localhost${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }),
  );
  if (!response?.ok) throw new Error(`Mock refused: ${method} ${path}`);
  return response.json();
}

describe("Dev mocks: allow agents", () => {
  it("serve one value to the settings screen and the agent keys panel", async () => {
    const readBoth = async () => ({
      screen: (await callDevMock("GET", "/api/admin/settings")).settings.agentsEnabled,
      panel: (await callDevMock("GET", "/api/settings/effective")).agentsEnabled,
    });
    const start = await readBoth();
    expect(start.panel).toBe(start.screen);

    const { revision } = await callDevMock("GET", "/api/admin/settings");
    await callDevMock("PUT", "/api/admin/settings", {
      revision,
      settings: { agentsEnabled: !start.screen },
    });

    expect(await readBoth()).toEqual({ screen: !start.screen, panel: !start.screen });
  });
});

describe("Audit: allow agents", () => {
  it("names the changed field instead of showing its key", () => {
    const event = createAuditEvent({
      action: "settings.changed",
      objectType: "setting",
      details: { before: { agentsEnabled: false }, after: { agentsEnabled: true } },
    });

    const result = formatAuditRowBriefDetails(event, "en", (key, params) =>
      translate("en", key, params),
    );

    expect(result).toContain("Allow agents: No → Yes");
    expect(result).not.toContain("agentsEnabled");
  });
});
