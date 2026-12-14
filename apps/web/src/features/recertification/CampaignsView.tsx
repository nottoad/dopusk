import type {
  RecertificationCampaign,
  RecertificationCampaignStatus,
  RecertificationScopeKind,
} from "@dopusk/contract";
import { formatDate, selectPlural } from "@dopusk/i18n";
import {
  Banner,
  Button,
  ConfirmDialog,
  EmptyState,
  FilterSelect,
  FiltersButton,
  FiltersDrawer,
  MiniProgress,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SelectField,
  SkeletonRows,
  StatusBadge,
  type StatusShape,
  type StatusTone,
  type StepState,
  type SummaryProps,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { useCallback, useMemo, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminSettingsQueryOptions,
  cancelRecertificationCampaignMutationOptions,
  meQueryOptions,
  recertificationCampaignsQueryOptions,
  recertificationKeys,
} from "../../services";
import { linkInText, PersonLink } from "../links";
import { formatCountWithMore, ShowMoreButton } from "../lists/ShowMoreButton";
import { TableMeta } from "../lists/TableMeta";
import { useInfiniteList } from "../lists/useInfiniteList";
import { BlockErrorState, LostConnectionBanner, NoAccessState } from "../shell/StateScreens";
import { CreateCampaignDialog } from "./CreateCampaignDialog";

export interface CampaignsViewProps {
  statusFilter?: RecertificationCampaignStatus;
  scopeKindFilter?: RecertificationScopeKind;
  onStatusChange: (status?: RecertificationCampaignStatus) => void;
  onScopeKindChange: (scopeKind?: RecertificationScopeKind) => void;
  onResetFilters: () => void;
}

const campaignsFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof campaignsFeatures, RecertificationCampaign>();

function statusBadgeMeta(status: RecertificationCampaignStatus): {
  tone: StatusTone;
  shape: StatusShape;
} {
  switch (status) {
    case "open":
      return { tone: "now", shape: "clock" };
    case "completed":
      return { tone: "default", shape: "check" };
    case "cancelled":
      return { tone: "muted", shape: "cross" };
  }
}

function progressStates(counts: RecertificationCampaign["counts"]): StepState[] {
  const { total, confirmed, revoked, skipped } = counts;
  if (total === 0) return ["done", "done", "done", "done"];
  const done = confirmed + revoked + skipped;
  const filled = Math.round((done / total) * 4);
  return Array.from({ length: 4 }, (_, index) => {
    if (index < filled) return "done";
    if (index === filled && counts.pending > 0) return "current";
    return "upcoming";
  });
}

export function CampaignsView({
  statusFilter,
  scopeKindFilter,
  onStatusChange,
  onScopeKindChange,
  onResetFilters,
}: CampaignsViewProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();

  const meQuery = useQuery(meQueryOptions());
  const me = meQuery.data;
  const isAdmin = me?.role === "admin";

  const settingsQuery = useQuery({
    ...adminSettingsQueryOptions(),
    enabled: isAdmin,
  });
  const recertificationEnabled = settingsQuery.data?.settings.recertificationEnabled;
  const defaultDueDays = settingsQuery.data?.settings.recertificationDueDays ?? 14;

  const getCampaignKey = useCallback((item: RecertificationCampaign) => item.id, []);
  const {
    query: campaignsQuery,
    items,
    canLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) =>
      recertificationCampaignsQueryOptions({
        ...(statusFilter ? { status: statusFilter } : {}),
        ...(scopeKindFilter ? { scopeKind: scopeKindFilter } : {}),
        ...(cursor ? { cursor } : {}),
      }),
    getItemKey: getCampaignKey,
    enabled: isAdmin,
  });

  const hasFilters = statusFilter !== undefined || scopeKindFilter !== undefined;
  const summaryList = useInfiniteList({
    getOptions: (cursor) => recertificationCampaignsQueryOptions(cursor ? { cursor } : undefined),
    getItemKey: getCampaignKey,
    enabled: isAdmin && hasFilters,
    loadAll: true,
  });

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [cancelling, setCancelling] = useState<RecertificationCampaign | null>(null);
  const [cancelError, setCancelError] = useState<string | undefined>();
  const cancelMutation = useMutation(cancelRecertificationCampaignMutationOptions());

  const summaryItems = hasFilters ? summaryList.items : items;
  const summaryLoading =
    meQuery.isLoading || (hasFilters ? summaryList.query.isLoading : campaignsQuery.isLoading);
  const summaryError = hasFilters ? summaryList.query.isError : campaignsQuery.isError;

  const summary = useMemo<SummaryProps>(() => {
    const label = t("recertification.admin.summaryAria");
    if (summaryLoading) return { state: "loading", label };
    if (summaryError || summaryItems.length === 0) return { state: "unavailable", label };

    const openCampaigns = summaryItems.filter((item) => item.status === "open");
    const openCount = openCampaigns.length;
    const pendingTasks = openCampaigns.reduce((sum, item) => sum + item.counts.pending, 0);
    const unit = selectPlural(openCount, locale, {
      one: t("recertification.admin.summaryUnitOne"),
      few: t("recertification.admin.summaryUnitFew"),
      many: t("recertification.admin.summaryUnitOther"),
      other: t("recertification.admin.summaryUnitOther"),
    });

    return {
      state: "ready",
      label,
      figure: openCount,
      unit,
      tone: openCount > 0 && pendingTasks > 0 ? "now" : "default",
      note: t("recertification.admin.summaryNote", {
        total: summaryItems.length,
        pending: pendingTasks,
      }),
    };
  }, [summaryLoading, summaryError, summaryItems, locale, t]);

  const formatScopeLabel = useCallback(
    (scope: RecertificationCampaign["scope"]): string => {
      switch (scope.kind) {
        case "all":
          return t("recertification.admin.scopeAll");
        case "system":
          return `${t("recertification.admin.scopeSystem")} · ${scope.systemName}`;
        case "entitlement":
          return `${scope.entitlementName} · ${scope.systemName}`;
      }
    },
    [t],
  );

  const columns = useMemo(
    () => [
      columnHelper.display({
        id: "campaign",
        header: () => t("recertification.admin.colCampaign"),
        cell: ({ row }) => {
          const item = row.original;
          const createdDate = formatDate(item.createdAt, locale, "short");
          return (
            <div className="col min-w-0 gap-ui-4">
              <span className="b cut" title={item.title}>
                {item.title}
              </span>
              <span className="sm mu">
                {item.createdBy
                  ? linkInText(
                      t("recertification.admin.createdBy", { date: createdDate }),
                      "person",
                      <PersonLink person={item.createdBy} viewer={{ me }} variant="inline" />,
                    )
                  : t("recertification.admin.createdAuto", { date: createdDate })}
              </span>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "scope",
        header: () => t("recertification.admin.colScope"),
        cell: ({ row }) => {
          const label = formatScopeLabel(row.original.scope);
          return (
            <span className="cut" title={label}>
              {label}
            </span>
          );
        },
      }),
      columnHelper.display({
        id: "status",
        header: () => t("recertification.admin.colStatus"),
        cell: ({ row }) => {
          const badge = statusBadgeMeta(row.original.status);
          return (
            <StatusBadge
              tone={badge.tone}
              shape={badge.shape}
              label={t(`recertification.admin.status.${row.original.status}`)}
            />
          );
        },
      }),
      columnHelper.display({
        id: "due",
        header: () => t("recertification.admin.colDue"),
        cell: ({ row }) => (
          <span className="mono">{formatDate(row.original.dueAt, locale, "short")}</span>
        ),
      }),
      columnHelper.display({
        id: "progress",
        header: () => t("recertification.admin.colProgress"),
        cell: ({ row }) => {
          const { counts } = row.original;
          const done = counts.confirmed + counts.revoked + counts.skipped;
          const detail = t("recertification.admin.counts", {
            confirmed: counts.confirmed,
            revoked: counts.revoked,
            skipped: counts.skipped,
            pending: counts.pending,
          });
          return (
            <div className="recert-counts">
              <div className="recert-counts-top">
                <MiniProgress
                  states={progressStates(counts)}
                  ariaLabel={t("recertification.admin.countsTotal", { done, total: counts.total })}
                />
                <span className="sm mono">
                  {t("recertification.admin.countsTotal", { done, total: counts.total })}
                </span>
              </div>
              <span className="sm mu cut" title={detail}>
                {detail}
              </span>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "actions",
        header: () => t("recertification.admin.colActions"),
        cell: ({ row }) => {
          const item = row.original;
          if (item.status !== "open") return null;
          return (
            <span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setCancelError(undefined);
                  setCancelling(item);
                }}
              >
                {t("recertification.admin.cancelAction")}
              </Button>
            </span>
          );
        },
      }),
    ],
    [t, locale, me, formatScopeLabel],
  );

  const table = useTable({
    features: campaignsFeatures,
    columns,
    data: items,
    getRowId: (row) => String(row.id),
  });

  const statusOptions = useMemo(
    () => [
      { value: "all", label: t("recertification.admin.filterStatusAll") },
      { value: "open", label: t("recertification.admin.status.open") },
      { value: "completed", label: t("recertification.admin.status.completed") },
      { value: "cancelled", label: t("recertification.admin.status.cancelled") },
    ],
    [t],
  );
  const scopeOptions = useMemo(
    () => [
      { value: "all_scopes", label: t("recertification.admin.filterScopeAll") },
      { value: "all", label: t("recertification.admin.scopeAll") },
      { value: "system", label: t("recertification.admin.scopeSystem") },
      { value: "entitlement", label: t("recertification.admin.scopeEntitlement") },
    ],
    [t],
  );
  const activeFilterCount =
    (statusFilter !== undefined ? 1 : 0) + (scopeKindFilter !== undefined ? 1 : 0);

  if (me && !isAdmin) {
    return <NoAccessState requiredAccess="admin" />;
  }

  if (campaignsQuery.error instanceof ApiError && campaignsQuery.error.is("forbidden")) {
    return (
      <NoAccessState
        requiredAccess="admin"
        description={getErrorDisplay(campaignsQuery.error, locale).description}
      />
    );
  }

  const columnMeta: Record<string, { label?: string; priorityClass?: string }> = {
    scope: { label: t("recertification.admin.colScope"), priorityClass: "col-p-med" },
    status: { label: t("recertification.admin.colStatus") },
    due: { label: t("recertification.admin.colDue"), priorityClass: "col-p-med" },
    progress: { label: t("recertification.admin.colProgress"), priorityClass: "col-p-low" },
  };

  const countLabel = selectPlural(items.length, locale, {
    one: t("recertification.admin.footerCountOne", {
      count: formatCountWithMore(items.length, canLoadMore, t),
    }),
    few: t("recertification.admin.footerCountFew", {
      count: formatCountWithMore(items.length, canLoadMore, t),
    }),
    many: t("recertification.admin.footerCountOther", {
      count: formatCountWithMore(items.length, canLoadMore, t),
    }),
    other: t("recertification.admin.footerCountOther", {
      count: formatCountWithMore(items.length, canLoadMore, t),
    }),
  });

  return (
    <div className="stack">
      <PageHead
        title={t("recertification.admin.title")}
        lead={t("recertification.admin.lead")}
        summary={summary}
        actions={
          recertificationEnabled !== false ? (
            <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
              {t("recertification.admin.createAction")}
            </Button>
          ) : undefined
        }
      />

      {recertificationEnabled === false ? (
        <Banner
          tone="warn"
          action={
            <Link to="/admin/settings" className="btn t">
              {t("recertification.admin.openSettings")}
            </Link>
          }
        >
          {t("recertification.admin.disabledBanner")}
        </Banner>
      ) : null}

      {campaignsQuery.isError && campaignsQuery.data ? (
        <LostConnectionBanner
          lastDataAt={campaignsQuery.dataUpdatedAt}
          onRetry={() =>
            void (campaignsQuery.isFetchNextPageError
              ? campaignsQuery.fetchNextPage()
              : campaignsQuery.refetch())
          }
        />
      ) : null}

      <Panel>
        <PanelHeader tools>
          <FilterSelect<string>
            id="campaigns-filter-status"
            label={t("recertification.admin.filterStatus")}
            ariaLabel={t("recertification.admin.filterStatus")}
            value={statusFilter ?? "all"}
            onValueChange={(value) =>
              onStatusChange(value === "all" ? undefined : (value as RecertificationCampaignStatus))
            }
            options={statusOptions}
            active={statusFilter !== undefined}
            renderValue={(opt, val) => (val === "all" ? t("common.all") : (opt?.label ?? val))}
            title={
              statusFilter === undefined
                ? `${t("recertification.admin.filterStatus")}: ${t("common.all")}`
                : undefined
            }
            className="tb-1"
          />
          <FilterSelect<string>
            id="campaigns-filter-scope"
            label={t("recertification.admin.filterScope")}
            ariaLabel={t("recertification.admin.filterScope")}
            value={scopeKindFilter ?? "all_scopes"}
            onValueChange={(value) =>
              onScopeKindChange(
                value === "all_scopes" ? undefined : (value as RecertificationScopeKind),
              )
            }
            options={scopeOptions}
            active={scopeKindFilter !== undefined}
            renderValue={(opt, val) =>
              val === "all_scopes" ? t("common.all") : (opt?.label ?? val)
            }
            title={
              scopeKindFilter === undefined
                ? `${t("recertification.admin.filterScope")}: ${t("common.all")}`
                : undefined
            }
            className="tb-wide"
          />
          {hasFilters ? (
            <Button
              variant="tertiary"
              size="sm"
              className="tb-x"
              aria-label={t("common.resetFilters")}
              onClick={onResetFilters}
            >
              {t("common.reset")}
            </Button>
          ) : null}
          <FiltersButton
            label={t("common.filters")}
            activeCount={activeFilterCount}
            tiers={["compact", "mobile"]}
            onClick={() => setDrawerOpen(true)}
          />
        </PanelHeader>

        <PanelBody>
          {campaignsQuery.isLoading ? (
            <SkeletonRows rows={4} />
          ) : campaignsQuery.isError && !campaignsQuery.data ? (
            <BlockErrorState
              description={getErrorDisplay(campaignsQuery.error, locale).description}
              onRetry={() => void campaignsQuery.refetch()}
            />
          ) : items.length === 0 ? (
            <EmptyState
              art={hasFilters ? "search" : "empty"}
              title={
                hasFilters
                  ? t("recertification.admin.filterEmptyTitle")
                  : t("recertification.admin.emptyTitle")
              }
              description={
                hasFilters
                  ? t("recertification.admin.filterEmptyBody")
                  : t("recertification.admin.emptyBody")
              }
              action={
                hasFilters ? (
                  <Button variant="secondary" size="sm" onClick={onResetFilters}>
                    {t("common.resetFilters")}
                  </Button>
                ) : recertificationEnabled !== false ? (
                  <Button variant="secondary" size="sm" onClick={() => setCreateOpen(true)}>
                    {t("recertification.admin.createAction")}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="tbl-scroll">
              <table className="tbl r2">
                <thead>
                  {table.getHeaderGroups().map((headerGroup) => (
                    <tr key={headerGroup.id}>
                      {headerGroup.headers.map((header) => (
                        <th
                          key={header.id}
                          className={
                            header.column.id === "actions"
                              ? "act col-fit"
                              : columnMeta[header.column.id]?.priorityClass
                          }
                        >
                          {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                        </th>
                      ))}
                    </tr>
                  ))}
                </thead>
                <tbody>
                  {table.getRowModel().rows.map((row) => {
                    const item = row.original;
                    const done = item.counts.confirmed + item.counts.revoked + item.counts.skipped;
                    return (
                      <tr key={row.id}>
                        {row.getAllCells().map((cell) => {
                          const meta = columnMeta[cell.column.id];
                          const cls =
                            cell.column.id === "campaign"
                              ? "col-main"
                              : cell.column.id === "actions"
                                ? "act col-fit"
                                : meta?.priorityClass;
                          return (
                            <td key={cell.id} className={cls} data-label={meta?.label}>
                              <table.FlexRender cell={cell} />
                              {cell.column.id === "campaign" ? (
                                <TableMeta
                                  low={[
                                    t("recertification.admin.countsTotal", {
                                      done,
                                      total: item.counts.total,
                                    }),
                                  ]}
                                  med={[
                                    formatScopeLabel(item.scope),
                                    formatDate(item.dueAt, locale, "short"),
                                  ]}
                                />
                              ) : null}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </PanelBody>

        {items.length > 0 || canLoadMore ? (
          <PanelFooter
            count={
              canLoadMore
                ? t("recertification.admin.footerMore", {
                    count: formatCountWithMore(items.length, canLoadMore, t),
                  })
                : countLabel
            }
            note={
              campaignsQuery.isFetchNextPageError ? (
                <span className="err-tx">
                  {getErrorDisplay(campaignsQuery.error, locale).description}
                </span>
              ) : (
                t("recertification.admin.footerNote")
              )
            }
            actions={
              canLoadMore ? (
                <ShowMoreButton
                  hasMore={canLoadMore}
                  isFetchingNextPage={campaignsQuery.isFetchingNextPage}
                  isFetchNextPageError={campaignsQuery.isFetchNextPageError}
                  onLoadMore={() => void campaignsQuery.fetchNextPage()}
                />
              ) : undefined
            }
          />
        ) : null}
      </Panel>

      <FiltersDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        title={t("common.filters")}
        closeLabel={t("common.close")}
        applyLabel={t("common.showCount", {
          count: formatCountWithMore(items.length, canLoadMore, t),
        })}
        resetLabel={t("common.resetFilters")}
        onReset={onResetFilters}
        canReset={hasFilters}
      >
        <SelectField<string>
          id="campaigns-drawer-status"
          label={t("recertification.admin.filterStatus")}
          options={statusOptions}
          value={statusFilter ?? "all"}
          onValueChange={(value) =>
            onStatusChange(value === "all" ? undefined : (value as RecertificationCampaignStatus))
          }
        />
        <SelectField<string>
          id="campaigns-drawer-scope"
          label={t("recertification.admin.filterScope")}
          options={scopeOptions}
          value={scopeKindFilter ?? "all_scopes"}
          onValueChange={(value) =>
            onScopeKindChange(
              value === "all_scopes" ? undefined : (value as RecertificationScopeKind),
            )
          }
        />
      </FiltersDrawer>

      {createOpen ? (
        <CreateCampaignDialog
          defaultDueDays={defaultDueDays}
          onClose={() => setCreateOpen(false)}
        />
      ) : null}

      <ConfirmDialog
        open={cancelling !== null}
        onOpenChange={(open) => {
          if (!open && !cancelMutation.isPending) setCancelling(null);
        }}
        title={t("recertification.admin.cancelTitle", { title: cancelling?.title ?? "" })}
        description={
          cancelling
            ? t("recertification.admin.cancelBody", { pending: cancelling.counts.pending })
            : undefined
        }
        confirmLabel={t("recertification.admin.cancelConfirm")}
        cancelLabel={t("common.keep")}
        intent="destructive"
        busy={cancelMutation.isPending}
        busyLabel={t("common.sending")}
        error={cancelError}
        onConfirm={() => {
          if (!cancelling) return;
          const target = cancelling;
          cancelMutation.mutate(target.id, {
            onSuccess: () => {
              setCancelling(null);
              void queryClient.invalidateQueries({ queryKey: recertificationKeys.all });
              toast.showSuccess(t("recertification.admin.toastCancelled", { title: target.title }));
            },
            onError: (err) => setCancelError(getErrorDisplay(err, locale).description),
          });
        }}
      />
    </div>
  );
}
