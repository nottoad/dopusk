import type { MetricsReportResponse } from "@dopusk/contract";
import { createMetricsReport } from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getMockScenario } from "./controller";

const MS_PER_DAY = 86_400_000;
const MS_PER_WEEK = 7 * MS_PER_DAY;
const DEFAULT_PERIOD_DAYS = 30;
const BASELINE_PREFIX = "baseline.";
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Drift weeks are written as of this week and moved to the current one, so they do not age out of
// the page's periods.
const AUTHORED_WEEK_MS = Date.parse("2026-11-23T00:00:00Z");

function moveToCurrentWeek(
  weeks: MetricsReportResponse["driftByWeek"],
): MetricsReportResponse["driftByWeek"] {
  const shiftMs = Math.floor((Date.now() - AUTHORED_WEEK_MS) / MS_PER_WEEK) * MS_PER_WEEK;
  return weeks.map((week) => ({
    ...week,
    weekStart: toUtcDateStr(Date.parse(week.weekStart) + shiftMs),
  }));
}

export const MOCK_METRICS_REPORT: MetricsReportResponse = createMetricsReport({
  requestToGrantDuration: { medianMs: 3_600_000, p90Ms: 26_400_000, maxMs: 259_200_000 },
  approvalToGrantDuration: { medianMs: 900_000, p90Ms: 7_200_000, maxMs: 28_800_000 },
  activeGrants: { total: 42, withExpiry: 14, perpetual: 28 },
  approverCoverage: { requestTotal: 30, requestWithApprover: 30, importedTotal: 12 },
  revocationDuration: { expiryMedianMs: 12_000, offboardingMedianMs: 1_500_000 },
  driftByWeek: moveToCurrentWeek([
    { weekStart: "2026-10-26", extra: 3, missing: 1, object: 0 },
    { weekStart: "2026-11-02", extra: 5, missing: 2, object: 0 },
    { weekStart: "2026-11-09", extra: 2, missing: 1, object: 0 },
    { weekStart: "2026-11-16", extra: 0, missing: 4, object: 0 },
    { weekStart: "2026-11-23", extra: 2, missing: 1, object: 1 },
  ]),
  catalogChangesCount: 4,
  importCounts: { orphans: 1, extra: 2 },
});

const MOCK_EMPTY_METRICS_REPORT: MetricsReportResponse = {
  period: { from: null, to: null },
  requestToGrantDuration: { medianMs: null, p90Ms: null, maxMs: null },
  approvalToGrantDuration: { medianMs: null, p90Ms: null, maxMs: null },
  activeGrants: { total: 0, withExpiry: 0, perpetual: 0 },
  approverCoverage: { requestTotal: 0, requestWithApprover: 0, importedTotal: 0 },
  revocationDuration: { expiryMedianMs: null, offboardingMedianMs: null },
  driftByWeek: [],
  catalogChangesCount: 0,
  importCounts: { orphans: 0, extra: 0 },
  manualStepsPerRequest: 0,
};

function parseDayStart(raw: string | null): number | null {
  if (!raw) return null;
  const ms = ISO_DATE_RE.test(raw) ? Date.parse(`${raw}T00:00:00.000Z`) : Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function toUtcDateStr(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function roundScaled(value: number, scale: number): number {
  return Math.round(value * scale);
}

export function createMetricsMockHandlers(report: MetricsReportResponse = MOCK_METRICS_REPORT) {
  return [
    http.get("*/api/metrics/report", ({ request }) => {
      const scenario = getMockScenario();
      if (scenario !== "default" && scenario !== "empty") return undefined;

      const sp = new URL(request.url).searchParams;
      const nowDayStart = Math.floor(Date.now() / MS_PER_DAY) * MS_PER_DAY;
      const toExclusive = (parseDayStart(sp.get("to")) ?? nowDayStart) + MS_PER_DAY;
      const from = parseDayStart(sp.get("from")) ?? toExclusive - DEFAULT_PERIOD_DAYS * MS_PER_DAY;
      const period = {
        from: new Date(from).toISOString(),
        to: new Date(toExclusive - 1).toISOString(),
      };

      if (scenario === "empty") {
        return HttpResponse.json({ ...MOCK_EMPTY_METRICS_REPORT, period });
      }

      // Counts follow the period length relative to the default 30 days; drift weeks start inside it.
      const scale =
        Math.max(1, Math.round((toExclusive - from) / MS_PER_DAY)) / DEFAULT_PERIOD_DAYS;
      const baseline: Record<string, number> = {};
      for (const [key, value] of sp.entries()) {
        const trimmed = value.trim();
        if (!key.startsWith(BASELINE_PREFIX) || trimmed === "") continue;
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed) && parsed >= 0) {
          baseline[key.slice(BASELINE_PREFIX.length)] = parsed;
        }
      }
      const fromDay = toUtcDateStr(from);

      return HttpResponse.json({
        ...report,
        period,
        activeGrants: {
          total: roundScaled(report.activeGrants.total, scale),
          withExpiry: roundScaled(report.activeGrants.withExpiry, scale),
          perpetual: roundScaled(report.activeGrants.perpetual, scale),
        },
        approverCoverage: {
          requestTotal: roundScaled(report.approverCoverage.requestTotal, scale),
          requestWithApprover: roundScaled(report.approverCoverage.requestWithApprover, scale),
          importedTotal: roundScaled(report.approverCoverage.importedTotal, scale),
        },
        driftByWeek: report.driftByWeek.filter((week) => week.weekStart >= fromDay),
        catalogChangesCount: roundScaled(report.catalogChangesCount, scale),
        importCounts: {
          orphans: roundScaled(report.importCounts.orphans, scale),
          extra: roundScaled(report.importCounts.extra, scale),
        },
        ...(Object.keys(baseline).length > 0 ? { baseline } : {}),
      });
    }),
  ];
}
