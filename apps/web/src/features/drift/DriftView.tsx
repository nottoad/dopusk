import type {
  ConnectorErrorReason,
  DriftItem,
  DriftListQuery,
  ReconcileRun,
  ReconcileRunsQuery,
} from "@dopusk/contract";
import { formatDateTime, selectPlural } from "@dopusk/i18n";
import {
  Banner,
  Button,
  EmptyState,
  FilterSelect,
  FiltersButton,
  FiltersDrawer,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SearchIcon,
  SelectField,
  SkeletonRows,
  Tabs,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  driftKeys,
  driftListQueryOptions,
  meQueryOptions,
  reconcileRunsQueryOptions,
  reconcileSummaryQueryOptions,
  refreshSystemSnapshotMutationOptions,
  systemKeys,
  systemsQueryOptions,
} from "../../services";
import { type SystemSelection, systemFilterModel } from "../applications/applicationOptions";
import { SystemFilterField, SystemFilterSelect } from "../catalog/SystemFilter";
import { ModeListState } from "../governance/ModeListState";
import { formatCountWithMore, ShowMoreButton } from "../lists/ShowMoreButton";
import { useInfiniteList } from "../lists/useInfiniteList";
import { BlockErrorState, LostConnectionBanner, NoAccessState } from "../shell/StateScreens";
import { useJobPoll } from "../tasks/useJobPoll";
import {
  AcceptDriftDialog,
  AccountStateDriftDialog,
  EnforceAccountDriftDialog,
  EnforceDriftDialog,
  LinkPersonDialog,
  RemoveAccountAccessDialog,
} from "./DriftDialogs";
import { DriftSummaryPanel } from "./DriftSummaryPanel";
import { DriftItemsTable, ReconcileRunsTable } from "./DriftTables";
import {
  type DriftFilters,
  type DriftKindFilter,
  type DriftTab,
  getAccountLabel,
  matchesDriftQuery,
  matchesRunQuery,
  toIsoStringOrNull,
} from "./driftHelpers";

export interface DriftViewProps {
  filters: DriftFilters;
  onFiltersChange: (next: DriftFilters, replace?: boolean) => void;
}

function DriftTaskPoller({
  driftId,
  taskId,
  item,
  onDone,
  onFailed,
}: {
  driftId: number;
  taskId: number;
  item?: DriftItem;
  onDone: (driftId: number, item?: DriftItem) => void;
  onFailed: (driftId: number, errorCode: ConnectorErrorReason) => void;
}) {
  useJobPoll({
    taskId,
    invalidateQueryKeys: [driftKeys.all],
    onSuccess: () => onDone(driftId, item),
    onError: (task) => onFailed(driftId, task?.error ?? "unknown"),
  });
  return null;
}

function AccountAccessTaskPoller({
  accountId,
  taskId,
  item,
  onDone,
  onFailed,
}: {
  accountId: number;
  taskId: number;
  item?: DriftItem;
  onDone: (accountId: number, item?: DriftItem) => void;
  onFailed: (accountId: number, errorCode: ConnectorErrorReason) => void;
}) {
  useJobPoll({
    taskId,
    invalidateQueryKeys: [driftKeys.all],
    onSuccess: () => onDone(accountId, item),
    onError: (task) => onFailed(accountId, task?.error ?? "unknown"),
  });
  return null;
}

function SystemRefreshPoller({
  systemCode,
  systemName,
  taskId,
  onDone,
  onFailed,
}: {
  systemCode: string;
  systemName: string;
  taskId: number;
  onDone: (code: string, name: string) => void;
  onFailed: (code: string, errorCode: ConnectorErrorReason) => void;
}) {
  useJobPoll({
    taskId,
    invalidateQueryKeys: [driftKeys.summary, systemKeys.adminList],
    onSuccess: () => onDone(systemCode, systemName),
    onError: (task) => onFailed(systemCode, task?.error ?? "unknown"),
  });
  return null;
}

export function DriftView({ filters, onFiltersChange }: DriftViewProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();

  const meQuery = useQuery(meQueryOptions());
  const isAdmin = meQuery.data?.role === "admin";
  const normalizedQuery = (filters.q ?? "").trim().toLowerCase();

  const summaryQuery = useQuery({
    ...reconcileSummaryQueryOptions(),
    enabled: isAdmin,
  });

  const openApiQuery: DriftListQuery = useMemo(
    () => ({
      open: true,
      system: filters.system || undefined,
      kind: filters.kind || undefined,
      managedBy: filters.managedBy,
      entitlement: filters.entitlement,
    }),
    [filters.entitlement, filters.kind, filters.managedBy, filters.system],
  );

  const closedApiQuery: DriftListQuery = useMemo(
    () => ({
      open: false,
      system: filters.system || undefined,
      kind: filters.kind || undefined,
      managedBy: filters.managedBy,
      entitlement: filters.entitlement,
    }),
    [filters.entitlement, filters.kind, filters.managedBy, filters.system],
  );

  const runsApiQuery: ReconcileRunsQuery = useMemo(
    () => ({
      system: filters.system || undefined,
    }),
    [filters.system],
  );

  const systemsQuery = useQuery({ ...systemsQueryOptions(), enabled: isAdmin });

  const openUnfilteredQuery = useQuery({
    ...driftListQueryOptions({ open: true }),
    enabled: isAdmin,
  });

  const getDriftItemKey = useCallback((item: DriftItem) => item.id, []);
  const getRunItemKey = useCallback((run: ReconcileRun) => run.id, []);

  const {
    query: openDriftQuery,
    items: rawOpenItems,
    canLoadMore: openCanLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) =>
      driftListQueryOptions(cursor ? { ...openApiQuery, cursor } : openApiQuery),
    getItemKey: getDriftItemKey,
    enabled: isAdmin && filters.tab === "drift",
    loadAll: Boolean(normalizedQuery),
  });

  const {
    query: closedDriftQuery,
    items: rawClosedItems,
    canLoadMore: closedCanLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) =>
      driftListQueryOptions(cursor ? { ...closedApiQuery, cursor } : closedApiQuery),
    getItemKey: getDriftItemKey,
    enabled: isAdmin && filters.tab === "closed",
    loadAll: Boolean(normalizedQuery),
  });

  const {
    query: runsQuery,
    items: rawRuns,
    canLoadMore: runsCanLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) =>
      reconcileRunsQueryOptions(cursor ? { ...runsApiQuery, cursor } : runsApiQuery),
    getItemKey: getRunItemKey,
    enabled: isAdmin && filters.tab === "runs",
    loadAll: Boolean(normalizedQuery),
  });

  const refreshMutation = useMutation(refreshSystemSnapshotMutationOptions());

  const [inFlightTasks, setInFlightTasks] = useState<Record<number, number>>({});
  const [inFlightAccountTasks, setInFlightAccountTasks] = useState<Record<number, number>>({});
  const [accountTaskItems, setAccountTaskItems] = useState<Record<number, DriftItem>>({});
  const [taskItems, setTaskItems] = useState<Record<number, DriftItem>>({});
  const [localErrors, setLocalErrors] = useState<Record<number, ConnectorErrorReason | null>>({});
  const [refreshTaskIds, setRefreshTaskIds] = useState<Record<string, number>>({});
  const [refreshErrors, setRefreshErrors] = useState<Record<string, ConnectorErrorReason | null>>(
    {},
  );

  const [acceptTarget, setAcceptTarget] = useState<DriftItem | null>(null);
  const [enforceTarget, setEnforceTarget] = useState<DriftItem | null>(null);
  const [enforceAccountTarget, setEnforceAccountTarget] = useState<DriftItem | null>(null);
  const [removeAccountAccessTarget, setRemoveAccountAccessTarget] = useState<DriftItem | null>(
    null,
  );
  const [linkTarget, setLinkTarget] = useState<DriftItem | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);

  const summary = summaryQuery.data;
  const openUnfilteredItems = openUnfilteredQuery.data?.items ?? [];

  const filteredOpenItems = useMemo(
    () => rawOpenItems.filter((item) => matchesDriftQuery(item, normalizedQuery)),
    [normalizedQuery, rawOpenItems],
  );

  const filteredClosedItems = useMemo(
    () => rawClosedItems.filter((item) => matchesDriftQuery(item, normalizedQuery)),
    [normalizedQuery, rawClosedItems],
  );

  const filteredRuns = useMemo(
    () => rawRuns.filter((run) => matchesRunQuery(run, normalizedQuery)),
    [normalizedQuery, rawRuns],
  );

  const handleRefreshSnapshot = (systemCode: string) => {
    setRefreshErrors((prev) => ({ ...prev, [systemCode]: null }));
    refreshMutation.mutate(systemCode, {
      onSuccess: (accepted) => {
        setRefreshTaskIds((prev) => ({ ...prev, [systemCode]: accepted.taskId }));
      },
      onError: (err) => {
        const code =
          err instanceof ApiError && err.reason ? (err.reason as ConnectorErrorReason) : "unknown";
        setRefreshErrors((prev) => ({ ...prev, [systemCode]: code }));
      },
    });
  };

  const handleTaskStarted = (item: DriftItem, taskId: number) => {
    setLocalErrors((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    setTaskItems((prev) => ({ ...prev, [item.id]: item }));
    setInFlightTasks((prev) => ({ ...prev, [item.id]: taskId }));
  };

  const handleAccountTasksStarted = (
    tasks: ReadonlyArray<{ driftId: number; taskId: number }>,
    item: DriftItem,
  ) => {
    const byId = new Map(rawOpenItems.map((entry) => [entry.id, entry]));
    setLocalErrors((prev) => {
      const next = { ...prev };
      for (const entry of tasks) {
        delete next[entry.driftId];
      }
      return next;
    });
    setTaskItems((prev) => {
      const next = { ...prev };
      for (const entry of tasks) {
        const matched = byId.get(entry.driftId);
        if (matched) {
          next[entry.driftId] = matched;
        }
      }
      return next;
    });
    setInFlightTasks((prev) => {
      const next = { ...prev };
      for (const entry of tasks) {
        next[entry.driftId] = entry.taskId;
      }
      return next;
    });
    toast.showSuccess(
      t("drift.enforceAccount.toast", {
        account: getAccountLabel(item),
        count: tasks.length,
      }),
    );
  };

  const handleAccountAccessTaskStarted = (accountId: number, taskId: number, item: DriftItem) => {
    setLocalErrors((prev) => {
      const next = { ...prev };
      for (const entry of rawOpenItems) {
        if (
          (entry.kind === "extra" || entry.kind === "direct_role") &&
          entry.account?.id === accountId
        ) {
          delete next[entry.id];
        }
      }
      return next;
    });
    setAccountTaskItems((prev) => ({ ...prev, [accountId]: item }));
    setInFlightAccountTasks((prev) => ({ ...prev, [accountId]: taskId }));
    toast.showSuccess(
      t("drift.removeAccountAccess.queuedToast", {
        account: getAccountLabel(item),
      }),
    );
  };

  const handleAccountAccessTaskDone = (accountId: number, item?: DriftItem) => {
    setInFlightAccountTasks((prev) => {
      const next = { ...prev };
      delete next[accountId];
      return next;
    });
    setAccountTaskItems((prev) => {
      const next = { ...prev };
      delete next[accountId];
      return next;
    });
    if (item) {
      toast.showSuccess(
        t("drift.removeAccountAccess.toast", {
          account: getAccountLabel(item),
        }),
      );
    }
    void queryClient.invalidateQueries({ queryKey: driftKeys.all });
  };

  const handleAccountAccessTaskFailed = (accountId: number, errorCode: ConnectorErrorReason) => {
    setInFlightAccountTasks((prev) => {
      const next = { ...prev };
      delete next[accountId];
      return next;
    });
    setAccountTaskItems((prev) => {
      const next = { ...prev };
      delete next[accountId];
      return next;
    });
    setLocalErrors((prev) => {
      const next = { ...prev };
      for (const entry of rawOpenItems) {
        if (
          (entry.kind === "extra" || entry.kind === "direct_role") &&
          entry.account?.id === accountId
        ) {
          next[entry.id] = errorCode;
        }
      }
      return next;
    });
    void queryClient.invalidateQueries({ queryKey: driftKeys.all });
  };

  const handleTaskDone = (driftId: number, item?: DriftItem) => {
    setInFlightTasks((prev) => {
      const next = { ...prev };
      delete next[driftId];
      return next;
    });
    setTaskItems((prev) => {
      const next = { ...prev };
      delete next[driftId];
      return next;
    });
    if (item) {
      const resourceName = item.entitlement?.name ?? getAccountLabel(item);
      toast.showSuccess(
        item.kind === "extra"
          ? t("drift.enforceExtra.toast", { resource: resourceName })
          : item.kind === "direct_role"
            ? t("drift.enforceDirectRole.toast", { target: getAccountLabel(item) })
            : item.kind === "object"
              ? t("drift.enforceObject.toast", { resource: resourceName })
              : item.kind === "account"
                ? t(
                    item.accountState?.expectedEnabled === false
                      ? "drift.enforceAccountState.disableToast"
                      : "drift.enforceAccountState.enableToast",
                    { account: getAccountLabel(item) },
                  )
                : t("drift.enforceMissing.toast", { resource: resourceName }),
      );
    }
    void queryClient.invalidateQueries({ queryKey: driftKeys.all });
  };

  const handleTaskFailed = (driftId: number, errorCode: ConnectorErrorReason) => {
    setInFlightTasks((prev) => {
      const next = { ...prev };
      delete next[driftId];
      return next;
    });
    setLocalErrors((prev) => ({ ...prev, [driftId]: errorCode }));
    void queryClient.invalidateQueries({ queryKey: driftKeys.all });
  };

  const latestRunTime = useMemo(() => {
    const timestamps = (summary?.systems ?? [])
      .map((s) => toIsoStringOrNull(s.lastRun?.finishedAt ?? s.lastRun?.startedAt))
      .filter((ts): ts is string => Boolean(ts))
      .sort();
    return timestamps[timestamps.length - 1];
  }, [summary?.systems]);

  const handleRefreshDone = (code: string, name: string) => {
    setRefreshTaskIds((prev) => {
      const next = { ...prev };
      delete next[code];
      return next;
    });
    toast.showSuccess(t("systems.toastRefreshed", { system: name }));
    void queryClient.invalidateQueries({ queryKey: driftKeys.summary });
  };

  const handleRefreshFailed = (code: string, errorCode: ConnectorErrorReason) => {
    setRefreshTaskIds((prev) => {
      const next = { ...prev };
      delete next[code];
      return next;
    });
    setRefreshErrors((prev) => ({ ...prev, [code]: errorCode }));
  };

  const summaryLabel = t("drift.summary.aria");
  const leadText = t("drift.lead");

  if (meQuery.isLoading) {
    return (
      <div className="stack">
        <PageHead
          title={t("drift.title")}
          lead={leadText}
          summary={{ state: "loading", label: summaryLabel }}
        />
        <Panel>
          <PanelBody>
            <SkeletonRows rows={4} />
          </PanelBody>
        </Panel>
      </div>
    );
  }

  if (meQuery.isError && !meQuery.data) {
    return (
      <div className="stack">
        <PageHead
          title={t("drift.title")}
          lead={leadText}
          summary={{ state: "unavailable", label: summaryLabel }}
        />
        <Panel>
          <BlockErrorState
            description={getErrorDisplay(meQuery.error, locale).description}
            onRetry={() => void meQuery.refetch()}
          />
        </Panel>
      </div>
    );
  }

  if (!isAdmin) {
    return <NoAccessState requiredAccess="admin" />;
  }

  const totalOpenFromSummary = summary
    ? summary.systems.reduce((sum, s) => sum + s.openDriftCount, 0)
    : undefined;
  const totalOpenCount =
    totalOpenFromSummary !== undefined
      ? totalOpenFromSummary
      : openUnfilteredQuery.data !== undefined
        ? openUnfilteredItems.length
        : undefined;

  const extraOpenCount = openUnfilteredItems.filter((i) => i.kind === "extra").length;
  const missingOpenCount = openUnfilteredItems.filter((i) => i.kind === "missing").length;
  const objectOpenCount = openUnfilteredItems.filter((i) => i.kind === "object").length;
  const accountOpenCount = openUnfilteredItems.filter((i) => i.kind === "account").length;
  const directRoleOpenCount = openUnfilteredItems.filter((i) => i.kind === "direct_role").length;

  const showSummaryFigure =
    !summaryQuery.isLoading &&
    !summaryQuery.isError &&
    totalOpenCount !== undefined &&
    totalOpenCount > 0;

  const hasActiveFilters = Boolean(
    filters.system ||
      (filters.tab !== "runs" && (filters.kind || filters.managedBy)) ||
      filters.entitlement ||
      normalizedQuery.length > 0,
  );

  const resetFilters = () => {
    onFiltersChange({ tab: filters.tab });
  };

  // The summary names systems without their connector type; the System filter groups by it.
  const systemTypes = new Map(
    systemsQuery.data?.items.map((item) => [item.code, item.type] as const),
  );
  const systemFilter = systemFilterModel({
    systems: (summary?.systems ?? []).map(({ system }) => ({
      code: system.code,
      name: system.name,
      type: systemTypes.get(system.code),
    })),
    selection: { system: filters.system },
    filterLabel: t("catalog.systemFilterLabel"),
    allLabel: t("drift.filterAllSystems"),
    t,
  });
  const selectSystem = ({ system }: SystemSelection) => {
    onFiltersChange({ ...filters, system });
  };

  const kindValue: DriftKindFilter = filters.kind ?? "all";
  const selectKind = (kind: DriftKindFilter) => {
    onFiltersChange({ ...filters, kind: kind === "all" ? undefined : kind });
  };
  const allKindsOption: { value: DriftKindFilter; label: string } = {
    value: "all",
    label: t("drift.filterAllKinds"),
  };
  const kindGroups: { label: string; options: { value: DriftKindFilter; label: string }[] }[] = [
    {
      label: t("drift.filterGroupDirection"),
      options: [
        { value: "extra", label: t("drift.filterExtra") },
        { value: "missing", label: t("drift.filterMissing") },
      ],
    },
    {
      label: t("drift.filterGroupDiffers"),
      options: [
        { value: "object", label: t("drift.filterObject") },
        { value: "account", label: t("drift.filterAccount") },
        { value: "direct_role", label: t("drift.filterDirectRole") },
      ],
    },
  ];

  type ManagedByValue = NonNullable<DriftFilters["managedBy"]> | "";
  const managedByOptions: { value: ManagedByValue; label: string }[] = [
    { value: "", label: t("drift.filterAllManagement") },
    { value: "dopusk", label: t("drift.managedByDopuskShort") },
    { value: "leads", label: t("drift.managedByLeadsShort") },
  ];
  const selectManagedBy = (managedBy: ManagedByValue) => {
    onFiltersChange({ ...filters, managedBy: managedBy || undefined });
  };

  const activeFilterCount =
    Number(Boolean(filters.system)) +
    Number(filters.tab !== "runs" && Boolean(filters.kind)) +
    Number(filters.tab !== "runs" && Boolean(filters.managedBy)) +
    Number(Boolean(filters.entitlement));

  const activeTabQuery =
    filters.tab === "drift"
      ? openDriftQuery
      : filters.tab === "closed"
        ? closedDriftQuery
        : runsQuery;

  const activeCanLoadMore =
    filters.tab === "drift"
      ? openCanLoadMore
      : filters.tab === "closed"
        ? closedCanLoadMore
        : runsCanLoadMore;

  const activeVisibleCount =
    filters.tab === "drift"
      ? filteredOpenItems.length
      : filters.tab === "closed"
        ? filteredClosedItems.length
        : filteredRuns.length;

  const lostConnectionQuery =
    summaryQuery.isError && summaryQuery.data
      ? summaryQuery
      : filters.tab === "runs" && activeTabQuery.isError && activeTabQuery.data
        ? activeTabQuery
        : null;

  const activeBanner = lostConnectionQuery ? (
    <LostConnectionBanner
      lastDataAt={lostConnectionQuery.dataUpdatedAt}
      onRetry={() =>
        void (lostConnectionQuery === activeTabQuery && activeTabQuery.isFetchNextPageError
          ? activeTabQuery.fetchNextPage()
          : lostConnectionQuery.refetch())
      }
    />
  ) : summary?.globalCeiling ? (
    <Banner tone={summary.globalCeiling === "off" ? "err" : "warn"}>
      {summary.globalCeiling === "off"
        ? t("drift.banner.globalOff")
        : t("drift.banner.globalObserve")}
    </Banner>
  ) : null;

  const emptyClearDescription = latestRunTime
    ? t("drift.empty.lastRun", {
        time: formatDateTime(latestRunTime, locale),
        count: summary?.systems.length ?? 0,
      })
    : t("drift.empty.noRuns");

  const activeRowCount =
    filters.tab === "drift"
      ? filteredOpenItems.length
      : filters.tab === "closed"
        ? filteredClosedItems.length
        : filteredRuns.length;

  const summaryPanel = (
    <DriftSummaryPanel
      summary={summary}
      isLoading={summaryQuery.isLoading}
      isError={summaryQuery.isError}
      error={summaryQuery.error}
      onRetry={() => void summaryQuery.refetch()}
      refreshTaskIds={refreshTaskIds}
      refreshErrors={refreshErrors}
      onRefreshSnapshot={handleRefreshSnapshot}
    />
  );

  return (
    <div className="stack">
      {Object.entries(inFlightTasks).map(([idStr, taskId]) => {
        const driftId = Number(idStr);
        return (
          <DriftTaskPoller
            key={`${driftId}:${taskId}`}
            driftId={driftId}
            taskId={taskId}
            item={taskItems[driftId]}
            onDone={handleTaskDone}
            onFailed={handleTaskFailed}
          />
        );
      })}

      {Object.entries(inFlightAccountTasks).map(([idStr, taskId]) => {
        const accountId = Number(idStr);
        return (
          <AccountAccessTaskPoller
            key={`account:${accountId}:${taskId}`}
            accountId={accountId}
            taskId={taskId}
            item={accountTaskItems[accountId]}
            onDone={handleAccountAccessTaskDone}
            onFailed={handleAccountAccessTaskFailed}
          />
        );
      })}

      {Object.entries(refreshTaskIds).map(([code, taskId]) => {
        const sysName = summary?.systems.find((s) => s.system.code === code)?.system.name ?? code;
        return (
          <SystemRefreshPoller
            key={`${code}:${taskId}`}
            systemCode={code}
            systemName={sysName}
            taskId={taskId}
            onDone={handleRefreshDone}
            onFailed={handleRefreshFailed}
          />
        );
      })}

      <PageHead
        title={t("drift.title")}
        lead={leadText}
        summary={
          summaryQuery.isLoading
            ? { state: "loading", label: summaryLabel }
            : showSummaryFigure
              ? {
                  state: "ready",
                  label: summaryLabel,
                  figure: totalOpenCount,
                  unit: t("drift.summary.unit"),
                  tone: "warn",
                  segments:
                    !openUnfilteredQuery.data?.nextCursor &&
                    extraOpenCount +
                      missingOpenCount +
                      objectOpenCount +
                      accountOpenCount +
                      directRoleOpenCount >
                      0
                      ? [
                          { tone: "warn", value: extraOpenCount, label: t("drift.summary.extra") },
                          {
                            tone: "err",
                            value: missingOpenCount,
                            label: t("drift.summary.missing"),
                          },
                          ...(objectOpenCount > 0
                            ? [
                                {
                                  tone: "now" as const,
                                  value: objectOpenCount,
                                  label: t("drift.summary.object"),
                                },
                              ]
                            : []),
                          ...(accountOpenCount > 0
                            ? [
                                {
                                  tone: "now" as const,
                                  value: accountOpenCount,
                                  label: t("drift.summary.account"),
                                },
                              ]
                            : []),
                          ...(directRoleOpenCount > 0
                            ? [
                                {
                                  tone: "now" as const,
                                  value: directRoleOpenCount,
                                  label: t("drift.summary.directRole"),
                                },
                              ]
                            : []),
                        ]
                      : undefined,
                }
              : { state: "unavailable", label: summaryLabel }
        }
        tabs={
          <Tabs
            ariaLabel={t("drift.tabs.aria")}
            value={filters.tab}
            onValueChange={(nextTab: DriftTab) =>
              onFiltersChange({
                ...filters,
                tab: nextTab,
                kind: nextTab === "runs" ? undefined : filters.kind,
                managedBy: nextTab === "runs" ? undefined : filters.managedBy,
              })
            }
            items={[
              {
                value: "drift",
                label: t("drift.tabs.drift"),
                count: totalOpenCount,
              },
              {
                value: "closed",
                label: t("drift.tabs.closed"),
                count:
                  closedDriftQuery.data && !closedCanLoadMore ? rawClosedItems.length : undefined,
              },
              {
                value: "runs",
                label: t("drift.tabs.runs"),
                count: runsQuery.data && !runsCanLoadMore ? rawRuns.length : undefined,
              },
            ]}
          />
        }
      />

      {filters.tab !== "runs" ? (
        <ModeListState query={activeTabQuery} />
      ) : runsQuery.isFetching && !runsQuery.isFetchingNextPage ? (
        <p className="sm mu" role="status">
          {t("common.loadingMore")}
        </p>
      ) : null}
      {activeBanner ? (
        <div>
          {activeBanner}
          {summaryPanel}
        </div>
      ) : (
        summaryPanel
      )}

      <Panel>
        <PanelHeader tools>
          <div className="fld c fld-filter tb-q">
            <SearchIcon />
            <input
              type="search"
              value={filters.q ?? ""}
              aria-label={t("drift.searchAria")}
              placeholder={t("drift.searchPlaceholder")}
              onChange={(e) =>
                onFiltersChange(
                  {
                    ...filters,
                    q: e.target.value || undefined,
                  },
                  true,
                )
              }
            />
          </div>

          {systemFilter.shown ? (
            <SystemFilterSelect
              model={systemFilter}
              label={t("catalog.systemFilterLabel")}
              onSelect={selectSystem}
              className="tb-1"
            />
          ) : null}

          {filters.tab !== "runs" ? (
            <>
              <FilterSelect
                label={t("drift.col.kind")}
                options={[allKindsOption]}
                groups={kindGroups}
                value={kindValue}
                onValueChange={selectKind}
                active={kindValue !== "all"}
                className="tb-wide"
              />
              <FilterSelect
                label={t("common.managedBy")}
                options={managedByOptions}
                value={filters.managedBy ?? ""}
                onValueChange={selectManagedBy}
                active={Boolean(filters.managedBy)}
                renderValue={(option, value) =>
                  value === "" ? t("common.all") : (option?.label ?? value)
                }
                className="tb-wide"
              />
            </>
          ) : null}

          {hasActiveFilters ? (
            <Button
              variant="tertiary"
              size="sm"
              className="tb-x"
              aria-label={t("common.resetFilters")}
              onClick={resetFilters}
            >
              {t("common.reset")}
            </Button>
          ) : null}

          <FiltersButton
            label={t("common.filters")}
            activeCount={activeFilterCount}
            onClick={() => setFiltersOpen(true)}
          />
        </PanelHeader>

        <FiltersDrawer
          open={filtersOpen}
          onOpenChange={setFiltersOpen}
          title={t("common.filters")}
          closeLabel={t("common.close")}
          applyLabel={t("common.showCount", {
            count: formatCountWithMore(activeVisibleCount, activeCanLoadMore, t),
          })}
          resetLabel={t("common.resetFilters")}
          onReset={resetFilters}
          canReset={hasActiveFilters}
        >
          {systemFilter.shown ? (
            <SystemFilterField
              id="drift-drawer-system"
              model={systemFilter}
              label={t("catalog.systemFilterLabel")}
              onSelect={selectSystem}
            />
          ) : null}
          {filters.tab !== "runs" ? (
            <>
              <SelectField
                id="drift-drawer-kind"
                label={t("drift.col.kind")}
                options={[allKindsOption, ...kindGroups.flatMap((group) => group.options)]}
                value={kindValue}
                onValueChange={selectKind}
              />
              <SelectField
                id="drift-drawer-managed-by"
                label={t("common.managedBy")}
                options={managedByOptions}
                value={filters.managedBy ?? ""}
                onValueChange={selectManagedBy}
              />
            </>
          ) : null}
        </FiltersDrawer>

        <PanelBody>
          {filters.tab === "drift" ? (
            openDriftQuery.isLoading ? (
              <SkeletonRows rows={4} />
            ) : openDriftQuery.isError && !openDriftQuery.data ? null : normalizedQuery &&
              openCanLoadMore &&
              !openDriftQuery.isFetchNextPageError &&
              filteredOpenItems.length === 0 ? (
              <p>{t("common.searchingMore")}</p>
            ) : filteredOpenItems.length === 0 ? (
              hasActiveFilters ? (
                <EmptyState
                  art="search"
                  title={t("kit.state.searchTitle")}
                  description={t("kit.state.searchBody")}
                  action={
                    <Button variant="secondary" size="sm" onClick={resetFilters}>
                      {t("common.resetFilters")}
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  art="clear"
                  title={t("drift.empty.title")}
                  description={emptyClearDescription}
                />
              )
            ) : (
              <DriftItemsTable
                mode="open"
                items={filteredOpenItems}
                summary={summary}
                inFlightTasks={inFlightTasks}
                inFlightAccountTasks={inFlightAccountTasks}
                localErrors={localErrors}
                groupByKind={!filters.kind}
                onAccept={(item) => setAcceptTarget(item)}
                onEnforce={(item) =>
                  setEnforceTarget({ ...item, lastError: localErrors[item.id] ?? item.lastError })
                }
                onEnforceAccount={(item) => setEnforceAccountTarget(item)}
                onRemoveAccountAccess={(item) => setRemoveAccountAccessTarget(item)}
                onLink={(item) => setLinkTarget(item)}
              />
            )
          ) : filters.tab === "closed" ? (
            closedDriftQuery.isLoading ? (
              <SkeletonRows rows={4} />
            ) : closedDriftQuery.isError && !closedDriftQuery.data ? null : normalizedQuery &&
              closedCanLoadMore &&
              !closedDriftQuery.isFetchNextPageError &&
              filteredClosedItems.length === 0 ? (
              <p>{t("common.searchingMore")}</p>
            ) : filteredClosedItems.length === 0 ? (
              hasActiveFilters ? (
                <EmptyState
                  art="search"
                  title={t("kit.state.searchTitle")}
                  description={t("kit.state.searchBody")}
                  action={
                    <Button variant="secondary" size="sm" onClick={resetFilters}>
                      {t("common.resetFilters")}
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  art="empty"
                  title={t("drift.closedEmpty.title")}
                  description={t("drift.closedEmpty.body")}
                />
              )
            ) : (
              <DriftItemsTable
                mode="closed"
                items={filteredClosedItems}
                summary={summary}
                inFlightTasks={inFlightTasks}
                inFlightAccountTasks={inFlightAccountTasks}
                localErrors={localErrors}
                groupByKind={false}
                onAccept={(item) => setAcceptTarget(item)}
                onEnforce={(item) => setEnforceTarget(item)}
                onEnforceAccount={(item) => setEnforceAccountTarget(item)}
                onRemoveAccountAccess={(item) => setRemoveAccountAccessTarget(item)}
                onLink={(item) => setLinkTarget(item)}
              />
            )
          ) : runsQuery.isLoading ? (
            <SkeletonRows rows={4} />
          ) : runsQuery.isError && !runsQuery.data ? (
            <BlockErrorState
              title={t("drift.runsErrorTitle")}
              description={getErrorDisplay(runsQuery.error, locale).description}
              onRetry={() => void runsQuery.refetch()}
            />
          ) : normalizedQuery &&
            runsCanLoadMore &&
            !runsQuery.isFetchNextPageError &&
            filteredRuns.length === 0 ? (
            <p>{t("common.searchingMore")}</p>
          ) : filteredRuns.length === 0 ? (
            hasActiveFilters ? (
              <EmptyState
                art="search"
                title={t("kit.state.searchTitle")}
                description={t("kit.state.searchBody")}
                action={
                  <Button variant="secondary" size="sm" onClick={resetFilters}>
                    {t("common.resetFilters")}
                  </Button>
                }
              />
            ) : (
              <EmptyState
                art="empty"
                title={t("drift.runsEmpty.title")}
                description={t("drift.runsEmpty.body")}
              />
            )
          ) : (
            <ReconcileRunsTable runs={filteredRuns} />
          )}
        </PanelBody>

        {activeRowCount > 0 || activeCanLoadMore ? (
          <PanelFooter
            count={
              activeCanLoadMore
                ? t("drift.footerCountMore", {
                    count: formatCountWithMore(activeRowCount, true, t),
                  })
                : selectPlural(activeRowCount, locale, {
                    one: t("drift.footerCountOne", { count: activeRowCount }),
                    few: t("drift.footerCountFew", { count: activeRowCount }),
                    other: t("drift.footerCountOther", { count: activeRowCount }),
                  })
            }
            note={
              activeTabQuery.isFetchNextPageError ? (
                <span className="err-tx">
                  {getErrorDisplay(activeTabQuery.error, locale).description}
                </span>
              ) : normalizedQuery && activeCanLoadMore ? (
                t("common.searchingMore")
              ) : (
                <>
                  {t("drift.footerNotePrefix")}
                  <Link to={"/people" as "/"}>{t("drift.footerPersonLink")}</Link>
                  {t("drift.footerOr")}
                  <Link to={"/catalog" as "/"}>{t("drift.footerCatalogLink")}</Link>
                  {t("drift.footerNoteMiddle")}
                  <Link to="/catalog" search={{ tab: "manage" }}>
                    {t("drift.footerCatalogAdminLink")}
                  </Link>
                  {t("drift.footerNoteSuffix")}
                </>
              )
            }
            actions={
              activeCanLoadMore ? (
                <ShowMoreButton
                  hasMore={activeCanLoadMore}
                  isFetchingNextPage={activeTabQuery.isFetchingNextPage}
                  isFetchNextPageError={activeTabQuery.isFetchNextPageError}
                  onLoadMore={() => void activeTabQuery.fetchNextPage()}
                />
              ) : undefined
            }
          />
        ) : null}
      </Panel>

      <AcceptDriftDialog
        item={acceptTarget}
        onOpenChange={(next) => {
          if (!next) setAcceptTarget(null);
        }}
      />

      <EnforceDriftDialog
        item={enforceTarget?.kind === "account" ? null : enforceTarget}
        onOpenChange={(next) => {
          if (!next) setEnforceTarget(null);
        }}
        onTaskStarted={(driftId, taskId) => {
          if (enforceTarget && enforceTarget.id === driftId) {
            handleTaskStarted(enforceTarget, taskId);
          }
        }}
      />

      <AccountStateDriftDialog
        item={enforceTarget?.kind === "account" ? enforceTarget : null}
        onOpenChange={(next) => {
          if (!next) setEnforceTarget(null);
        }}
        onTaskStarted={(driftId, taskId) => {
          if (enforceTarget && enforceTarget.id === driftId) {
            handleTaskStarted(enforceTarget, taskId);
          }
        }}
      />

      <EnforceAccountDriftDialog
        item={enforceAccountTarget}
        items={rawOpenItems}
        onOpenChange={(next) => {
          if (!next) setEnforceAccountTarget(null);
        }}
        onTasksStarted={handleAccountTasksStarted}
      />

      <RemoveAccountAccessDialog
        item={removeAccountAccessTarget}
        onOpenChange={(next) => {
          if (!next) setRemoveAccountAccessTarget(null);
        }}
        onTaskStarted={handleAccountAccessTaskStarted}
      />

      <LinkPersonDialog
        item={linkTarget}
        onOpenChange={(next) => {
          if (!next) setLinkTarget(null);
        }}
      />
    </div>
  );
}
