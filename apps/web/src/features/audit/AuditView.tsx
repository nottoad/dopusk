import type { AuditEvent } from "@dopusk/contract";
import { formatDateTime, selectPlural } from "@dopusk/i18n";
import {
  Button,
  ChevronDownIcon,
  EmptyState,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SkeletonRows,
  Tag,
} from "@dopusk/ui";
import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { Fragment, useEffect, useMemo, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { auditListQueryOptions, meQueryOptions } from "../../services";
import { PersonLink } from "../links";
import { ShowMoreButton } from "../lists/ShowMoreButton";
import { TableMeta } from "../lists/TableMeta";
import { BlockErrorState, LostConnectionBanner, NoAccessState } from "../shell/StateScreens";
import { AuditExpandedDetails } from "./AuditExpandedDetails";
import { AuditFilterForm } from "./AuditFilterForm";
import {
  AUDIT_PAGE_LIMIT,
  type AuditSearch,
  buildAuditQueryParams,
  formatAuditRowBriefDetails,
  hasNonPeriodAuditFilters,
  mergeAuditPages,
  resolveAuditActionLabel,
  resolveAuditObjectDisplay,
  resolveAuditObjectLink,
  resolveEffectivePeriod,
} from "./auditFormat";

const auditTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof auditTableFeatures, AuditEvent>();

export interface AuditViewProps {
  search: AuditSearch;
  onSearchChange: (next: AuditSearch, options?: { replace?: boolean }) => void;
  onReset: () => void;
}

export function AuditView({ search, onSearchChange, onReset }: AuditViewProps) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const meQuery = useQuery(meQueryOptions());
  const isAdmin = meQuery.data?.role === "admin";
  const viewer = { me: meQuery.data };

  const [anchorHourMs] = useState(() => Math.floor(Date.now() / 3_600_000) * 3_600_000);
  const baseQuery = useMemo(
    () => buildAuditQueryParams(search, anchorHourMs),
    [search, anchorHourMs],
  );
  const baseQueryKey = useMemo(() => JSON.stringify(baseQuery), [baseQuery]);
  const baseQueryOptions = useMemo(() => auditListQueryOptions(baseQuery), [baseQuery]);

  const [expandedIds, setExpandedIds] = useState<Record<number, boolean>>({});

  // Reset expanded rows whenever the active filter query changes.
  useEffect(() => {
    void baseQueryKey;
    setExpandedIds({});
  }, [baseQueryKey]);

  const auditQuery = useInfiniteQuery({
    queryKey: [...baseQueryOptions.queryKey, "infinite"] as const,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const opts = pageParam
        ? auditListQueryOptions({ ...baseQuery, cursor: pageParam })
        : baseQueryOptions;
      if (typeof opts.queryFn !== "function") {
        throw new Error("auditListQueryOptions.queryFn is unavailable");
      }
      return opts.queryFn({
        queryKey: opts.queryKey,
        client: queryClient,
        meta: undefined,
        signal,
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: isAdmin,
    placeholderData: keepPreviousData,
  });

  const events = useMemo(() => {
    if (!auditQuery.data) return [];
    return mergeAuditPages(auditQuery.data.pages);
  }, [auditQuery.data]);

  const canLoadMore = !auditQuery.isPlaceholderData && Boolean(auditQuery.hasNextPage);
  const isRefreshing =
    auditQuery.isFetching && !auditQuery.isLoading && !auditQuery.isFetchingNextPage;

  const toggleExpanded = (id: number) => {
    setExpandedIds((prev) => ({
      ...prev,
      [id]: !prev[id],
    }));
  };

  const columns = [
    columnHelper.display({
      id: "time",
      header: () => t("audit.col.time"),
      cell: ({ row }) => (
        <span className="sm mu mono">{formatDateTime(row.original.occurredAt, locale)}</span>
      ),
    }),
    columnHelper.display({
      id: "actor",
      header: () => t("audit.col.actor"),
      cell: ({ row }) => {
        const event = row.original;
        if (event.actorKind === "system") {
          return <span className="mu">{t("audit.actor.automatically")}</span>;
        }
        const isAgent = event.actorKind === "agent";
        return (
          <div className="cell-cut">
            <div className="row gap-ui-8 min-w-0">
              <PersonLink
                person={{
                  id: event.actorId,
                  fullName: event.actorLogin,
                  kind: isAgent ? "service" : undefined,
                }}
                viewer={viewer}
                variant="cell"
                avatarSize={24}
                className="mono"
              />
              {isAgent ? <Tag>{t("audit.actor.agent")}</Tag> : null}
            </div>
          </div>
        );
      },
    }),
    columnHelper.display({
      id: "action",
      header: () => t("audit.col.action"),
      cell: ({ row }) => (
        <button
          type="button"
          className="b whitespace-nowrap row-link"
          aria-expanded={Boolean(expandedIds[row.original.id])}
          onClick={() => toggleExpanded(row.original.id)}
        >
          {resolveAuditActionLabel(row.original.action, t)}
        </button>
      ),
    }),
    columnHelper.display({
      id: "object",
      header: () => t("audit.col.object"),
      cell: ({ row }) => {
        const event = row.original;
        const display = resolveAuditObjectDisplay(event, t);
        const href = resolveAuditObjectLink(event);
        return (
          <div className="cell-cut">
            <div className="col min-w-0">
              {href ? (
                <Link to={href as "/"} className="cut" title={display.title}>
                  {display.title}
                </Link>
              ) : (
                <span className="cut" title={display.title}>
                  {display.title}
                </span>
              )}
              {display.subtitle ? (
                <span className="sm mu cut" title={display.subtitle}>
                  {display.subtitle}
                </span>
              ) : null}
            </div>
          </div>
        );
      },
    }),
    columnHelper.display({
      id: "details",
      header: () => t("audit.col.details"),
      // Contained text does not widen the cell; the cell takes the width left over by the other columns.
      cell: ({ row }) => {
        const brief = formatAuditRowBriefDetails(row.original, locale, t);
        return (
          <div className="cell-cut">
            <span className="sm mu cut" title={brief || undefined}>
              {brief || "—"}
            </span>
          </div>
        );
      },
    }),
    columnHelper.display({
      id: "expand",
      header: () => t("audit.col.expand"),
      cell: ({ row }) => {
        const isExpanded = Boolean(expandedIds[row.original.id]);
        return (
          <span>
            <Button
              variant="tertiary"
              size="sm"
              iconOnly
              aria-expanded={isExpanded}
              aria-label={isExpanded ? t("audit.collapseAria") : t("audit.expandAria")}
              onClick={() => toggleExpanded(row.original.id)}
            >
              <span
                style={{
                  display: "inline-flex",
                  transform: isExpanded ? "rotate(180deg)" : undefined,
                }}
              >
                <ChevronDownIcon />
              </span>
            </Button>
          </span>
        );
      },
    }),
  ];

  const table = useTable({
    features: auditTableFeatures,
    columns,
    data: events,
    getRowId: (row) => String(row.id),
  });

  if (meQuery.data && !isAdmin) {
    return <NoAccessState requiredAccess="admin" />;
  }

  if (auditQuery.error instanceof ApiError && auditQuery.error.is("forbidden")) {
    return (
      <NoAccessState
        requiredAccess="admin"
        description={getErrorDisplay(auditQuery.error, locale).description}
      />
    );
  }

  const hasNonPeriodFilters = hasNonPeriodAuditFilters(search);
  const effectivePeriod = resolveEffectivePeriod(search);
  const showFilteredEmpty = hasNonPeriodFilters || effectivePeriod !== "all";

  const countLead = (() => {
    if (auditQuery.isLoading || (auditQuery.isError && !auditQuery.data)) {
      return t("audit.readOnlyNote");
    }
    if (events.length === 0) {
      return showFilteredEmpty ? t("audit.leadEmpty") : t("audit.readOnlyNote");
    }
    if (search.correlationId) {
      return selectPlural(events.length, locale, {
        one: t("audit.leadRelatedOne", { count: events.length }),
        few: t("audit.leadRelatedFew", { count: events.length }),
        other: t("audit.leadRelatedOther", { count: events.length }),
      });
    }
    if (canLoadMore) {
      return selectPlural(events.length, locale, {
        one: t("audit.leadMoreOne", { count: events.length }),
        few: t("audit.leadMoreFew", { count: events.length }),
        other: t("audit.leadMoreOther", { count: events.length }),
      });
    }
    return selectPlural(events.length, locale, {
      one: t("audit.leadCountOne", { count: events.length }),
      few: t("audit.leadCountFew", { count: events.length }),
      other: t("audit.leadCountOther", { count: events.length }),
    });
  })();

  return (
    <div className="stack">
      <PageHead title={t("audit.title")} lead={countLead} />

      {auditQuery.isError && auditQuery.data ? (
        <LostConnectionBanner
          lastDataAt={auditQuery.dataUpdatedAt}
          onRetry={() =>
            void (auditQuery.isFetchNextPageError
              ? auditQuery.fetchNextPage()
              : auditQuery.refetch())
          }
        />
      ) : null}

      <Panel>
        <PanelHeader tools>
          <AuditFilterForm
            search={search}
            loadedCount={events.length}
            isLoading={auditQuery.isLoading}
            onSearchChange={onSearchChange}
            onReset={onReset}
          />
          {isRefreshing ? <span className="sm mu tb-wide">{t("audit.refreshing")}</span> : null}
        </PanelHeader>

        <PanelBody>
          {auditQuery.isLoading ? (
            <SkeletonRows rows={6} />
          ) : auditQuery.isError && !auditQuery.data ? (
            <BlockErrorState
              title={t("audit.errorTitle")}
              description={getErrorDisplay(auditQuery.error, locale).description}
              onRetry={() => void auditQuery.refetch()}
            />
          ) : events.length === 0 ? (
            showFilteredEmpty ? (
              <EmptyState
                art="search"
                title={t("audit.emptyFilteredTitle")}
                description={t("audit.emptyFilteredBody")}
                action={
                  hasNonPeriodFilters ? (
                    <Button variant="secondary" size="sm" onClick={onReset}>
                      {t("common.resetFilters")}
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => onSearchChange({ period: "all" })}
                    >
                      {t("audit.filter.periodAll")}
                    </Button>
                  )
                }
              />
            ) : (
              <EmptyState
                art="empty"
                title={t("audit.emptyTitle")}
                description={t("audit.emptyBody")}
              />
            )
          ) : (
            <div className="tbl-scroll">
              <table className="tbl audit-table">
                <thead>
                  {table.getHeaderGroups().map((headerGroup) => (
                    <tr key={headerGroup.id}>
                      {headerGroup.headers.map((header) => (
                        <th
                          key={header.id}
                          className={
                            header.column.id === "expand"
                              ? "act col-fit"
                              : header.column.id === "time"
                                ? "col-fit"
                                : header.column.id === "actor"
                                  ? "col-p-med"
                                  : header.column.id === "object"
                                    ? "audit-col-object"
                                    : header.column.id === "details"
                                      ? "col-p-low audit-col-details"
                                      : undefined
                          }
                        >
                          {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                        </th>
                      ))}
                    </tr>
                  ))}
                </thead>
                <tbody>
                  {table.getCoreRowModel().rows.map((row) => {
                    const isExpanded = Boolean(expandedIds[row.original.id]);
                    return (
                      <Fragment key={row.id}>
                        <tr>
                          {row.getAllCells().map((cell) => {
                            const colId = cell.column.id;
                            const cls =
                              colId === "expand"
                                ? "act col-fit"
                                : colId === "action"
                                  ? "col-main"
                                  : colId === "time"
                                    ? "col-fit"
                                    : colId === "actor"
                                      ? "col-p-med"
                                      : colId === "object"
                                        ? "audit-col-object"
                                        : colId === "details"
                                          ? "col-p-low audit-col-details"
                                          : undefined;
                            const label =
                              colId === "time"
                                ? t("audit.col.time")
                                : colId === "actor"
                                  ? t("audit.col.actor")
                                  : colId === "object"
                                    ? t("audit.col.object")
                                    : colId === "details"
                                      ? t("audit.col.details")
                                      : undefined;
                            return (
                              <td key={cell.id} className={cls} data-label={label}>
                                <table.FlexRender cell={cell} />
                                {colId === "action" ? (
                                  <TableMeta
                                    med={[
                                      row.original.actorKind === "system"
                                        ? t("audit.actor.automatically")
                                        : row.original.actorLogin,
                                    ]}
                                  />
                                ) : null}
                              </td>
                            );
                          })}
                        </tr>
                        {isExpanded ? (
                          <tr className="border-t-0">
                            <td colSpan={columns.length} className="pt-0 pb-ui-16 border-t-0">
                              <AuditExpandedDetails
                                event={row.original}
                                viewer={viewer}
                                onShowRelated={(correlationId) => {
                                  onSearchChange({
                                    correlationId,
                                    period: "all",
                                  });
                                }}
                              />
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </PanelBody>

        {events.length > 0 || canLoadMore ? (
          <PanelFooter
            count={t("audit.footerCount", { count: events.length })}
            note={
              auditQuery.isFetchNextPageError ? (
                <span className="err-tx">
                  {getErrorDisplay(auditQuery.error, locale).description}
                </span>
              ) : (
                t("audit.readOnlyNote")
              )
            }
            actions={
              canLoadMore ? (
                <ShowMoreButton
                  hasMore={canLoadMore}
                  isFetchingNextPage={auditQuery.isFetchingNextPage}
                  isFetchNextPageError={auditQuery.isFetchNextPageError}
                  label={t("audit.showMore", { count: AUDIT_PAGE_LIMIT })}
                  onLoadMore={() => {
                    void auditQuery.fetchNextPage();
                  }}
                />
              ) : undefined
            }
          />
        ) : null}
      </Panel>
    </div>
  );
}
