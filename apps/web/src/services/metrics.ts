import type { MetricsReportQuery } from "@dopusk/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

// The API reads `baseline.<metric>` keys from the raw query string; they are not in the zod query schema.
export type MetricsReportParams = MetricsReportQuery & Record<`baseline.${string}`, number>;

const metricsKeys = {
  report: (params: MetricsReportParams) => ["metrics", "report", params] as const,
};

export function metricsReportQueryOptions(params: MetricsReportParams) {
  return queryOptions({
    queryKey: metricsKeys.report(params),
    queryFn: async () => unwrapEden(await api.api.metrics.report.get({ query: params })),
  });
}
