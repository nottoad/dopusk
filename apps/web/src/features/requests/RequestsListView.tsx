import type { RequestListItem, RequestsListQuery } from "@dopusk/contract";
import { formatDateTime, type Locale } from "@dopusk/i18n";
import {
  Button,
  EmptyState,
  FilterSelect,
  FiltersButton,
  FiltersDrawer,
  GroupHeader,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SearchIcon,
  SelectField,
  SkeletonRows,
  StatusBadge,
  type SummaryProps,
  type SummarySegment,
  Tabs,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { Fragment, useCallback, useMemo, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { meQueryOptions, requestsListQueryOptions, useEffectiveSettings } from "../../services";
import { type EntityLinkViewer, PersonLink } from "../links";
import { formatCountWithMore, ShowMoreButton } from "../lists/ShowMoreButton";
import { TableMeta } from "../lists/TableMeta";
import { useInfiniteList } from "../lists/useInfiniteList";
import { BlockErrorState, LostConnectionBanner, NoAccessState } from "../shell/StateScreens";
import { RequestAnchor } from "./RequestAnchor";
import {
  formatItemsCountLabel,
  formatRequestNumber,
  formatRequestNumberPrefix,
  formatSummaryRequestsUnit,
  getRequestStatusBadgeProps,
  getRequestTypeLabel,
} from "./requestFormatters";

type RequestsTab = "sent" | "forMe" | "all";
type RequestsStatusFilter = "all" | "in_progress" | "completed";
type RequestsTypeFilter = "all" | "access" | "extension" | "onboarding" | "offboarding";

export interface RequestsSearchState {
  tab: RequestsTab;
  archive: "active" | "archived";
  status: RequestsStatusFilter;
  type: RequestsTypeFilter;
  q?: string;
}

export interface RequestsListViewProps {
  search: RequestsSearchState;
  onSearchChange: (next: RequestsSearchState, replace?: boolean) => void;
}

const requestsTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof requestsTableFeatures, RequestListItem>();

function isUnfinishedStatus(status: RequestListItem["status"]): boolean {
  return status === "pending" || status === "in_progress" || status === "failed";
}

function RequestListTable({
  rows,
  tab,
  locale,
  t,
  viewer,
}: {
  rows: readonly RequestListItem[];
  tab: RequestsTab;
  locale: Locale;
  t: ReturnType<typeof useI18n>["t"];
  viewer: EntityLinkViewer;
}) {
  const columns = useMemo(
    () => [
      columnHelper.display({
        id: "request",
        header: () => t("requests.colNumber"),
        cell: ({ row }) => {
          const req = row.original;
          return (
            <div className="row gap-ui-12">
              <RequestAnchor request={req} tab={tab} t={t} />
              <div className="col min-w-0">
                <Link to="/requests/$id" params={{ id: String(req.id) }} className="nom b row-link">
                  {formatRequestNumberPrefix(locale)}
                  <span className="mono13">{formatRequestNumber(req.id)}</span>
                </Link>
                <span className="sm mu mono">{formatDateTime(req.createdAt, locale)}</span>
              </div>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "type",
        header: () => t("requests.colType"),
        cell: ({ row }) => {
          const req = row.original;
          return <span>{getRequestTypeLabel(req.kind, req.hasExtensions, t)}</span>;
        },
      }),
      columnHelper.display({
        id: "person",
        header: () => (tab === "forMe" ? t("requests.colRequestedBy") : t("requests.colRecipient")),
        cell: ({ row }) => {
          const req = row.original;
          const isSelfRequest = req.author.id === req.beneficiary.id;
          if (tab === "sent" && isSelfRequest) {
            return <span className="mu">{t("requests.forThemselves")}</span>;
          }
          if (tab !== "all") {
            return (
              <div className="cell-cut">
                <PersonLink
                  person={tab === "forMe" ? req.author : req.beneficiary}
                  viewer={viewer}
                  avatarSize={24}
                  className="justify-self-start"
                />
              </div>
            );
          }
          return (
            <div className="cell-cut">
              <div className="row gap-ui-8 min-w-0">
                <PersonLink person={req.author} viewer={viewer} avatarSize={24} />
                {!isSelfRequest ? (
                  <>
                    <span className="mu shrink-0">→</span>
                    <PersonLink person={req.beneficiary} viewer={viewer} />
                  </>
                ) : null}
              </div>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "items",
        header: () => t("requests.colItems"),
        cell: ({ row }) => {
          const req = row.original;
          return (
            <div className="col">
              <span>{formatItemsCountLabel(req.itemsCount, locale, t)}</span>
              {req.grantedCount > 0 && req.grantedCount < req.itemsCount ? (
                <span className="sm mu">
                  {t("requests.grantedOfTotal", {
                    granted: req.grantedCount,
                    total: req.itemsCount,
                  })}
                </span>
              ) : null}
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "status",
        header: () => t("requests.colStatus"),
        cell: ({ row }) => {
          const badge = getRequestStatusBadgeProps(row.original.status, t);
          return <StatusBadge label={badge.label} tone={badge.tone} shape={badge.shape} />;
        },
      }),
      columnHelper.display({
        id: "actions",
        header: () => t("requests.colActions"),
        cell: ({ row }) => (
          <span>
            <Link to="/requests/$id" params={{ id: String(row.original.id) }} className="btn t">
              {t("common.open")}
            </Link>
          </span>
        ),
      }),
    ],
    [locale, t, tab, viewer],
  );

  const table = useTable({
    features: requestsTableFeatures,
    columns,
    data: rows as RequestListItem[],
    getRowId: (row) => String(row.id),
  });

  const coreRows = table.getCoreRowModel().rows;
  const shouldGroup = coreRows.length >= 7;

  const groupedRows = useMemo(() => {
    if (!shouldGroup) return null;
    const active = coreRows.filter(
      (r) => r.original.status === "pending" || r.original.status === "in_progress",
    );
    const failed = coreRows.filter((r) => r.original.status === "failed");
    const done = coreRows.filter((r) => !isUnfinishedStatus(r.original.status));
    return [
      {
        id: "in-progress",
        title: t("requests.grpInProgress"),
        note: t("requests.grpInProgressNote"),
        rows: active,
      },
      {
        id: "failed",
        title: t("requests.grpFailed"),
        note: t("requests.grpFailedNote"),
        rows: failed,
      },
      {
        id: "completed",
        title: t("requests.grpCompleted"),
        note: t("requests.grpCompletedNote"),
        rows: done,
      },
    ].filter((g) => g.rows.length > 0);
  }, [coreRows, shouldGroup, t]);

  const colCount = columns.length;
  const columnMeta: Record<string, { label?: string; priorityClass?: string }> = {
    type: { label: t("requests.colType"), priorityClass: "col-p-med" },
    person: { label: tab === "forMe" ? t("requests.colRequestedBy") : t("requests.colRecipient") },
    items: { label: t("requests.colItems"), priorityClass: "col-p-low" },
    status: { label: t("requests.colStatus"), priorityClass: "col-fit" },
  };

  return (
    <div className="tbl-scroll">
      <table className="tbl">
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
          {groupedRows
            ? groupedRows.map((group, gIdx) => (
                <Fragment key={group.id}>
                  <tr className="grp-row">
                    <td colSpan={colCount}>
                      <GroupHeader
                        title={group.title}
                        count={group.rows.length}
                        note={group.note}
                        first={gIdx === 0}
                      />
                    </td>
                  </tr>
                  {group.rows.map((row) => (
                    <tr key={row.id}>
                      {row.getAllCells().map((cell) => {
                        const meta = columnMeta[cell.column.id];
                        const cls =
                          cell.column.id === "actions"
                            ? "act col-fit"
                            : meta?.priorityClass
                              ? meta.priorityClass
                              : undefined;
                        return (
                          <td
                            key={cell.id}
                            className={cell.column.id === "request" ? "col-main" : cls}
                            data-label={meta?.label}
                          >
                            <table.FlexRender cell={cell} />
                            {cell.column.id === "request" ? (
                              <TableMeta
                                low={[formatItemsCountLabel(row.original.itemsCount, locale, t)]}
                                med={[
                                  getRequestTypeLabel(
                                    row.original.kind,
                                    row.original.hasExtensions,
                                    t,
                                  ),
                                ]}
                              />
                            ) : null}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </Fragment>
              ))
            : coreRows.map((row) => (
                <tr key={row.id}>
                  {row.getAllCells().map((cell) => {
                    const meta = columnMeta[cell.column.id];
                    const cls =
                      cell.column.id === "actions"
                        ? "act col-fit"
                        : meta?.priorityClass
                          ? meta.priorityClass
                          : undefined;
                    return (
                      <td
                        key={cell.id}
                        className={cell.column.id === "request" ? "col-main" : cls}
                        data-label={meta?.label}
                      >
                        <table.FlexRender cell={cell} />
                        {cell.column.id === "request" ? (
                          <TableMeta
                            low={[formatItemsCountLabel(row.original.itemsCount, locale, t)]}
                            med={[
                              getRequestTypeLabel(row.original.kind, row.original.hasExtensions, t),
                            ]}
                          />
                        ) : null}
                      </td>
                    );
                  })}
                </tr>
              ))}
        </tbody>
      </table>
    </div>
  );
}

export function RequestsListView({ search, onSearchChange }: RequestsListViewProps) {
  const { t, locale } = useI18n();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const meQuery = useQuery(meQueryOptions());
  const settingsQuery = useEffectiveSettings();

  const me = meQuery.data;
  const effectiveSettings = settingsQuery.data;
  const canSeeAll = me?.role === "admin" || effectiveSettings?.requestVisibility === "all";

  const activeTab = search.tab;
  const apiScope = activeTab === "all" ? "all" : "mine";
  const isPermissionsLoading =
    activeTab === "all" && (meQuery.isLoading || settingsQuery.isLoading);

  const apiKind: RequestsListQuery["kind"] =
    search.type === "access" || search.type === "onboarding" || search.type === "offboarding"
      ? search.type
      : search.type === "extension"
        ? "access"
        : undefined;
  const apiQ = search.q?.trim() ? search.q.trim() : undefined;

  const handleSearchChange = (next: RequestsSearchState, replace = false) => {
    onSearchChange(next, replace);
  };

  const listQuery = useMemo(() => {
    const query: RequestsListQuery = { scope: apiScope, archive: search.archive };
    if (apiKind) query.kind = apiKind;
    if (apiQ) query.q = apiQ;
    return query;
  }, [apiKind, apiQ, apiScope, search.archive]);

  const getRequestKey = useCallback((item: RequestListItem) => item.id, []);
  const locallyFiltered =
    activeTab !== "all" || search.status !== "all" || search.type === "extension";
  const {
    query: requestsQuery,
    items: allItems,
    canLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) => requestsListQueryOptions({ ...listQuery, cursor }),
    getItemKey: getRequestKey,
    enabled: Boolean(me) && (activeTab !== "all" || canSeeAll),
    loadAll: locallyFiltered,
    refetchInterval: (q) => {
      const items = q.state.data?.pages.flatMap((page) => page.items);
      if (!items) return false;
      return items.some((r) => r.status === "pending" || r.status === "in_progress")
        ? 10_000
        : false;
    },
    refetchIntervalInBackground: false,
  });

  const summaryQuery = useQuery({
    ...requestsListQueryOptions({ scope: apiScope, archive: search.archive }),
    enabled: Boolean(me) && (activeTab !== "all" || canSeeAll),
  });

  const summaryAllItems = summaryQuery.data?.items;

  const tabItems = useMemo(() => {
    if (!me) return [];
    if (activeTab === "sent") {
      return allItems.filter((item) => item.author.id === me.person.id);
    }
    if (activeTab === "forMe") {
      return allItems.filter(
        (item) => item.beneficiary.id === me.person.id && item.author.id !== me.person.id,
      );
    }
    return allItems;
  }, [activeTab, allItems, me]);

  const summaryTabItems = useMemo(() => {
    if (!me || !summaryAllItems) return [];
    if (activeTab === "sent") {
      return summaryAllItems.filter((item) => item.author.id === me.person.id);
    }
    if (activeTab === "forMe") {
      return summaryAllItems.filter(
        (item) => item.beneficiary.id === me.person.id && item.author.id !== me.person.id,
      );
    }
    return summaryAllItems;
  }, [activeTab, me, summaryAllItems]);

  const queryNormalized = (search.q ?? "").trim().toLowerCase();
  const filteredItems = useMemo(() => {
    return tabItems.filter((item) => {
      if (search.status === "in_progress" && !isUnfinishedStatus(item.status)) {
        return false;
      }
      if (search.status === "completed" && isUnfinishedStatus(item.status)) {
        return false;
      }
      if (search.type === "extension") {
        if (!item.hasExtensions) return false;
      } else if (search.type !== "all") {
        if (item.kind !== search.type) return false;
      }
      if (queryNormalized.length > 0) {
        const numberStr = formatRequestNumber(item.id);
        const rawId = String(item.id);
        const matches =
          numberStr.includes(queryNormalized) ||
          rawId.includes(queryNormalized) ||
          item.author.fullName.toLowerCase().includes(queryNormalized) ||
          item.author.login.toLowerCase().includes(queryNormalized) ||
          item.beneficiary.fullName.toLowerCase().includes(queryNormalized) ||
          item.beneficiary.login.toLowerCase().includes(queryNormalized);
        if (!matches) return false;
      }
      return true;
    });
  }, [queryNormalized, search.status, search.type, tabItems]);

  const hasActiveFilters =
    Boolean(queryNormalized) || search.status !== "all" || search.type !== "all";

  const activeFilterCount =
    (search.archive !== "active" ? 1 : 0) +
    (search.status !== "all" ? 1 : 0) +
    (search.type !== "all" ? 1 : 0);

  const archiveOptions = [
    { value: "active" as const, label: t("requests.activeRequests") },
    { value: "archived" as const, label: t("requests.archivedRequests") },
  ];
  const statusOptions = [
    { value: "all" as const, label: t("requests.filterStatusAll") },
    { value: "in_progress" as const, label: t("requests.filterStatusInProgress") },
    { value: "completed" as const, label: t("requests.filterStatusCompleted") },
  ];
  const typeOptions = [
    { value: "all" as const, label: t("requests.typeAll") },
    { value: "access" as const, label: t("requests.typeAccess") },
    { value: "extension" as const, label: t("requests.typeExtension") },
    { value: "onboarding" as const, label: t("requests.typeOnboarding") },
    { value: "offboarding" as const, label: t("requests.typeOffboarding") },
  ];

  const resetFilters = () => {
    handleSearchChange({
      tab: search.tab,
      archive: search.archive,
      status: "all",
      type: "all",
      q: undefined,
    });
  };

  const tabItemsConfig = useMemo(() => {
    const base: Array<{ value: RequestsTab; label: string }> = [
      { value: "sent", label: t("requests.tabSent") },
      { value: "forMe", label: t("requests.tabForMe") },
    ];
    if (canSeeAll) {
      base.push({ value: "all", label: t("requests.tabAll") });
    }
    return base;
  }, [canSeeAll, t]);

  const summary = useMemo<SummaryProps>(() => {
    const label = t("requests.title");
    if (summaryQuery.isLoading) return { state: "loading", label };
    if (summaryQuery.isError || summaryTabItems.length === 0) {
      return { state: "unavailable", label };
    }
    const inProgress = summaryTabItems.filter(
      (r) => r.status === "pending" || r.status === "in_progress",
    ).length;
    const failed = summaryTabItems.filter((r) => r.status === "failed").length;
    const completed = summaryTabItems.length - inProgress - failed;

    const segments: SummarySegment[] = [];
    if (inProgress > 0) {
      segments.push({ tone: "now-o", value: inProgress, label: t("requests.summaryActiveUnit") });
    }
    if (failed > 0) {
      segments.push({ tone: "err", value: failed, label: t("requests.summaryFailed") });
    }
    if (completed > 0) {
      segments.push({ tone: "ink", value: completed, label: t("requests.summaryCompleted") });
    }

    return {
      state: "ready",
      label,
      figure: formatCountWithMore(
        summaryTabItems.length,
        Boolean(summaryQuery.data?.nextCursor),
        t,
      ),
      unit: formatSummaryRequestsUnit(summaryTabItems.length, locale, t),
      tone: failed > 0 ? "err" : "default",
      segments: summaryQuery.data?.nextCursor ? undefined : segments,
    };
  }, [
    locale,
    summaryTabItems,
    summaryQuery.data?.nextCursor,
    summaryQuery.isError,
    summaryQuery.isLoading,
    t,
  ]);

  const leadText =
    activeTab === "sent"
      ? t("requests.leadSent")
      : activeTab === "forMe"
        ? t("requests.leadForMe")
        : t("requests.leadAll");

  const footerNote =
    activeTab === "sent"
      ? t("requests.footerNoteSent")
      : activeTab === "forMe"
        ? t("requests.footerNoteForMe")
        : effectiveSettings?.requestVisibility === "participants"
          ? t("requests.footerNoteAllRestricted")
          : t("requests.footerNoteAllPublic");

  const isForbidden =
    !isPermissionsLoading &&
    ((activeTab === "all" && !canSeeAll) ||
      (requestsQuery.error instanceof ApiError && requestsQuery.error.is("forbidden")));

  return (
    <div className="stack">
      <PageHead
        title={t("requests.title")}
        lead={leadText}
        summary={
          isForbidden
            ? { state: "unavailable", label: summary.label }
            : isPermissionsLoading
              ? { state: "loading", label: summary.label }
              : summary
        }
        actions={
          <Link to={"/catalog" as "/"} className="btn s">
            {t("requests.requestAccess")}
          </Link>
        }
        tabs={
          <Tabs
            ariaLabel={t("requests.tabsAria")}
            value={search.tab}
            onValueChange={(nextTab) => handleSearchChange({ ...search, tab: nextTab }, false)}
            items={tabItemsConfig}
          />
        }
      />

      {requestsQuery.isError && requestsQuery.data ? (
        <LostConnectionBanner
          lastDataAt={requestsQuery.dataUpdatedAt}
          onRetry={() => void requestsQuery.refetch()}
        />
      ) : null}

      {isForbidden ? (
        <NoAccessState
          requiredAccess="authenticated"
          description={
            requestsQuery.error instanceof ApiError
              ? getErrorDisplay(requestsQuery.error, locale).description
              : t("requests.noAccessAll")
          }
        />
      ) : (
        <Panel>
          <PanelHeader tools>
            <div className="fld c fld-filter tb-q">
              <SearchIcon size={16} />
              <input
                type="search"
                value={search.q ?? ""}
                aria-label={t("requests.searchAria")}
                placeholder={t("requests.searchPlaceholder")}
                onChange={(e) =>
                  handleSearchChange({ ...search, q: e.target.value || undefined }, true)
                }
              />
            </div>
            <FilterSelect
              id="requests-archive-filter"
              label={t("requests.title")}
              value={search.archive}
              active={search.archive !== "active"}
              onValueChange={(archive) => handleSearchChange({ ...search, archive }, false)}
              options={archiveOptions}
              className="tb-wide"
            />
            <FilterSelect
              id="requests-status-filter"
              label={t("requests.colStatus")}
              value={search.status}
              active={search.status !== "all"}
              onValueChange={(nextStatus) =>
                handleSearchChange({ ...search, status: nextStatus }, false)
              }
              options={statusOptions}
              className="tb-1"
            />
            <FilterSelect
              id="requests-type-filter"
              label={t("requests.filterTypeLabel")}
              value={search.type}
              active={search.type !== "all"}
              renderValue={(option, value) =>
                value === "all" ? t("common.all") : (option?.label ?? value)
              }
              onValueChange={(nextType) => handleSearchChange({ ...search, type: nextType }, false)}
              options={typeOptions}
              className="tb-wide"
            />
            <FiltersButton
              label={t("common.filters")}
              activeCount={activeFilterCount}
              onClick={() => setFiltersOpen(true)}
            />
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
            <FiltersDrawer
              open={filtersOpen}
              onOpenChange={setFiltersOpen}
              title={t("common.filters")}
              closeLabel={t("common.close")}
              applyLabel={t("common.showCount", {
                count: formatCountWithMore(filteredItems.length, canLoadMore, t),
              })}
              resetLabel={t("common.resetFilters")}
              onReset={() => {
                resetFilters();
                setFiltersOpen(false);
              }}
              canReset={hasActiveFilters}
            >
              <SelectField
                id="requests-drawer-archive-filter"
                label={t("requests.title")}
                value={search.archive}
                options={archiveOptions}
                onValueChange={(archive) => handleSearchChange({ ...search, archive }, false)}
              />
              <SelectField
                id="requests-drawer-status-filter"
                label={t("requests.colStatus")}
                value={search.status}
                options={statusOptions}
                onValueChange={(nextStatus) =>
                  handleSearchChange({ ...search, status: nextStatus }, false)
                }
              />
              <SelectField
                id="requests-drawer-type-filter"
                label={t("requests.filterTypeLabel")}
                value={search.type}
                options={typeOptions}
                onValueChange={(nextType) =>
                  handleSearchChange({ ...search, type: nextType }, false)
                }
              />
            </FiltersDrawer>
          </PanelHeader>

          <PanelBody>
            {isPermissionsLoading || (requestsQuery.isLoading && !requestsQuery.data) ? (
              <SkeletonRows rows={4} />
            ) : requestsQuery.isError && !requestsQuery.data ? (
              <BlockErrorState
                description={getErrorDisplay(requestsQuery.error, locale).description}
                onRetry={() => void requestsQuery.refetch()}
              />
            ) : filteredItems.length === 0 &&
              locallyFiltered &&
              canLoadMore &&
              !requestsQuery.isFetchNextPageError ? (
              <p>{t("common.searchingMore")}</p>
            ) : filteredItems.length === 0 && hasActiveFilters ? (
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
            ) : tabItems.length === 0 ? (
              <EmptyState
                art="empty"
                title={
                  activeTab === "forMe" ? t("requests.emptyForMeTitle") : t("requests.emptyTitle")
                }
                description={
                  activeTab === "forMe" ? t("requests.emptyForMeBody") : t("requests.emptyBody")
                }
                action={
                  activeTab === "sent" ? (
                    <Link to={"/catalog" as "/"} className="btn p">
                      {t("requests.openCatalog")}
                    </Link>
                  ) : undefined
                }
              />
            ) : (
              <RequestListTable
                rows={filteredItems}
                tab={activeTab}
                locale={locale}
                t={t}
                viewer={{ me, settings: effectiveSettings }}
              />
            )}
          </PanelBody>

          {tabItems.length > 0 || canLoadMore ? (
            <PanelFooter
              count={t("requests.footerCount", {
                shown: filteredItems.length,
                total: formatCountWithMore(tabItems.length, canLoadMore, t),
              })}
              note={
                requestsQuery.isFetchNextPageError
                  ? getErrorDisplay(requestsQuery.error, locale).description
                  : locallyFiltered && canLoadMore
                    ? t("common.searchingMore")
                    : footerNote
              }
              actions={
                canLoadMore ? (
                  <ShowMoreButton
                    hasMore={canLoadMore}
                    isFetchingNextPage={requestsQuery.isFetchingNextPage}
                    isFetchNextPageError={requestsQuery.isFetchNextPageError}
                    onLoadMore={() => void requestsQuery.fetchNextPage()}
                  />
                ) : undefined
              }
            />
          ) : null}
        </Panel>
      )}
    </div>
  );
}
