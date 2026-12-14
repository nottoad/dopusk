import type { RecertificationItem, RecertificationItemStatus } from "@dopusk/contract";
import { formatDate, selectPlural } from "@dopusk/i18n";
import {
  Banner,
  Button,
  EmptyState,
  FilterSelect,
  FiltersButton,
  FiltersDrawer,
  MoreHorizontalIcon,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PopoverMenu,
  SelectField,
  SkeletonRows,
  StatusBadge,
  type StatusShape,
  type StatusTone,
  type SummaryProps,
  SystemMark,
  Tabs,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { useCallback, useMemo, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  decideRecertificationItemMutationOptions,
  meQueryOptions,
  recertificationKeys,
  recertificationTasksQueryOptions,
  useEffectiveSettings,
} from "../../services";
import { PersonLink, ResourceLink } from "../links";
import { formatCountWithMore, ShowMoreButton } from "../lists/ShowMoreButton";
import { TableMeta } from "../lists/TableMeta";
import { useInfiniteList } from "../lists/useInfiniteList";
import { accessLevelLabel } from "../request-form/accessLevel";
import { isOwnerOrAdmin } from "../shell/navigation";
import { BlockErrorState, LostConnectionBanner, NoAccessState } from "../shell/StateScreens";
import { DecideTaskDialog } from "./DecideTaskDialog";

export type RecertificationTasksTab = "pending" | "all";

export interface TasksViewProps {
  tab: RecertificationTasksTab;
  campaignId?: number;
  onTabChange: (tab: RecertificationTasksTab) => void;
  onCampaignChange: (campaignId?: number) => void;
}

const tasksFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof tasksFeatures, RecertificationItem>();

function itemStatusBadge(status: RecertificationItemStatus): {
  tone: StatusTone;
  shape: StatusShape;
} {
  switch (status) {
    case "pending":
      return { tone: "now", shape: "clock" };
    case "confirmed":
      return { tone: "default", shape: "check" };
    case "revoked":
      return { tone: "err", shape: "cross" };
    case "skipped":
      return { tone: "muted", shape: "circle" };
  }
}

export function TasksView({ tab, campaignId, onTabChange, onCampaignChange }: TasksViewProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();

  const meQuery = useQuery(meQueryOptions());
  const me = meQuery.data;
  const { data: effectiveSettings } = useEffectiveSettings();
  const canSeeTasks = Boolean(me && isOwnerOrAdmin(me));

  const getTaskKey = useCallback((item: RecertificationItem) => item.id, []);

  const {
    query: tasksQuery,
    items,
    canLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) =>
      recertificationTasksQueryOptions({
        ...(tab === "pending" ? { status: "pending" } : {}),
        ...(campaignId !== undefined ? { campaignId } : {}),
        ...(cursor ? { cursor } : {}),
      }),
    getItemKey: getTaskKey,
    enabled: canSeeTasks,
  });

  const pendingSummaryQuery = useQuery({
    ...recertificationTasksQueryOptions({ status: "pending", limit: 100 }),
    enabled: canSeeTasks,
  });

  const decideMutation = useMutation(decideRecertificationItemMutationOptions());
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [dialogTarget, setDialogTarget] = useState<{
    task: RecertificationItem;
    action: "confirm" | "revoke";
  } | null>(null);
  const [dialogError, setDialogError] = useState<string | undefined>();
  const [inlineError, setInlineError] = useState<string | null>(null);

  const pendingItems = pendingSummaryQuery.data?.items ?? [];
  const pendingCount = pendingItems.length;
  const pendingHasMore = Boolean(pendingSummaryQuery.data?.nextCursor);

  const campaignOptions = useMemo(() => {
    const map = new Map<number, string>();
    for (const item of [...pendingItems, ...items]) {
      if (!map.has(item.campaignId)) {
        map.set(item.campaignId, item.campaignTitle);
      }
    }
    return Array.from(map.entries()).map(([id, title]) => ({
      value: String(id),
      label: title,
    }));
  }, [pendingItems, items]);

  const nearestDueAt = useMemo(() => {
    let best: string | null = null;
    let bestMs = Number.POSITIVE_INFINITY;
    for (const item of pendingItems) {
      const ms = Date.parse(item.campaignDueAt);
      if (Number.isFinite(ms) && ms < bestMs) {
        bestMs = ms;
        best = item.campaignDueAt;
      }
    }
    return best;
  }, [pendingItems]);

  const summary = useMemo<SummaryProps>(() => {
    const label = t("recertification.tasks.summaryAria");
    if (meQuery.isLoading || pendingSummaryQuery.isLoading) {
      return { state: "loading", label };
    }
    if (pendingSummaryQuery.isError || pendingCount === 0) {
      return { state: "unavailable", label };
    }
    const unit = selectPlural(pendingCount, locale, {
      one: t("recertification.tasks.awaitOne"),
      few: t("recertification.tasks.awaitFew"),
      many: t("recertification.tasks.awaitOther"),
      other: t("recertification.tasks.awaitOther"),
    });
    return {
      state: "ready",
      label,
      figure: formatCountWithMore(pendingCount, pendingHasMore, t),
      unit,
      tone: "now",
      note: nearestDueAt
        ? t("recertification.tasks.nearestDue", {
            date: formatDate(nearestDueAt, locale, "short"),
          })
        : undefined,
    };
  }, [
    meQuery.isLoading,
    pendingSummaryQuery.isLoading,
    pendingSummaryQuery.isError,
    pendingCount,
    pendingHasMore,
    nearestDueAt,
    locale,
    t,
  ]);

  const columns = useMemo(
    () => [
      columnHelper.display({
        id: "access",
        header: () => t("recertification.tasks.colAccess"),
        cell: ({ row }) => {
          const item = row.original;
          const levelText = item.grant.level
            ? t("common.accessLevelValue", { level: accessLevelLabel(item.grant.level, t) })
            : undefined;
          const subtitle = [item.system.name, item.entitlement.code, levelText]
            .filter(Boolean)
            .join(" · ");
          return (
            <div className="cell-cut">
              <div className="row gap-ui-12 min-w-0">
                <SystemMark
                  name={item.system.name}
                  code={item.system.code}
                  mark={item.system.mark}
                  iconAt={item.system.iconAt}
                  size={32}
                />
                <div className="col flex-1 min-w-0">
                  <ResourceLink
                    resource={item.entitlement}
                    viewer={{ me, settings: effectiveSettings }}
                    variant="cell"
                    className="b"
                  />
                  <span className="sm mu cut" title={subtitle}>
                    {subtitle}
                  </span>
                </div>
              </div>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "holder",
        header: () => t("recertification.tasks.colHolder"),
        cell: ({ row }) => {
          const { person } = row.original;
          return (
            <div className="col min-w-0 gap-ui-4">
              <PersonLink
                person={person}
                viewer={{ me, settings: effectiveSettings }}
                avatarSize={24}
                className="b"
              />
              <span className="sm mu mono cut" title={person.login}>
                {person.login}
              </span>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "grant",
        header: () => t("recertification.tasks.colGrant"),
        cell: ({ row }) => {
          const { grant } = row.original;
          return (
            <div className="col gap-ui-4">
              <span className="sm">
                {t("recertification.tasks.grantedOn", {
                  date: formatDate(grant.validFrom, locale, "short"),
                })}
              </span>
              <span className="sm mu">
                {grant.expiresAt
                  ? t("recertification.tasks.expiresOn", {
                      date: formatDate(grant.expiresAt, locale, "short"),
                    })
                  : t("common.noExpiry")}
              </span>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "campaign",
        header: () => t("recertification.tasks.colCampaign"),
        cell: ({ row }) => {
          const item = row.original;
          return (
            <div className="col min-w-0 gap-ui-4">
              <span className="cut" title={item.campaignTitle}>
                {item.campaignTitle}
              </span>
              <span className="sm mu">
                {t("recertification.tasks.dueOn", {
                  date: formatDate(item.campaignDueAt, locale, "short"),
                })}
              </span>
            </div>
          );
        },
      }),
      ...(tab === "all"
        ? [
            columnHelper.display({
              id: "status",
              header: () => t("recertification.tasks.colStatus"),
              cell: ({ row }) => {
                const item = row.original;
                const badge = itemStatusBadge(item.status);
                const detail =
                  item.decidedBy && item.decidedAt
                    ? t("recertification.tasks.decidedBy", {
                        person: item.decidedBy.fullName,
                        date: formatDate(item.decidedAt, locale, "short"),
                      })
                    : undefined;
                const reason = [detail, item.decisionNote].filter(Boolean).join(" · ");
                return (
                  <StatusBadge
                    tone={badge.tone}
                    shape={badge.shape}
                    label={t(`recertification.tasks.status.${item.status}`)}
                    reason={reason || undefined}
                  />
                );
              },
            }),
          ]
        : []),
      columnHelper.display({
        id: "actions",
        header: () => t("recertification.tasks.colActions"),
        cell: ({ row }) => {
          const item = row.original;
          if (item.status !== "pending") return null;
          return (
            <span className="gap-ui-8">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setDialogError(undefined);
                  setInlineError(null);
                  setDialogTarget({ task: item, action: "confirm" });
                }}
              >
                {t("recertification.tasks.confirmAction")}
              </Button>
              <PopoverMenu
                trigger={<MoreHorizontalIcon />}
                triggerClassName="btn t i"
                triggerLabel={`${t("common.moreActions")}: ${item.entitlement.name}`}
                items={[
                  {
                    id: "revoke",
                    label: t("recertification.tasks.revokeAction"),
                    danger: true,
                    onSelect: () => {
                      setDialogError(undefined);
                      setInlineError(null);
                      setDialogTarget({ task: item, action: "revoke" });
                    },
                  },
                ]}
              />
            </span>
          );
        },
      }),
    ],
    [t, locale, me, effectiveSettings, tab],
  );

  const table = useTable({
    features: tasksFeatures,
    columns,
    data: items,
    getRowId: (row) => String(row.id),
  });

  const showToolbar = campaignOptions.length > 1 || campaignId !== undefined || drawerOpen;
  const campaignSelectOptions = useMemo(
    () => [
      { value: "all", label: t("recertification.tasks.filterCampaignAll") },
      ...campaignOptions,
    ],
    [t, campaignOptions],
  );
  const handleCampaignSelect = (value: string) =>
    onCampaignChange(value === "all" ? undefined : Number(value));

  if (me && !canSeeTasks) {
    return <NoAccessState requiredAccess="owner_or_admin" />;
  }

  if (tasksQuery.error instanceof ApiError && tasksQuery.error.is("forbidden")) {
    return (
      <NoAccessState
        requiredAccess="owner_or_admin"
        description={getErrorDisplay(tasksQuery.error, locale).description}
      />
    );
  }

  const columnMeta: Record<string, { label?: string; priorityClass?: string }> = {
    holder: { label: t("recertification.tasks.colHolder") },
    grant: { label: t("recertification.tasks.colGrant"), priorityClass: "col-p-med" },
    campaign: { label: t("recertification.tasks.colCampaign"), priorityClass: "col-p-low" },
    ...(tab === "all" ? { status: { label: t("recertification.tasks.colStatus") } } : {}),
  };

  const countLabel = selectPlural(items.length, locale, {
    one: t("recertification.tasks.footerCountOne", {
      count: formatCountWithMore(items.length, canLoadMore, t),
    }),
    few: t("recertification.tasks.footerCountFew", {
      count: formatCountWithMore(items.length, canLoadMore, t),
    }),
    many: t("recertification.tasks.footerCountOther", {
      count: formatCountWithMore(items.length, canLoadMore, t),
    }),
    other: t("recertification.tasks.footerCountOther", {
      count: formatCountWithMore(items.length, canLoadMore, t),
    }),
  });

  const handleSubmitDecision = (
    task: RecertificationItem,
    action: "confirm" | "revoke",
    note?: string,
  ) => {
    setDialogError(undefined);
    decideMutation.mutate(
      { id: task.id, body: note ? { action, note } : { action } },
      {
        onSuccess: () => {
          setDialogTarget(null);
          void queryClient.invalidateQueries({ queryKey: recertificationKeys.all });
          toast.showSuccess(
            t(
              action === "revoke"
                ? "recertification.tasks.toastRevoked"
                : "recertification.tasks.toastConfirmed",
              {
                resource: task.entitlement.name,
                person: task.person.fullName,
              },
            ),
          );
        },
        onError: (err) => {
          if (err instanceof ApiError && err.is("conflict") && err.reason === "item_not_pending") {
            void queryClient.invalidateQueries({ queryKey: recertificationKeys.all });
          }
          setDialogError(getErrorDisplay(err, locale).description);
        },
      },
    );
  };

  return (
    <div className="stack">
      <PageHead
        title={t("recertification.tasks.title")}
        lead={t("recertification.tasks.lead")}
        summary={summary}
        tabs={
          <Tabs
            items={[
              {
                value: "pending" as const,
                label: t("recertification.tasks.tabPending"),
                count: pendingSummaryQuery.data && !pendingHasMore ? pendingCount : undefined,
              },
              {
                value: "all" as const,
                label: t("recertification.tasks.tabAll"),
              },
            ]}
            value={tab}
            onValueChange={onTabChange}
            ariaLabel={t("recertification.tasks.tabsAria")}
          />
        }
      />

      {tasksQuery.isError && tasksQuery.data ? (
        <LostConnectionBanner
          lastDataAt={tasksQuery.dataUpdatedAt}
          onRetry={() =>
            void (tasksQuery.isFetchNextPageError
              ? tasksQuery.fetchNextPage()
              : tasksQuery.refetch())
          }
        />
      ) : null}

      {inlineError ? (
        <Banner
          tone="err"
          action={
            <Button variant="tertiary" size="sm" onClick={() => setInlineError(null)}>
              {t("common.close")}
            </Button>
          }
        >
          {inlineError}
        </Banner>
      ) : null}

      <Panel>
        {showToolbar ? (
          <PanelHeader tools>
            <FilterSelect<string>
              id="tasks-filter-campaign"
              label={t("recertification.tasks.filterCampaign")}
              ariaLabel={t("recertification.tasks.filterCampaign")}
              value={campaignId !== undefined ? String(campaignId) : "all"}
              onValueChange={handleCampaignSelect}
              options={campaignSelectOptions}
              active={campaignId !== undefined}
              renderValue={(opt, val) => (val === "all" ? t("common.all") : (opt?.label ?? val))}
              title={
                campaignId === undefined
                  ? `${t("recertification.tasks.filterCampaign")}: ${t("common.all")}`
                  : undefined
              }
              className="tb-1"
            />
            {campaignId !== undefined ? (
              <Button
                variant="tertiary"
                size="sm"
                className="tb-x"
                aria-label={t("common.resetFilters")}
                onClick={() => onCampaignChange(undefined)}
              >
                {t("common.reset")}
              </Button>
            ) : null}
            <FiltersButton
              label={t("common.filters")}
              activeCount={campaignId !== undefined ? 1 : 0}
              tiers={["mobile"]}
              onClick={() => setDrawerOpen(true)}
            />
          </PanelHeader>
        ) : null}

        <PanelBody>
          {tasksQuery.isLoading ? (
            <SkeletonRows rows={4} />
          ) : tasksQuery.isError && !tasksQuery.data ? (
            <BlockErrorState
              description={getErrorDisplay(tasksQuery.error, locale).description}
              onRetry={() => void tasksQuery.refetch()}
            />
          ) : items.length === 0 ? (
            <EmptyState
              art={tab === "pending" ? "clear" : "empty"}
              title={
                tab === "pending"
                  ? t("recertification.tasks.emptyPendingTitle")
                  : t("recertification.tasks.emptyAllTitle")
              }
              description={
                tab === "pending"
                  ? t("recertification.tasks.emptyPendingBody")
                  : t("recertification.tasks.emptyAllBody")
              }
              action={
                tab === "pending" ? (
                  <Button variant="secondary" size="sm" onClick={() => onTabChange("all")}>
                    {t("recertification.tasks.tabAll")}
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
                    return (
                      <tr key={row.id}>
                        {row.getAllCells().map((cell) => {
                          const meta = columnMeta[cell.column.id];
                          const cls =
                            cell.column.id === "access"
                              ? "col-main"
                              : cell.column.id === "actions"
                                ? "act col-fit"
                                : meta?.priorityClass;
                          return (
                            <td key={cell.id} className={cls} data-label={meta?.label}>
                              <table.FlexRender cell={cell} />
                              {cell.column.id === "access" ? (
                                <TableMeta
                                  low={[
                                    item.campaignTitle,
                                    t("recertification.tasks.dueOn", {
                                      date: formatDate(item.campaignDueAt, locale, "short"),
                                    }),
                                  ]}
                                  med={[
                                    item.grant.expiresAt
                                      ? t("recertification.tasks.expiresOn", {
                                          date: formatDate(item.grant.expiresAt, locale, "short"),
                                        })
                                      : t("common.noExpiry"),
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
                ? t("recertification.tasks.footerMore", {
                    count: formatCountWithMore(items.length, canLoadMore, t),
                  })
                : countLabel
            }
            note={
              tasksQuery.isFetchNextPageError ? (
                <span className="err-tx">
                  {getErrorDisplay(tasksQuery.error, locale).description}
                </span>
              ) : (
                t("recertification.tasks.footerNote")
              )
            }
            actions={
              canLoadMore ? (
                <ShowMoreButton
                  hasMore={canLoadMore}
                  isFetchingNextPage={tasksQuery.isFetchingNextPage}
                  isFetchNextPageError={tasksQuery.isFetchNextPageError}
                  onLoadMore={() => void tasksQuery.fetchNextPage()}
                />
              ) : undefined
            }
          />
        ) : null}
      </Panel>

      {showToolbar ? (
        <FiltersDrawer
          open={drawerOpen}
          onOpenChange={setDrawerOpen}
          title={t("common.filters")}
          closeLabel={t("common.close")}
          applyLabel={t("common.showCount", {
            count: formatCountWithMore(items.length, canLoadMore, t),
          })}
          resetLabel={t("common.resetFilters")}
          onReset={() => onCampaignChange(undefined)}
          canReset={campaignId !== undefined}
        >
          <SelectField<string>
            id="tasks-drawer-campaign"
            label={t("recertification.tasks.filterCampaign")}
            options={campaignSelectOptions}
            value={campaignId !== undefined ? String(campaignId) : "all"}
            onValueChange={handleCampaignSelect}
          />
        </FiltersDrawer>
      ) : null}

      <DecideTaskDialog
        task={dialogTarget?.task ?? null}
        action={dialogTarget?.action ?? "confirm"}
        busy={decideMutation.isPending}
        error={dialogError}
        onOpenChange={(open) => {
          if (!open) {
            setDialogTarget(null);
            setDialogError(undefined);
          }
        }}
        onSubmit={handleSubmitDecision}
      />
    </div>
  );
}
