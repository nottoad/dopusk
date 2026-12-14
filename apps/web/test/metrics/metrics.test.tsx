import { createMeResponse } from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildMetricsReportCsv } from "../../src/features/metrics/metricsFormat";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState, setMockScenario } from "../../src/mocks/controller";
import { createMetricsMockHandlers, MOCK_METRICS_REPORT } from "../../src/mocks/metrics";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

const CUSTOM_PERIOD = "period=custom&from=2026-11-01&to=2026-11-30";
const WEEK_EXTRA_INPUT = "Before: Drift by week: Week of 23/11/2026: extra access";

// The mock moves its drift weeks to the current one; the dates asserted here need the authored week.
vi.hoisted(() => {
  vi.setSystemTime(new Date("2026-11-27T12:40:00Z"));
});

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  vi.restoreAllMocks();
});

afterAll(() => {
  mockServer.close();
  vi.useRealTimers();
});

function useAdminMocks() {
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    ...createMetricsMockHandlers(),
  );
}

// Records the report requests before the mock answers them.
function captureReportRequests(): string[] {
  const urls: string[] = [];
  mockServer.use(
    http.get("*/api/metrics/report", ({ request }) => {
      urls.push(request.url);
      return undefined;
    }),
  );
  return urls;
}

function renderMetricsRoute(path: string) {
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
}

describe("@dopusk/web metrics report", () => {
  it("renders the before/after table from the mock report", async () => {
    useAdminMocks();
    renderMetricsRoute(`/admin/metrics?${CUSTOM_PERIOD}`);

    expect(await screen.findByText("Period: 01/11/2026–30/11/2026")).toBeTruthy();

    const medianRow = await screen.findByText("3,600,000").then((cell) => cell.closest("tr"));
    expect(medianRow).not.toBeNull();
    if (!medianRow) throw new Error("median row is not rendered");
    expect(within(medianRow).getByText("Median")).toBeTruthy();
    expect(within(medianRow).getByText("ms")).toBeTruthy();
    expect(
      within(medianRow).getByRole("spinbutton", { name: "Before: Request to grant: Median" }),
    ).toBeTruthy();

    // The key figures and charts above repeat the group names; the table keeps its own.
    const table = screen.getByRole("table");
    expect(within(table).getByText("Request to grant")).toBeTruthy();
    expect(within(table).getByText("Active access")).toBeTruthy();
    expect(within(table).getByText("No expiry")).toBeTruthy();
    expect(within(table).getByText("Drift by week")).toBeTruthy();
    expect(within(table).getByText("Week of 23/11/2026: extra access")).toBeTruthy();
    expect(within(table).getByText("Week of 23/11/2026: missing access")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download CSV" })).toBeTruthy();
  });

  it("shows the key figures and charts above the before/after table", async () => {
    useAdminMocks();
    renderMetricsRoute(`/admin/metrics?${CUSTOM_PERIOD}`);

    const cards = await screen.findByRole("list", { name: "Key figures" });
    expect(within(cards).getAllByRole("listitem")).toHaveLength(4);
    expect(screen.getByRole("heading", { name: "Drift by week" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Durations" })).toBeTruthy();
    expect(
      screen.getByRole("img", { name: "Drift by week · Weeks: 4 · Drift items: 18" }),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("table")).getByText("Week of 23/11/2026: extra access"),
    ).toBeTruthy();
  });

  it("names each before input with its group so the two duration groups stay distinct", async () => {
    useAdminMocks();
    renderMetricsRoute(`/admin/metrics?${CUSTOM_PERIOD}`);

    expect(
      await screen.findByRole("spinbutton", { name: "Before: Request to grant: Median" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("spinbutton", { name: "Before: Approval to grant: Median" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("spinbutton", { name: "Before: Request to grant: 90th percentile" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("spinbutton", { name: "Before: Approval to grant: 90th percentile" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("spinbutton", { name: "Before: Request to grant: Maximum" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("spinbutton", { name: "Before: Approval to grant: Maximum" }),
    ).toBeTruthy();
    expect(screen.queryByRole("spinbutton", { name: "Before: Median" })).toBeNull();
  });

  it("treats from and to in the address as a custom period", async () => {
    useAdminMocks();
    renderMetricsRoute("/admin/metrics?from=2026-11-01&to=2026-11-30");

    expect(await screen.findByText("Period: 01/11/2026–30/11/2026")).toBeTruthy();
    expect(screen.getByLabelText("From")).toHaveProperty("value", "2026-11-01");
    expect(screen.getByLabelText("To")).toHaveProperty("value", "2026-11-30");
    expect(screen.getByRole("button", { name: "Reset filters" })).toBeTruthy();
  });

  it("shows the empty state instead of the table when the period has no data", async () => {
    setMockScenario("empty");
    useAdminMocks();
    renderMetricsRoute(`/admin/metrics?${CUSTOM_PERIOD}`);

    expect(await screen.findByText("No data for this period")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("list", { name: "Key figures" })).toBeNull();
  });

  it("builds one metric,before,after line per metric from the report", () => {
    const report = {
      ...MOCK_METRICS_REPORT,
      baseline: { "requestToGrantDuration.medianMs": 3_600_000, customNote: 7 },
    };
    const csv = buildMetricsReportCsv(report);
    const lines = csv.trimEnd().split("\n");

    expect(lines[0]).toBe("metric,before,after");
    expect(lines).toContain("driftByWeek.2026-11-23.object,,1");
    // 14 fixed metrics, 5 weeks x 3 lines, 4 fixed metrics, the header and the extra baseline key.
    expect(lines).toHaveLength(35);
    expect(lines).toContain("requestToGrantDuration.medianMs,3600000,3600000");
    expect(lines).toContain("activeGrants.withExpiry,,14");
    expect(lines).toContain("driftByWeek.2026-11-23.extra,,2");
    expect(lines).toContain("driftByWeek.2026-11-23.missing,,1");
    expect(lines).toContain("manualStepsPerRequest,,0");
    expect(lines.at(-1)).toBe("customNote,7,");
    expect(csv.endsWith("\n")).toBe(true);

    const quotedCsv = buildMetricsReportCsv({
      ...MOCK_METRICS_REPORT,
      baseline: { "a,b": 1, 'c"d': 2, "e\nf": 3, "g\rh": 4 },
    });
    expect(quotedCsv).toContain('"a,b",1,\n"c""d",2,\n"e\nf",3,\n"g\rh",4,\n');

    const emptyCsv = buildMetricsReportCsv({
      ...MOCK_METRICS_REPORT,
      requestToGrantDuration: { medianMs: null, p90Ms: null, maxMs: null },
      driftByWeek: [],
    });
    expect(emptyCsv).toContain("requestToGrantDuration.medianMs,,\n");
    expect(emptyCsv).not.toContain("driftByWeek.");
  });

  it("downloads the CSV with YYYY-MM-DD drift week keys and the baseline from the address", async () => {
    useAdminMocks();
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:metrics");
    let downloadName = "";
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloadName = this.download;
    });
    renderMetricsRoute(
      `/admin/metrics?${CUSTOM_PERIOD}&baseline.catalogChangesCount=9&baseline.driftByWeek.2026-11-23.extra=5`,
    );

    const download = await screen.findByRole("button", { name: "Download CSV" });
    await waitFor(() => expect(download.hasAttribute("disabled")).toBe(false));
    expect(screen.getByRole("spinbutton", { name: "Before: Catalog: Changes" })).toHaveProperty(
      "value",
      "9",
    );
    expect(screen.getByRole("spinbutton", { name: WEEK_EXTRA_INPUT })).toHaveProperty("value", "5");

    fireEvent.click(download);
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));

    const blob = createObjectURL.mock.calls[0]?.[0];
    if (!(blob instanceof Blob)) throw new Error("no CSV blob was created");
    const csv = await blob.text();
    expect(csv).toContain("catalogChangesCount,9,4\n");
    expect(csv).toContain("driftByWeek.2026-11-23.extra,5,2\n");
    expect(csv).toContain("driftByWeek.2026-11-23.missing,,1\n");
    expect(csv).toContain("driftByWeek.2026-11-23.object,,1\n");
    expect(csv).not.toMatch(/^driftByWeek\.(?!\d{4}-\d{2}-\d{2}\.)/m);
    expect(downloadName).toBe("metrics-report-2026-11-01-2026-11-30.csv");
  });

  it("sends a baseline typed for a drift week under its YYYY-MM-DD key", async () => {
    useAdminMocks();
    const reportUrls = captureReportRequests();
    renderMetricsRoute(`/admin/metrics?${CUSTOM_PERIOD}`);

    const extraInput = await screen.findByRole("spinbutton", { name: WEEK_EXTRA_INPUT });
    fireEvent.change(extraInput, { target: { value: "4" } });
    fireEvent.blur(extraInput);

    await waitFor(() =>
      expect(
        reportUrls.some((url) => url.includes("baseline.driftByWeek.2026-11-23.extra=4")),
      ).toBe(true),
    );
    expect(extraInput).toHaveProperty("value", "4");
  });

  it("keeps the filters in one toolbar row: Reset only while a filter is active, the rest behind Filters", async () => {
    useAdminMocks();
    renderMetricsRoute("/admin/metrics");

    const toolbar = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(".panel-h.tools");
      if (!found) throw new Error("toolbar not rendered yet");
      return found;
    });
    expect(within(toolbar).getByRole("combobox", { name: /Period/ })).toBeTruthy();
    expect(within(toolbar).queryByRole("button", { name: "Reset filters" })).toBeNull();
    expect(within(toolbar).getByRole("button", { name: "Filters" })).toBeTruthy();
    expect(toolbar.querySelector(":scope > .fld-filter, :scope > form, :scope > .acts")).toBeNull();
  });

  it("counts an active period on Filters and resets it from the toolbar", async () => {
    useAdminMocks();
    renderMetricsRoute("/admin/metrics?period=90d");

    const filtersButton = await screen.findByRole("button", { name: /^Filters/ });
    expect(filtersButton.textContent).toBe("Filters · 1");
    expect(screen.getByRole("combobox", { name: /Period/ }).textContent).toContain("90 days");

    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Reset filters" })).toBeNull());
    expect(screen.getByRole("button", { name: "Filters" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: /Period/ }).textContent).toContain("30 days");
  });

  it("opens every filter in the Filters drawer, including the dates of a custom period", async () => {
    useAdminMocks();
    renderMetricsRoute(`/admin/metrics?${CUSTOM_PERIOD}`);

    fireEvent.click(await screen.findByRole("button", { name: /^Filters/ }));
    const drawer = await screen.findByRole("dialog", { name: "Filters" });
    expect(within(drawer).getByLabelText("Period")).toBeTruthy();
    expect(within(drawer).getByLabelText("From")).toHaveProperty("value", "2026-11-01");
    expect(within(drawer).getByLabelText("To")).toHaveProperty("value", "2026-11-30");
  });
});
