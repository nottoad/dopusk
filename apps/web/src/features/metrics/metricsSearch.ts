// The part of the metrics page the route needs up front; the rest of it loads with the page.
import { queryDateOrDatetimeSchema } from "@dopusk/contract";
import { z } from "zod";

// Baseline keys travel in the address in the API's own `baseline.<metric>=<number>` form.
export const BASELINE_PREFIX = "baseline.";
// Mirrors the API's baseline key check.
const BASELINE_METRIC_RE = /^[a-zA-Z0-9._-]+$/;

const METRICS_PERIODS = ["7d", "30d", "90d", "custom"] as const;
export type MetricsPeriod = (typeof METRICS_PERIODS)[number];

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
export function readBaselineValues(raw: Record<string, unknown>): Record<string, string> {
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

export function toBaselineKeys(
  baseline: Record<string, string>,
): Record<`baseline.${string}`, string> {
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
