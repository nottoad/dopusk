import type { MetricsReportResponse } from "@dopusk/contract";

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

export function formatMetricsReportCsv(report: MetricsReportResponse): string {
  const baseline = report.baseline ?? {};
  const rows: Array<[string, number | null]> = [
    ["requestToGrantDuration.medianMs", report.requestToGrantDuration.medianMs],
    ["requestToGrantDuration.p90Ms", report.requestToGrantDuration.p90Ms],
    ["requestToGrantDuration.maxMs", report.requestToGrantDuration.maxMs],
    ["approvalToGrantDuration.medianMs", report.approvalToGrantDuration.medianMs],
    ["approvalToGrantDuration.p90Ms", report.approvalToGrantDuration.p90Ms],
    ["approvalToGrantDuration.maxMs", report.approvalToGrantDuration.maxMs],
    ["activeGrants.total", report.activeGrants.total],
    ["activeGrants.withExpiry", report.activeGrants.withExpiry],
    ["activeGrants.perpetual", report.activeGrants.perpetual],
    ["approverCoverage.requestTotal", report.approverCoverage.requestTotal],
    ["approverCoverage.requestWithApprover", report.approverCoverage.requestWithApprover],
    ["approverCoverage.importedTotal", report.approverCoverage.importedTotal],
    ["revocationDuration.expiryMedianMs", report.revocationDuration.expiryMedianMs],
    ["revocationDuration.offboardingMedianMs", report.revocationDuration.offboardingMedianMs],
  ];

  for (const week of report.driftByWeek) {
    rows.push([`driftByWeek.${week.weekStart}.extra`, week.extra]);
    rows.push([`driftByWeek.${week.weekStart}.missing`, week.missing]);
    rows.push([`driftByWeek.${week.weekStart}.object`, week.object]);
  }

  rows.push(["catalogChangesCount", report.catalogChangesCount]);
  rows.push(["importCounts.orphans", report.importCounts.orphans]);
  rows.push(["importCounts.extra", report.importCounts.extra]);
  rows.push(["manualStepsPerRequest", report.manualStepsPerRequest]);

  const seen = new Set(rows.map(([metric]) => metric));
  const extraBaselineKeys = Object.keys(baseline)
    .filter((key) => !seen.has(key))
    .sort();
  for (const key of extraBaselineKeys) {
    rows.push([key, null]);
  }

  const lines = ["metric,before,after"];
  for (const [metric, after] of rows) {
    const before = Object.hasOwn(baseline, metric) ? baseline[metric] : undefined;
    lines.push(`${formatCsvCell(metric)},${formatCsvCell(before)},${formatCsvCell(after)}`);
  }

  return `${lines.join("\n")}\n`;
}
