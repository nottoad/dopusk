import { AUDIT_ACTIONS } from "@dopusk/contract";
import { createAuditEvent, createMeResponse } from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

const CORRELATION_ID = "0b6d3f5e-7c1a-4f4e-9a52-3d9f1c2a8e10";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
});
afterAll(() => mockServer.close());

function renderAudit(path: string): string[] {
  const urls: string[] = [];
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
    ),
    http.get("*/api/audit", ({ request }) => {
      urls.push(request.url);
      return HttpResponse.json({ items: [createAuditEvent()], nextCursor: null });
    }),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return urls;
}

async function findToolbar(): Promise<HTMLElement> {
  return waitFor(() => {
    const found = document.querySelector<HTMLElement>(".panel-h.tools");
    if (!found) throw new Error("toolbar not rendered yet");
    return found;
  });
}

describe("@dopusk/web audit filter toolbar", () => {
  it("shows search, Period and Action in one row and keeps the rare filters behind Filters", async () => {
    renderAudit("/audit");
    const toolbar = await findToolbar();

    expect(within(toolbar).getByRole("searchbox", { name: "Filter by actor login" })).toBeTruthy();
    expect(within(toolbar).getByRole("combobox", { name: /Period/ }).textContent).toContain(
      "7 days",
    );
    expect(within(toolbar).getByRole("combobox", { name: /Action/ })).toBeTruthy();
    expect(within(toolbar).getByRole("button", { name: "Filters" })).toBeTruthy();
    expect(within(toolbar).queryByRole("button", { name: "Reset filters" })).toBeNull();
    expect(within(toolbar).queryByLabelText("Actor type")).toBeNull();
    expect(within(toolbar).queryByLabelText("Object type")).toBeNull();
    expect(within(toolbar).queryByLabelText("Object ID")).toBeNull();
    expect(toolbar.querySelector(":scope > form, :scope > .acts")).toBeNull();
  });

  it("offers Reset only while a filter is active and counts it on Filters", async () => {
    renderAudit(`/audit?period=30d&action=${AUDIT_ACTIONS[0]}`);
    const toolbar = await findToolbar();

    expect(within(toolbar).getByRole("button", { name: /^Filters/ }).textContent).toBe(
      "Filters · 2",
    );
    fireEvent.click(within(toolbar).getByRole("button", { name: "Reset filters" }));

    await waitFor(() =>
      expect(within(toolbar).queryByRole("button", { name: "Reset filters" })).toBeNull(),
    );
    expect(within(toolbar).getByRole("button", { name: "Filters" })).toBeTruthy();
    expect(within(toolbar).getByRole("combobox", { name: /Period/ }).textContent).toContain(
      "7 days",
    );
  });

  it("reaches Actor type, Object type and Object ID in the Filters drawer and applies them", async () => {
    const urls = renderAudit("/audit?period=all");
    const toolbar = await findToolbar();

    fireEvent.click(within(toolbar).getByRole("button", { name: /^Filters/ }));
    const drawer = await screen.findByRole("dialog", { name: "Filters" });
    expect(within(drawer).getByLabelText("Actor type")).toBeTruthy();
    expect(within(drawer).getByLabelText("Object type")).toBeTruthy();
    fireEvent.change(within(drawer).getByLabelText("Object ID"), { target: { value: "214" } });
    fireEvent.click(within(drawer).getByRole("button", { name: /^Show/ }));

    await waitFor(() => expect(urls.some((url) => url.includes("objectId=214"))).toBe(true));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Filters" })).toBeNull());
  });

  it("keeps the event-chain filter in the drawer and clears it from there", async () => {
    renderAudit(`/audit?correlationId=${CORRELATION_ID}`);
    const toolbar = await findToolbar();

    // The chain widens the effective period to all time, so it counts as a second filter.
    expect(within(toolbar).getByRole("button", { name: /^Filters/ }).textContent).toBe(
      "Filters · 2",
    );
    expect(within(toolbar).queryByText(/Event chain/)).toBeNull();

    fireEvent.click(within(toolbar).getByRole("button", { name: /^Filters/ }));
    const drawer = await screen.findByRole("dialog", { name: "Filters" });
    expect(within(drawer).getByText(/Event chain: 0b6d3f5e/)).toBeTruthy();
    fireEvent.click(within(drawer).getByRole("button", { name: "Clear chain filter" }));

    await waitFor(() =>
      expect(within(toolbar).getByRole("button", { name: "Filters" })).toBeTruthy(),
    );
  });
});
