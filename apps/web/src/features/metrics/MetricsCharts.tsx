import type { MetricsReportResponse } from "@dopusk/contract";
import { formatDate, formatNumber, type Locale } from "@dopusk/i18n";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
// Room around a week label so that the kept labels never touch.
const WEEK_LABEL_MARGIN = 16;

const DRIFT_KINDS = ["extra", "missing", "object"] as const;
const DRIFT_KIND_LABELS = {
  extra: "reason.drift.extra",
  missing: "reason.drift.missing",
  object: "reason.drift.object",
} as const;

function formatDuration(ms: number, locale: Locale): string {
  const [unit, unitMs]: [Intl.NumberFormatOptions["unit"], number] =
    ms < MINUTE_MS
      ? ["second", 1000]
      : ms < HOUR_MS
        ? ["minute", MINUTE_MS]
        : ms < DAY_MS
          ? ["hour", HOUR_MS]
          : ["day", DAY_MS];
  return formatNumber(ms / unitMs, locale, {
    style: "unit",
    unit,
    unitDisplay: "narrow",
    maximumFractionDigits: 1,
  });
}

function formatPercent(part: number, total: number, locale: Locale): string | null {
  if (total <= 0) return null;
  return `${formatNumber((part / total) * 100, locale, { maximumFractionDigits: 1 })}%`;
}

// The smallest of 1, 2, 4, 5, 8 and 10 times a power of ten that fits the value.
function niceCeil(value: number): number {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 4, 5, 8, 10].find((candidate) => candidate * power >= value) ?? 10;
  return step * power;
}

function shareStyle(value: number, max: number): CSSProperties {
  return { "--mtr-share": `${Math.min(100, (value / max) * 100)}%` } as CSSProperties;
}

function KpiCard({
  label,
  figure,
  unit,
  children,
}: {
  label: string;
  figure: string;
  unit: string;
  children?: ReactNode;
}) {
  return (
    <li className="kpi-card sunk">
      <span className="kpi-label">{label}</span>
      <div className="sum-top">
        <span className="sum-n">{figure}</span>
        <span className="sum-u">{unit}</span>
      </div>
      {children}
    </li>
  );
}

function DriftChart({
  weeks,
  locale,
}: {
  weeks: MetricsReportResponse["driftByWeek"];
  locale: Locale;
}) {
  const { t } = useI18n();
  const axisRef = useRef<HTMLDivElement>(null);
  // Every label is shown until the axis is measured; a narrow axis keeps every n-th.
  const [slots, setSlots] = useState(weeks.length);

  useEffect(() => {
    const axis = axisRef.current;
    if (!axis) return;
    // A period without drift leaves no budget for the labels of the next one.
    setSlots(weeks.length);
    const update = () => {
      const labelWidth = axis.querySelector(".mtr-week-label")?.scrollWidth ?? 0;
      if (axis.clientWidth > 0 && labelWidth > 0) {
        setSlots(Math.max(1, Math.floor(axis.clientWidth / (labelWidth + WEEK_LABEL_MARGIN))));
      }
    };
    const observer = new ResizeObserver(update);
    observer.observe(axis);
    update();
    return () => observer.disconnect();
  }, [weeks.length, locale]);

  if (weeks.length === 0) {
    return <p className="sm mu">{t("metrics.chart.driftEmpty")}</p>;
  }

  const max = niceCeil(Math.max(...weeks.map((week) => week.extra + week.missing + week.object)));
  const mid = max / 2;
  const total = weeks.reduce((sum, week) => sum + week.extra + week.missing + week.object, 0);
  const every = Math.ceil(weeks.length / Math.max(1, slots));

  return (
    <div className="col gap-ui-8">
      <div className="mtr-legend">
        {DRIFT_KINDS.map((kind) => (
          <span key={kind}>
            <i className={`sdot mtr-kind-${kind}`} aria-hidden="true" />
            {t(DRIFT_KIND_LABELS[kind])}
          </span>
        ))}
      </div>
      <div className="mtr-drift-scroll">
        <div
          role="img"
          className="mtr-drift"
          aria-label={t("metrics.chart.driftAria", { weeks: weeks.length, total })}
          style={{ "--mtr-weeks": weeks.length } as CSSProperties}
        >
          <div className="mtr-axis-y">
            <span>{formatNumber(max, locale)}</span>
            {Number.isInteger(mid) ? <span>{formatNumber(mid, locale)}</span> : null}
            <span>0</span>
          </div>
          <div className="mtr-plot">
            <i className="mtr-grid-mid" />
            {weeks.map((week) => (
              <div
                key={week.weekStart}
                className="mtr-col"
                title={t("metrics.chart.weekTitle", {
                  date: formatDate(week.weekStart, locale),
                  extra: formatNumber(week.extra, locale),
                  missing: formatNumber(week.missing, locale),
                  object: formatNumber(week.object, locale),
                })}
              >
                {DRIFT_KINDS.map((kind) =>
                  week[kind] > 0 ? (
                    <i
                      key={kind}
                      className={`mtr-seg mtr-kind-${kind}`}
                      style={shareStyle(week[kind], max)}
                    />
                  ) : null,
                )}
              </div>
            ))}
          </div>
          <div ref={axisRef} className="mtr-axis-x">
            {weeks.map((week, index) => (
              <span key={week.weekStart} className="mtr-week">
                {index % every === 0 ? (
                  <span className="mtr-week-label">
                    {formatDate(week.weekStart, locale, "shortMonth")}
                  </span>
                ) : (
                  ""
                )}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

interface DurationBar {
  key: string;
  label: string;
  value: number | null;
  tone: "ink" | "field";
}

function DurationChart({
  report,
  baseline,
  locale,
}: {
  report: MetricsReportResponse;
  baseline: Readonly<Record<string, number>>;
  locale: Locale;
}) {
  const { t } = useI18n();
  const medianLabel = t("metrics.metric.median");
  const p90Label = t("metrics.metric.p90");
  const groups: readonly { label: string; bars: readonly DurationBar[] }[] = [
    {
      label: t("metrics.group.requestToGrant"),
      bars: [
        {
          key: "requestToGrantDuration.medianMs",
          label: medianLabel,
          value: report.requestToGrantDuration.medianMs,
          tone: "ink",
        },
        {
          key: "requestToGrantDuration.p90Ms",
          label: p90Label,
          value: report.requestToGrantDuration.p90Ms,
          tone: "field",
        },
      ],
    },
    {
      label: t("metrics.group.approvalToGrant"),
      bars: [
        {
          key: "approvalToGrantDuration.medianMs",
          label: medianLabel,
          value: report.approvalToGrantDuration.medianMs,
          tone: "ink",
        },
        {
          key: "approvalToGrantDuration.p90Ms",
          label: p90Label,
          value: report.approvalToGrantDuration.p90Ms,
          tone: "field",
        },
      ],
    },
    {
      label: t("metrics.group.revocation"),
      bars: [
        {
          key: "revocationDuration.expiryMedianMs",
          label: t("metrics.metric.expiryMedian"),
          value: report.revocationDuration.expiryMedianMs,
          tone: "ink",
        },
        {
          key: "revocationDuration.offboardingMedianMs",
          label: t("metrics.metric.offboardingMedian"),
          value: report.revocationDuration.offboardingMedianMs,
          tone: "ink",
        },
      ],
    },
  ];
  const bars = groups.flatMap(({ bars }) => bars);
  const values = bars.flatMap(({ key, value }) => [value, baseline[key]]);
  const known = values.filter((value): value is number => value !== undefined && value !== null);
  const hasBaseline = bars.some(({ key }) => baseline[key] !== undefined);
  const max = niceCeil(Math.max(...known));

  if (known.length === 0) {
    return <p className="sm mu">{t("metrics.chart.durationsEmpty")}</p>;
  }

  return (
    <div className="col gap-ui-16">
      {groups.map(({ label, bars }) => (
        <div key={label} className="col gap-ui-4">
          <span className="mtr-group">{label}</span>
          {bars.map(({ key, label: barLabel, value, tone }) => {
            const before = baseline[key];
            return (
              <div key={key} className="mtr-dur">
                <span className="mtr-dur-label">{barLabel}</span>
                <div className="mtr-track" aria-hidden="true">
                  {value === null ? null : (
                    <i className={`mtr-fill ${tone}`} style={shareStyle(value, max)} />
                  )}
                  {before === undefined ? null : (
                    <i
                      className="mtr-mark"
                      style={shareStyle(before, max)}
                      title={t("metrics.chart.baselineTitle", {
                        value: formatDuration(before, locale),
                      })}
                    />
                  )}
                </div>
                <span className="mtr-dur-value">
                  {value === null ? "—" : formatDuration(value, locale)}
                </span>
              </div>
            );
          })}
        </div>
      ))}
      {hasBaseline ? (
        <div className="mtr-legend">
          <span>
            <i className="mtr-mark-sample" aria-hidden="true" />
            {t("metrics.col.before")}
          </span>
        </div>
      ) : null}
    </div>
  );
}

export function MetricsCharts({ report }: { report: MetricsReportResponse }) {
  const { t, locale } = useI18n();
  const baseline = report.baseline ?? {};
  const { requestToGrantDuration, activeGrants, approverCoverage } = report;
  const median = requestToGrantDuration.medianMs;
  const baselineMedian = baseline["requestToGrantDuration.medianMs"];
  const grantSegments = [
    { tone: "ink", value: activeGrants.withExpiry },
    { tone: undefined, value: activeGrants.perpetual },
  ];
  const durationStat = (label: string, value: number | null) => (
    <>
      {label} {value === null ? "—" : formatDuration(value, locale)}
    </>
  );
  let delta: string | null = null;
  if (median !== null && baselineMedian !== undefined) {
    const change = median - baselineMedian;
    const sign = change < 0 ? "−" : change > 0 ? "+" : "";
    const magnitude =
      baselineMedian === 0
        ? formatDuration(Math.abs(change), locale)
        : `${formatNumber(Math.abs((change / baselineMedian) * 100), locale, {
            maximumFractionDigits: 1,
          })}%`;
    delta = t("metrics.kpi.vsBaseline", { delta: `${sign}${magnitude}` });
  }

  return (
    <div className="col gap-ui-24">
      <ul className="kpi" aria-label={t("metrics.kpi.aria")}>
        <KpiCard
          label={t("metrics.group.requestToGrant")}
          figure={median === null ? "—" : formatDuration(median, locale)}
          unit={t("metrics.metric.median")}
        >
          <span className="kpi-note">
            {durationStat(t("metrics.metric.p90"), requestToGrantDuration.p90Ms)} ·{" "}
            {durationStat(t("metrics.metric.max"), requestToGrantDuration.maxMs)}
          </span>
          {delta ? (
            <span className="kpi-delta">{delta}</span>
          ) : (
            <span className="kpi-note">{t("metrics.kpi.noBaseline")}</span>
          )}
        </KpiCard>
        <KpiCard
          label={t("metrics.group.activeGrants")}
          figure={formatPercent(activeGrants.withExpiry, activeGrants.total, locale) ?? "—"}
          unit={t("metrics.metric.withExpiry")}
        >
          {activeGrants.total > 0 ? (
            <>
              <div className="sbar" aria-hidden="true">
                {grantSegments.map(({ tone, value }, index) =>
                  value > 0 ? (
                    <i
                      key={index}
                      className={tone}
                      style={{ "--summary-segment": value } as CSSProperties}
                    />
                  ) : null,
                )}
              </div>
              <div className="mtr-legend">
                <span>
                  <i className="sdot ink" aria-hidden="true" />
                  <b>{formatNumber(activeGrants.withExpiry, locale)}</b>{" "}
                  {t("metrics.metric.withExpiry")}
                </span>
                <span>
                  <i className="sdot" aria-hidden="true" />
                  <b>{formatNumber(activeGrants.perpetual, locale)}</b>{" "}
                  {t("metrics.metric.perpetual")}
                </span>
              </div>
            </>
          ) : null}
        </KpiCard>
        <KpiCard
          label={t("metrics.group.approverCoverage")}
          figure={
            formatPercent(
              approverCoverage.requestWithApprover,
              approverCoverage.requestTotal,
              locale,
            ) ?? "—"
          }
          unit={t("metrics.metric.requestWithApprover")}
        >
          {approverCoverage.requestTotal > 0 ? (
            <>
              <div className="kpi-progress" aria-hidden="true">
                <i
                  style={
                    {
                      "--kpi-share": `${
                        (approverCoverage.requestWithApprover / approverCoverage.requestTotal) * 100
                      }%`,
                    } as CSSProperties
                  }
                />
              </div>
              <span className="kpi-note">
                {t("metrics.kpi.ratio", {
                  part: formatNumber(approverCoverage.requestWithApprover, locale),
                  total: formatNumber(approverCoverage.requestTotal, locale),
                })}
              </span>
            </>
          ) : null}
        </KpiCard>
        <KpiCard
          label={t("metrics.group.manualSteps")}
          figure={formatNumber(report.manualStepsPerRequest, locale)}
          unit={t("metrics.metric.manualStepsPerRequest")}
        >
          <span className="kpi-note">
            {t("metrics.kpi.catalogChanges", {
              count: formatNumber(report.catalogChangesCount, locale),
            })}
          </span>
        </KpiCard>
      </ul>
      <section className="col gap-ui-8">
        <h3 className="h3">{t("metrics.group.driftByWeek")}</h3>
        <DriftChart weeks={report.driftByWeek} locale={locale} />
      </section>
      <section className="col gap-ui-8">
        <h3 className="h3">{t("metrics.chart.durations")}</h3>
        <DurationChart report={report} baseline={baseline} locale={locale} />
      </section>
    </div>
  );
}
