import type { MetricsReportResponse } from "@dopusk/contract";
import { queryDateOrDatetimeSchema } from "@dopusk/contract";
import type { TranslationKey } from "@dopusk/i18n";
import { z } from "zod";
import type { MetricsReportParams } from "../../services/metrics";

// Baseline keys travel in the address in the API's own `baseline.<metric>=<number>` form.
const BASELINE_PREFIX = "baseline.";
// Mirrors the API's baseline key check.
const BASELINE_METRIC_RE = /^[a-zA-Z0-9._-]+$/;
const MS_PER_DAY = 86_400_000;

export const METRICS_PERIODS = ["7d", "30d", "90d", "custom"] as const;
export type MetricsPeriod = (typeof METRICS_PERIODS)[number];
export const DEFAULT_METRICS_PERIOD: MetricsPeriod = "30d";
const PERIOD_DAYS: Record<Exclude<MetricsPeriod, "custom">, number> = {
  "7d": 7,
  "30d": 30,
  "90d": 90,
};

export type MetricsSearch = {
  period?: MetricsPeriod;
  from?: string;
  to?: string;
  [key: `baseline.${string}`]: string | undefined;
};

const metricsSearchSchema = z.object({
  period: z.enum(METRICS_PERIODS).optional().catch(undefined),
  from: queryDateOrDatetimeSchema.catch(undefined),
  to: queryDateOrDatetimeSchema.catch(undefined),
});

export function isBaselineValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "") return false;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0;
}

// The router JSON-parses address values and merges them with the validated search,
// so baseline keys arrive as strings or numbers and may carry anything.
function readBaselineValues(raw: Record<string, unknown>): Record<string, string> {
  const baseline: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key.startsWith(BASELINE_PREFIX)) continue;
    const text = typeof value === "number" ? String(value) : value;
    if (typeof text !== "string") continue;
    const metric = key.slice(BASELINE_PREFIX.length);
    if (BASELINE_METRIC_RE.test(metric) && isBaselineValue(text)) {
      baseline[metric] = text.trim();
    }
  }
  return baseline;
}

function toBaselineKeys(baseline: Record<string, string>): Record<`baseline.${string}`, string> {
  const keys: Record<`baseline.${string}`, string> = {};
  for (const [metric, value] of Object.entries(baseline)) {
    keys[`${BASELINE_PREFIX}${metric}`] = value;
  }
  return keys;
}

export function parseMetricsSearch(raw: Record<string, unknown>): MetricsSearch {
  return {
    ...metricsSearchSchema.parse(raw),
    ...toBaselineKeys(readBaselineValues(raw)),
  };
}

export function resolveMetricsPeriod(search: MetricsSearch): MetricsPeriod {
  if (search.period) return search.period;
  if (search.from || search.to) return "custom";
  return DEFAULT_METRICS_PERIOD;
}

export function readBaseline(search: MetricsSearch): Record<string, string> {
  return readBaselineValues({ ...search });
}

export function hasNonDefaultMetricsFilters(search: MetricsSearch): boolean {
  return (
    resolveMetricsPeriod(search) !== DEFAULT_METRICS_PERIOD ||
    Object.keys(readBaseline(search)).length > 0
  );
}

// Copies the known fields only, so unknown keys merged in by the router are dropped on the next change.
export function pickMetricsSearch(search: MetricsSearch): MetricsSearch {
  return {
    period: search.period,
    from: search.from,
    to: search.to,
    ...toBaselineKeys(readBaseline(search)),
  };
}

export function withBaselineValue(
  search: MetricsSearch,
  metric: string,
  value: string,
): MetricsSearch {
  const next = pickMetricsSearch(search);
  if (isBaselineValue(value)) {
    next[`${BASELINE_PREFIX}${metric}`] = value.trim();
  } else {
    delete next[`${BASELINE_PREFIX}${metric}`];
  }
  return next;
}

function toUtcDateStr(ms: number): string {
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// The API treats a date-only `to` as the whole day, so a preset of N days starts N - 1 days ago.
export function buildMetricsReportParams(
  search: MetricsSearch,
  nowMs: number,
): MetricsReportParams {
  const period = resolveMetricsPeriod(search);
  const from =
    period === "custom"
      ? search.from || undefined
      : toUtcDateStr(nowMs - (PERIOD_DAYS[period] - 1) * MS_PER_DAY);
  const to = period === "custom" ? search.to || undefined : toUtcDateStr(nowMs);
  const params: MetricsReportParams = {
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  };
  for (const [metric, value] of Object.entries(readBaseline(search))) {
    params[`${BASELINE_PREFIX}${metric}`] = Number(value.trim());
  }
  return params;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// The request's date-only bounds; the API reads them as whole UTC days.
export function resolvePeriodBounds(
  params: MetricsReportParams,
): { from: string; to: string } | null {
  const { from, to } = params;
  return from && to && ISO_DATE_RE.test(from) && ISO_DATE_RE.test(to) ? { from, to } : null;
}

export function buildMetricsReportFileName(params: MetricsReportParams): string {
  const bounds = resolvePeriodBounds(params);
  return `metrics-report${bounds ? `-${bounds.from}-${bounds.to}` : ""}.csv`;
}

export type MetricUnit = "ms" | "count";

export const METRIC_GROUPS = [
  "requestToGrant",
  "approvalToGrant",
  "activeGrants",
  "approverCoverage",
  "revocation",
  "driftByWeek",
  "catalog",
  "import",
  "manualSteps",
] as const;
export type MetricGroup = (typeof METRIC_GROUPS)[number];

export const METRIC_GROUP_KEYS: Readonly<Record<MetricGroup, TranslationKey>> = {
  requestToGrant: "metrics.group.requestToGrant",
  approvalToGrant: "metrics.group.approvalToGrant",
  activeGrants: "metrics.group.activeGrants",
  approverCoverage: "metrics.group.approverCoverage",
  revocation: "metrics.group.revocation",
  driftByWeek: "metrics.group.driftByWeek",
  catalog: "metrics.group.catalog",
  import: "metrics.group.import",
  manualSteps: "metrics.group.manualSteps",
};

export interface MetricRow {
  // Metric name shared by the API, the CSV and `baseline.<metric>`.
  key: string;
  group: MetricGroup;
  labelKey: TranslationKey;
  // Set for `driftByWeek` rows: the week start the label names.
  weekStart?: string;
  unit: MetricUnit;
  after: number | null;
}

// Fixed metrics in the API's CSV order: key, group, label, unit, value. Drift weeks go between the two lists.
type FixedMetric = readonly [
  string,
  MetricGroup,
  TranslationKey,
  MetricUnit,
  (report: MetricsReportResponse) => number | null,
];

const HEAD_METRICS: readonly FixedMetric[] = [
  [
    "requestToGrantDuration.medianMs",
    "requestToGrant",
    "metrics.metric.median",
    "ms",
    (r) => r.requestToGrantDuration.medianMs,
  ],
  [
    "requestToGrantDuration.p90Ms",
    "requestToGrant",
    "metrics.metric.p90",
    "ms",
    (r) => r.requestToGrantDuration.p90Ms,
  ],
  [
    "requestToGrantDuration.maxMs",
    "requestToGrant",
    "metrics.metric.max",
    "ms",
    (r) => r.requestToGrantDuration.maxMs,
  ],
  [
    "approvalToGrantDuration.medianMs",
    "approvalToGrant",
    "metrics.metric.median",
    "ms",
    (r) => r.approvalToGrantDuration.medianMs,
  ],
  [
    "approvalToGrantDuration.p90Ms",
    "approvalToGrant",
    "metrics.metric.p90",
    "ms",
    (r) => r.approvalToGrantDuration.p90Ms,
  ],
  [
    "approvalToGrantDuration.maxMs",
    "approvalToGrant",
    "metrics.metric.max",
    "ms",
    (r) => r.approvalToGrantDuration.maxMs,
  ],
  [
    "activeGrants.total",
    "activeGrants",
    "metrics.metric.activeTotal",
    "count",
    (r) => r.activeGrants.total,
  ],
  [
    "activeGrants.withExpiry",
    "activeGrants",
    "metrics.metric.withExpiry",
    "count",
    (r) => r.activeGrants.withExpiry,
  ],
  [
    "activeGrants.perpetual",
    "activeGrants",
    "metrics.metric.perpetual",
    "count",
    (r) => r.activeGrants.perpetual,
  ],
  [
    "approverCoverage.requestTotal",
    "approverCoverage",
    "metrics.metric.requestTotal",
    "count",
    (r) => r.approverCoverage.requestTotal,
  ],
  [
    "approverCoverage.requestWithApprover",
    "approverCoverage",
    "metrics.metric.requestWithApprover",
    "count",
    (r) => r.approverCoverage.requestWithApprover,
  ],
  [
    "approverCoverage.importedTotal",
    "approverCoverage",
    "metrics.metric.importedTotal",
    "count",
    (r) => r.approverCoverage.importedTotal,
  ],
  [
    "revocationDuration.expiryMedianMs",
    "revocation",
    "metrics.metric.expiryMedian",
    "ms",
    (r) => r.revocationDuration.expiryMedianMs,
  ],
  [
    "revocationDuration.offboardingMedianMs",
    "revocation",
    "metrics.metric.offboardingMedian",
    "ms",
    (r) => r.revocationDuration.offboardingMedianMs,
  ],
];

const TAIL_METRICS: readonly FixedMetric[] = [
  [
    "catalogChangesCount",
    "catalog",
    "metrics.metric.catalogChanges",
    "count",
    (r) => r.catalogChangesCount,
  ],
  [
    "importCounts.orphans",
    "import",
    "metrics.metric.importOrphans",
    "count",
    (r) => r.importCounts.orphans,
  ],
  [
    "importCounts.extra",
    "import",
    "metrics.metric.importExtra",
    "count",
    (r) => r.importCounts.extra,
  ],
  [
    "manualStepsPerRequest",
    "manualSteps",
    "metrics.metric.manualStepsPerRequest",
    "count",
    (r) => r.manualStepsPerRequest,
  ],
];

function toRow(
  report: MetricsReportResponse,
  [key, group, labelKey, unit, value]: FixedMetric,
): MetricRow {
  return { key, group, labelKey, unit, after: value(report) };
}

// Eden parses ISO dates into `Date` instances; the metric key needs the `YYYY-MM-DD` text.
function toWeekStart(value: unknown): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
}

export function flattenMetricsReport(report: MetricsReportResponse): MetricRow[] {
  const rows: MetricRow[] = HEAD_METRICS.map((metric) => toRow(report, metric));
  for (const week of report.driftByWeek) {
    const weekStart = toWeekStart(week.weekStart);
    rows.push(
      {
        key: `driftByWeek.${weekStart}.extra`,
        group: "driftByWeek",
        labelKey: "metrics.metric.weekExtra",
        weekStart,
        unit: "count",
        after: week.extra,
      },
      {
        key: `driftByWeek.${weekStart}.missing`,
        group: "driftByWeek",
        labelKey: "metrics.metric.weekMissing",
        weekStart,
        unit: "count",
        after: week.missing,
      },
      {
        key: `driftByWeek.${weekStart}.object`,
        group: "driftByWeek",
        labelKey: "metrics.metric.weekObject",
        weekStart,
        unit: "count",
        after: week.object,
      },
    );
  }
  rows.push(...TAIL_METRICS.map((metric) => toRow(report, metric)));
  return rows;
}

export function isMetricsReportEmpty(report: MetricsReportResponse): boolean {
  return flattenMetricsReport(report).every((row) => row.after === null || row.after === 0);
}

function formatCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) {
    return "";
  }
  const str = String(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n") || str.includes("\r")) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

// Same layout as the API's `format=csv` response: `metric,before,after`, one line per metric.
export function buildMetricsReportCsv(report: MetricsReportResponse): string {
  const baseline = report.baseline ?? {};
  const rows: Array<readonly [string, number | null]> = flattenMetricsReport(report).map((row) => [
    row.key,
    row.after,
  ]);
  const seen = new Set(rows.map(([key]) => key));
  const extraBaselineKeys = Object.keys(baseline)
    .filter((key) => !seen.has(key))
    .sort();
  for (const key of extraBaselineKeys) {
    rows.push([key, null]);
  }

  const lines = ["metric,before,after"];
  for (const [key, after] of rows) {
    const before = Object.hasOwn(baseline, key) ? baseline[key] : undefined;
    lines.push(`${formatCsvCell(key)},${formatCsvCell(before)},${formatCsvCell(after)}`);
  }
  return `${lines.join("\n")}\n`;
}
