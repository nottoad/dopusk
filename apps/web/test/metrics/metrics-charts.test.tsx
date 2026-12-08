import type { MetricsReportResponse } from "@dopusk/contract";
import { createMetricsReport } from "@dopusk/contract/testing";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MetricsCharts } from "../../src/features/metrics/MetricsCharts";
import { I18nProvider } from "../../src/lib/i18n";

const DURATION_GROUPS = ["Request to grant", "Approval to grant", "Revocation"];

function renderCharts(overrides: Partial<MetricsReportResponse> = {}) {
  render(
    <I18nProvider initialLocale="en">
      <MetricsCharts report={{ ...createMetricsReport(), ...overrides }} />
    </I18nProvider>,
  );
}

const cards = () =>
  within(screen.getByRole("list", { name: "Key figures" })).getAllByRole("listitem");
const classes = (element: Element | null | undefined) => [...(element?.classList ?? [])];

afterEach(() => {
  cleanup();
});

describe("Metrics charts", () => {
  it("shows the shares of the four key figures", () => {
    renderCharts();
    const [request, access, coverage, manual] = cards();

    expect(cards()).toHaveLength(4);
    expect(request?.textContent).toMatch(/^Request to grant\S+Median/);
    expect(request?.textContent).toContain("90th percentile");
    expect(request?.textContent).toContain("Maximum");
    expect(request?.textContent).toContain("No baseline");

    expect(access?.textContent).toContain("33.3%");
    expect(access?.textContent).toContain("With expiry");
    expect(access?.textContent).toContain("14");
    expect(access?.textContent).toContain("28");
    expect(access?.textContent).toContain("No expiry");
    expect(access?.querySelectorAll(".sbar i")).toHaveLength(2);

    expect(coverage?.textContent).toContain("100%");
    expect(coverage?.textContent).toContain("30 of 30");
    expect(coverage?.querySelectorAll(".kpi-progress i")).toHaveLength(1);

    expect(manual?.textContent).toMatch(/^Manual steps0Per request/);
    expect(manual?.textContent).toContain("Catalog changes: 4");
  });

  it("leaves a share empty when there is nothing to take it from", () => {
    renderCharts({
      requestToGrantDuration: { medianMs: null, p90Ms: null, maxMs: null },
      activeGrants: { total: 0, withExpiry: 0, perpetual: 0 },
      approverCoverage: { requestTotal: 0, requestWithApprover: 0, importedTotal: 0 },
    });
    const [request, access, coverage] = cards();

    expect(request?.textContent).toContain("No baseline");
    expect(request?.textContent).toContain("90th percentile —");
    expect(access?.textContent).toContain("—");
    expect(access?.querySelector(".sbar")).toBeNull();
    expect(coverage?.textContent).toContain("—");
    expect(coverage?.querySelector(".kpi-progress")).toBeNull();
  });

  it("drops an empty share from the two-segment bar", () => {
    renderCharts({ activeGrants: { total: 42, withExpiry: 0, perpetual: 42 } });
    const access = cards()[1];
    expect(access?.textContent).toContain("0%");
    expect(access?.textContent).toContain("0 With expiry");
    const segments = access?.querySelectorAll(".sbar i");
    expect(segments).toHaveLength(1);
    expect(segments?.[0]?.classList.contains("ink")).toBe(false);
  });

  it("compares the request to grant median with its baseline", () => {
    renderCharts({
      requestToGrantDuration: { medianMs: 3_600_000, p90Ms: null, maxMs: null },
      baseline: { "requestToGrantDuration.medianMs": 7_200_000 },
    });
    expect(cards()[0]?.querySelector(".kpi-delta")?.textContent).toBe("−50% vs baseline");
    cleanup();

    renderCharts({
      requestToGrantDuration: { medianMs: 2_700_000, p90Ms: null, maxMs: null },
      baseline: { "requestToGrantDuration.medianMs": 1_800_000 },
    });
    expect(cards()[0]?.querySelector(".kpi-delta")?.textContent).toBe("+50% vs baseline");
    cleanup();

    // A zero baseline has no share to compare with, so the change is absolute.
    renderCharts({
      requestToGrantDuration: { medianMs: 900_000, p90Ms: null, maxMs: null },
      baseline: { "requestToGrantDuration.medianMs": 0 },
    });
    expect(cards()[0]?.querySelector(".kpi-delta")?.textContent).toMatch(/^\+.+ vs baseline$/);
  });

  it("stacks the drift kinds by week with a legend, an axis and week labels", () => {
    renderCharts({
      driftByWeek: [
        { weekStart: "2026-11-09", extra: 5, missing: 2, object: 0 },
        { weekStart: "2026-11-16", extra: 0, missing: 4, object: 1 },
        { weekStart: "2026-11-23", extra: 2, missing: 0, object: 3 },
      ],
    });

    const chart = screen.getByRole("img", {
      name: "Drift by week · Weeks: 3 · Drift items: 17",
    });
    const columns = [...chart.querySelectorAll(".mtr-col")];
    expect(columns.map((column) => column.querySelectorAll(".mtr-seg").length)).toEqual([2, 2, 2]);
    expect(classes(columns[0]?.children[0])).toContain("mtr-kind-extra");
    expect(classes(columns[0]?.children[1])).toContain("mtr-kind-missing");
    expect(classes(columns[1]?.children[1])).toContain("mtr-kind-object");
    // The tallest week has 7 items, so the axis ends at 8 with 4 in the middle.
    expect(chart.querySelector(".mtr-axis-y")?.textContent).toBe("840");
    expect(chart.querySelector(".mtr-axis-x")?.textContent).toBe("9 Nov16 Nov23 Nov");
    expect(
      chart.querySelector(
        '[title="Week of 16/11/2026 · extra access: 0 · missing access: 4 · group settings: 1"]',
      ),
    ).toBe(columns[1]);
    expect(screen.getByText("extra access")).toBeTruthy();
    expect(screen.getByText("missing access")).toBeTruthy();
    expect(screen.getByText("group settings")).toBeTruthy();
  });

  it("replaces the drift chart with a note when the period has no drift", () => {
    renderCharts({ driftByWeek: [] });
    expect(screen.getByText("No drift in this period")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("draws the durations of the three groups on one scale", () => {
    renderCharts();
    const rows = [...document.querySelectorAll(".mtr-dur")];
    expect(rows).toHaveLength(6);
    expect([...document.querySelectorAll(".mtr-group")].map((group) => group.textContent)).toEqual(
      DURATION_GROUPS,
    );
    // 45 s, 2 min and 15 s on the scale of the largest drawn duration of 2 min.
    const shares = rows
      .slice(0, 3)
      .map((row) => row.querySelector(".mtr-fill")?.getAttribute("style"));
    expect(shares).toEqual(["--mtr-share: 22.5%;", "--mtr-share: 60%;", "--mtr-share: 7.5%;"]);
    expect(screen.queryByTitle(/^Before: /)).toBeNull();
    expect(screen.queryByText("Before")).toBeNull();
  });

  it("marks the baseline on the bars that have one", () => {
    renderCharts({
      baseline: {
        "requestToGrantDuration.medianMs": 90_000,
        "approvalToGrantDuration.p90Ms": 10_000,
      },
    });
    const marks = screen.getAllByTitle(/^Before: /);
    const rows = [...document.querySelectorAll(".mtr-dur")];
    expect(marks).toHaveLength(2);
    expect(marks[0]?.closest(".mtr-dur")).toBe(rows[0]);
    expect(marks[1]?.closest(".mtr-dur")).toBe(rows[3]);
    expect(marks[0]?.getAttribute("style")).toBe("--mtr-share: 45%;");
    expect(screen.getByText("Before")).toBeTruthy();
  });

  it("replaces the durations with a note when the period has none", () => {
    renderCharts({
      requestToGrantDuration: { medianMs: null, p90Ms: null, maxMs: null },
      approvalToGrantDuration: { medianMs: null, p90Ms: null, maxMs: null },
      revocationDuration: { expiryMedianMs: null, offboardingMedianMs: null },
    });
    expect(screen.getByText("No completed requests or revocations in this period")).toBeTruthy();
    expect(document.querySelector(".mtr-dur")).toBeNull();
  });
});
