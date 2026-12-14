import type { MetricsReportResponse } from "@dopusk/contract";
import { formatDate, formatNumber } from "@dopusk/i18n";
import {
  Button,
  DateField,
  EmptyState,
  FilterSelect,
  FiltersButton,
  FiltersDrawer,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SelectField,
  type SelectOption,
  SkeletonRows,
  Table,
  type TableColumn,
  type TableGroup,
} from "@dopusk/ui";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { type MetricsReportParams, metricsReportQueryOptions } from "../../services/metrics";
import { BlockErrorState, LostConnectionBanner, NoAccessState } from "../shell/StateScreens";
import { MetricsCharts } from "./MetricsCharts";
import {
  buildMetricsReportCsv,
  buildMetricsReportFileName,
  buildMetricsReportParams,
  DEFAULT_METRICS_PERIOD,
  flattenMetricsReport,
  hasNonDefaultMetricsFilters,
  isBaselineValue,
  isMetricsReportEmpty,
  METRIC_GROUP_KEYS,
  METRIC_GROUPS,
  type MetricRow,
  type MetricsPeriod,
  type MetricsSearch,
  pickMetricsSearch,
  readBaseline,
  resolveMetricsPeriod,
  resolvePeriodBounds,
  withBaselineValue,
} from "./metricsFormat";

export interface MetricsViewProps {
  search: MetricsSearch;
  onSearchChange: (next: MetricsSearch, options?: { replace?: boolean }) => void;
  onReset: () => void;
}

function downloadCsv(report: MetricsReportResponse, params: MetricsReportParams) {
  const blob = new Blob([buildMetricsReportCsv(report)], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = buildMetricsReportFileName(params);
  link.click();
  URL.revokeObjectURL(url);
}

interface BaselineInputProps {
  metric: string;
  label: string;
  value: string;
  onCommit: (metric: string, value: string) => void;
}

// The draft is kept locally; the address (and so the report) changes on blur or Enter only.
function BaselineInput({ metric, label, value, onCommit }: BaselineInputProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const commit = () => {
    const committed = isBaselineValue(draft) ? draft.trim() : "";
    if (committed !== value) onCommit(metric, draft);
    setDraft(committed);
  };

  return (
    <div className="fld c">
      <input
        type="number"
        inputMode="decimal"
        min={0}
        step="any"
        aria-label={t("metrics.baselineAria", { metric: label })}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
    </div>
  );
}

export function MetricsView({ search, onSearchChange, onReset }: MetricsViewProps) {
  const { t, locale } = useI18n();
  const [nowMs] = useState(() => Date.now());
  const [filtersOpen, setFiltersOpen] = useState(false);
  const period = resolveMetricsPeriod(search);
  const params = useMemo(() => buildMetricsReportParams(search, nowMs), [search, nowMs]);
  const baseline = useMemo(() => readBaseline(search), [search]);
  const hasNonDefault = hasNonDefaultMetricsFilters(search);

  const reportQuery = useQuery({
    ...metricsReportQueryOptions(params),
    placeholderData: keepPreviousData,
  });
  const report = reportQuery.data;
  const isRefreshing = reportQuery.isFetching && report !== undefined;

  const rows = useMemo(() => (report ? flattenMetricsReport(report) : []), [report]);
  const showEmpty =
    report !== undefined && isMetricsReportEmpty(report) && Object.keys(baseline).length === 0;

  const periodOptions = useMemo<SelectOption<MetricsPeriod>[]>(
    () => [
      { value: "7d", label: t("metrics.filter.period7d") },
      { value: "30d", label: t("metrics.filter.period30d") },
      { value: "90d", label: t("metrics.filter.period90d") },
      { value: "custom", label: t("metrics.filter.periodCustom") },
    ],
    [t],
  );

  const rowLabel = (row: MetricRow) =>
    t(row.labelKey, row.weekStart ? { date: formatDate(row.weekStart, locale) } : undefined);
  // Groups reuse row labels (Median, Maximum), so the accessible name carries the group too.
  const rowAriaLabel = (row: MetricRow) => `${t(METRIC_GROUP_KEYS[row.group])}: ${rowLabel(row)}`;

  const groups = useMemo<TableGroup<MetricRow>[]>(
    () =>
      METRIC_GROUPS.filter((group) => rows.some((row) => row.group === group)).map((group) => ({
        id: group,
        title: t(METRIC_GROUP_KEYS[group]),
        rows: rows.filter((row) => row.group === group),
      })),
    [rows, t],
  );

  const columns: readonly TableColumn<MetricRow>[] = [
    {
      key: "metric",
      header: t("metrics.col.metric"),
      render: (row) => <span>{rowLabel(row)}</span>,
    },
    {
      key: "unit",
      header: t("metrics.col.unit"),
      render: (row) => (row.unit === "ms" ? <span>{t("metrics.unit.ms")}</span> : null),
    },
    {
      key: "before",
      header: t("metrics.col.before"),
      render: (row) => (
        <BaselineInput
          metric={row.key}
          label={rowAriaLabel(row)}
          value={baseline[row.key] ?? ""}
          onCommit={(metric, value) =>
            onSearchChange(withBaselineValue(search, metric, value), { replace: true })
          }
        />
      ),
    },
    {
      key: "after",
      header: t("metrics.col.after"),
      align: "right",
      render: (row) => <span>{row.after === null ? "—" : formatNumber(row.after, locale)}</span>,
    },
  ];

  if (reportQuery.error instanceof ApiError && reportQuery.error.is("forbidden")) {
    return (
      <NoAccessState
        requiredAccess="admin"
        description={getErrorDisplay(reportQuery.error, locale).description}
      />
    );
  }

  const handlePeriodChange = (next: MetricsPeriod) => {
    onSearchChange(
      next === "custom"
        ? { ...pickMetricsSearch(search), period: "custom", from: params.from, to: params.to }
        : {
            ...pickMetricsSearch(search),
            period: next === DEFAULT_METRICS_PERIOD ? undefined : next,
            from: undefined,
            to: undefined,
          },
    );
  };

  const dateRangeError =
    period === "custom" && search.from && search.to && search.from > search.to
      ? t("metrics.filter.dateRangeError")
      : undefined;

  const bounds = resolvePeriodBounds(params);
  const resolvedPeriod = bounds
    ? t("metrics.periodResolved", {
        from: formatDate(bounds.from, locale),
        to: formatDate(bounds.to, locale),
      })
    : undefined;

  return (
    <div className="stack">
      <PageHead
        title={t("metrics.title")}
        lead={t("metrics.lead")}
        who={resolvedPeriod ? <span className="sm mu">{resolvedPeriod}</span> : undefined}
        actions={
          <Button
            variant="secondary"
            size="sm"
            disabled={!report}
            onClick={() => {
              if (report) downloadCsv(report, params);
            }}
          >
            {t("metrics.downloadCsv")}
          </Button>
        }
      />

      {reportQuery.isError && report ? (
        <LostConnectionBanner
          lastDataAt={reportQuery.dataUpdatedAt}
          onRetry={() => void reportQuery.refetch()}
        />
      ) : null}

      <Panel>
        <PanelHeader tools>
          <FilterSelect<MetricsPeriod>
            id="metrics-period"
            label={t("metrics.filter.period")}
            options={periodOptions}
            value={period}
            active={period !== DEFAULT_METRICS_PERIOD}
            onValueChange={handlePeriodChange}
            className="tb-1"
          />
          {period === "custom" ? (
            <>
              <label className="fld c fsel tb-wide">
                <span className="fsel-t">
                  <span className="fsel-l">{t("metrics.filter.from")}</span>
                  <input
                    id="metrics-from"
                    type="date"
                    aria-label={t("metrics.filter.from")}
                    value={search.from ?? ""}
                    max={search.to || undefined}
                    onChange={(e) =>
                      onSearchChange(
                        { ...pickMetricsSearch(search), from: e.target.value || undefined },
                        { replace: true },
                      )
                    }
                  />
                </span>
              </label>
              <label className={dateRangeError ? "fld c fsel bad tb-wide" : "fld c fsel tb-wide"}>
                <span className="fsel-t">
                  <span className="fsel-l">{t("metrics.filter.to")}</span>
                  <input
                    id="metrics-to"
                    type="date"
                    aria-label={t("metrics.filter.to")}
                    aria-invalid={dateRangeError ? true : undefined}
                    title={dateRangeError}
                    value={search.to ?? ""}
                    min={search.from || undefined}
                    onChange={(e) =>
                      onSearchChange(
                        { ...pickMetricsSearch(search), to: e.target.value || undefined },
                        { replace: true },
                      )
                    }
                  />
                </span>
              </label>
            </>
          ) : null}
          <FiltersButton
            label={t("common.filters")}
            activeCount={period !== DEFAULT_METRICS_PERIOD ? 1 : 0}
            tiers={["compact", "mobile"]}
            onClick={() => setFiltersOpen(true)}
          />
          {hasNonDefault ? (
            <Button
              variant="tertiary"
              size="sm"
              className="tb-x"
              aria-label={t("common.resetFilters")}
              onClick={onReset}
            >
              {t("common.reset")}
            </Button>
          ) : null}
          <span className="sp" />
          {isRefreshing ? <span className="sm mu tb-wide">{t("metrics.refreshing")}</span> : null}
          <FiltersDrawer
            open={filtersOpen}
            onOpenChange={setFiltersOpen}
            title={t("common.filters")}
            closeLabel={t("common.close")}
            applyLabel={t("common.close")}
            resetLabel={t("common.resetFilters")}
            onReset={() => {
              onReset();
              setFiltersOpen(false);
            }}
            canReset={hasNonDefault}
          >
            <SelectField<MetricsPeriod>
              id="metrics-sheet-period"
              label={t("metrics.filter.period")}
              options={periodOptions}
              value={period}
              onValueChange={handlePeriodChange}
            />
            {period === "custom" ? (
              <>
                <DateField
                  id="metrics-sheet-from"
                  label={t("metrics.filter.from")}
                  value={search.from ?? ""}
                  max={search.to || undefined}
                  onChange={(e) =>
                    onSearchChange(
                      { ...pickMetricsSearch(search), from: e.target.value || undefined },
                      { replace: true },
                    )
                  }
                />
                <DateField
                  id="metrics-sheet-to"
                  label={t("metrics.filter.to")}
                  value={search.to ?? ""}
                  min={search.from || undefined}
                  error={dateRangeError}
                  onChange={(e) =>
                    onSearchChange(
                      { ...pickMetricsSearch(search), to: e.target.value || undefined },
                      { replace: true },
                    )
                  }
                />
              </>
            ) : null}
          </FiltersDrawer>
        </PanelHeader>

        {report && !showEmpty ? (
          <PanelBody pad className="mtr-overview">
            <MetricsCharts report={report} />
          </PanelBody>
        ) : null}

        <PanelBody>
          {reportQuery.isLoading ? (
            <SkeletonRows rows={6} />
          ) : reportQuery.isError && !report ? (
            <BlockErrorState
              title={t("metrics.errorTitle")}
              description={getErrorDisplay(reportQuery.error, locale).description}
              onRetry={() => void reportQuery.refetch()}
            />
          ) : showEmpty ? (
            <EmptyState
              art="empty"
              title={t("metrics.emptyTitle")}
              description={t("metrics.emptyBody")}
            />
          ) : (
            <Table columns={columns} rows={rows} groups={groups} getRowKey={(row) => row.key} />
          )}
        </PanelBody>

        {report && !showEmpty ? <PanelFooter note={t("metrics.footerNote")} /> : null}
      </Panel>
    </div>
  );
}
