import {
  createAdminSettings,
  createAdminSettingsResponse,
  createMeResponse,
} from "@dopusk/contract/testing";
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

const VALIDATION_ERROR = /^(Enter a whole number|Enter at least one positive number)/;
const LEAVE_DIALOG = { name: "Leave without saving?" };

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
});

afterAll(() => mockServer.close());

async function openSettings() {
  const response = createAdminSettingsResponse({
    revision: 7,
    settings: createAdminSettings({
      autoCancelDays: 14,
      extensionWindowDays: 14,
      recertificationEnabled: true,
      recertificationPeriodDays: 120,
      recertificationDueDays: 14,
      terms: {
        standard: { perpetualDefault: false, defaultDays: 90, maxDays: 180, reminderDays: [14] },
        privileged: { perpetualDefault: false, defaultDays: 30, reminderDays: [7] },
      },
    }),
  });
  const putSettings = vi.fn(() => new HttpResponse(null, { status: 500 }));
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
    http.get("*/api/admin/settings", () => HttpResponse.json(response)),
    http.put("*/api/admin/settings", putSettings),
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

  await waitFor(() => expect(textbox("Campaign interval").value).toBe("120"));
  return { putSettings, router };
}

function textbox(name: string, scope: Pick<typeof screen, "getByRole"> = screen) {
  return scope.getByRole<HTMLInputElement>("textbox", { name });
}

function rowFor(element: HTMLElement) {
  const row = element.closest(".li");
  if (!(row instanceof HTMLElement)) throw new Error("Missing settings row");
  return row;
}

function termField(group: string, name: string) {
  return textbox(
    name,
    within(rowFor(screen.getByText(group, { selector: ".setting-option-label .b" }))),
  );
}

const invalidFields = [
  { group: "Standard", name: "Default duration, days", value: "abc" },
  { group: "Privileged", name: "Default duration, days", value: "" },
  { group: "Standard", name: "Maximum, days", value: "0" },
  { group: "Privileged", name: "Maximum, days", value: "ninety" },
  { group: "Standard", name: "Remind before, days", value: "14, x" },
  { group: "Privileged", name: "Remind before, days", value: "0" },
  { group: "Requests", name: "Auto-cancel undecided requests", value: "-1" },
  { group: "Requests", name: "Extension window", value: "" },
  { group: "Recertification", name: "Campaign interval", value: "x" },
  { group: "Recertification", name: "Review deadline", value: "0" },
];

function followChangeHistory() {
  fireEvent.click(screen.getByRole("link", { name: "Change history" }));
}

describe("Settings: unreadable numeric drafts", () => {
  it.each(invalidFields)(
    "keeps $group / $name as an unsaved edit",
    async ({ group, name, value }) => {
      const { putSettings, router } = await openSettings();
      const input =
        group === "Standard" || group === "Privileged" ? termField(group, name) : textbox(name);
      const row = rowFor(input);
      fireEvent.change(input, { target: { value } });

      const bar = within(screen.getByRole("region", { name: "Unsaved changes: 1" }));
      expect(bar.queryByRole("button", { name: "Reset" })).not.toBeNull();
      expect(screen.queryByText(/Unsaved changes: 1\./, { selector: "p.lead" })).not.toBeNull();
      expect(row.querySelector(".sdot.now")).not.toBeNull();
      expect(within(row).queryByText(VALIDATION_ERROR)).toBeNull();

      fireEvent.click(bar.getByRole("button", { name: "Save" }));
      expect(within(row).queryByText(VALIDATION_ERROR)).not.toBeNull();
      expect(screen.queryByRole("alertdialog")).toBeNull();

      followChangeHistory();
      await screen.findByRole("alertdialog", LEAVE_DIALOG);
      expect(router.state.location.pathname).toBe("/admin/settings");
      expect(putSettings).not.toHaveBeenCalled();
    },
  );

  it("can leave after restoring an unset maximum", async () => {
    const { putSettings, router } = await openSettings();
    const input = termField("Privileged", "Maximum, days");
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "abc" } });
    fireEvent.change(input, { target: { value: "" } });

    expect(screen.queryByRole("region", { name: /Unsaved changes/ })).toBeNull();
    followChangeHistory();
    await waitFor(() => expect(router.state.location.pathname).toBe("/audit"));
    expect(screen.queryByRole("alertdialog", LEAVE_DIALOG)).toBeNull();
    expect(putSettings).not.toHaveBeenCalled();
  });

  it("blocks saving a valid edit alongside an unreadable one", async () => {
    const { putSettings } = await openSettings();
    const invalid = textbox("Extension window");
    fireEvent.change(invalid, { target: { value: "" } });
    fireEvent.change(textbox("Auto-cancel undecided requests"), { target: { value: "21" } });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(within(rowFor(invalid)).queryByText(VALIDATION_ERROR)).not.toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(putSettings).not.toHaveBeenCalled();
  });
});
