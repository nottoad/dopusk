import type {
  AccessVisibility,
  CatalogDetail,
  EntitlementHolder,
  GrantOrigin,
} from "@dopusk/contract";
import { formatRelativeTime, formatUnitDays, formatUtcDate } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import {
  Button,
  EmptyState,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SkeletonRows,
  StatusBadge,
  TermBar,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  entitlementHoldersQueryOptions,
  meQueryOptions,
  useEffectiveSettings,
} from "../../services";
import { PersonLink } from "../links";
import { ShowMoreButton } from "../lists/ShowMoreButton";
import { TableMeta } from "../lists/TableMeta";
import { useInfiniteList } from "../lists/useInfiniteList";
import { ChangeGrantLevelDialog, hasAlternateLevel } from "../my-access/ChangeGrantLevelDialog";
import { computeDaysLeft, computeTotalDays } from "../my-access/grantDates";
import { accessLevelLabel } from "../request-form/accessLevel";
import { BlockErrorState } from "../shell/StateScreens";
import { RetryRevokeButton } from "./RetryRevokeButton";
import { RevokeHolderDialog } from "./RevokeHolderDialog";

export interface HoldersTabProps {
  detail: CatalogDetail;
  canRevoke: boolean;
  canRetryRevoke: boolean;
  accessVisibility?: AccessVisibility;
}

const holdersTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof holdersTableFeatures, EntitlementHolder>();

function getOriginLabelKey(origin: GrantOrigin) {
  switch (origin) {
    case "import":
      return "resourceCard.origin.import" as const;
    case "bootstrap":
      return "resourceCard.origin.bootstrap" as const;
    default:
      return "resourceCard.origin.request" as const;
  }
}

export function HoldersTab({
  detail,
  canRevoke,
  canRetryRevoke,
  accessVisibility,
}: HoldersTabProps) {
  const { t, locale } = useI18n();
  const { data: me } = useQuery(meQueryOptions());
  const { data: settings } = useEffectiveSettings();
  const [revokeTarget, setRevokeTarget] = useState<EntitlementHolder | null>(null);
  const [levelTarget, setLevelTarget] = useState<EntitlementHolder | null>(null);
  const [pendingRevokeGrantIds, setPendingRevokeGrantIds] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const mountedRef = useRef(true);
  const getHolderKey = useCallback((holder: EntitlementHolder) => holder.grantId, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleRevokeAccepted = useCallback((grantId: number, refetchDone: Promise<unknown>) => {
    setPendingRevokeGrantIds((prev) => {
      if (prev.has(grantId)) return prev;
      const next = new Set(prev);
      next.add(grantId);
      return next;
    });
    void refetchDone.finally(() => {
      if (!mountedRef.current) return;
      setPendingRevokeGrantIds((prev) => {
        if (!prev.has(grantId)) return prev;
        const next = new Set(prev);
        next.delete(grantId);
        return next;
      });
    });
  }, []);

  const {
    query: holdersQuery,
    items,
    canLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) =>
      entitlementHoldersQueryOptions(detail.id, cursor ? { cursor } : undefined),
    getItemKey: getHolderKey,
    enabled: detail.holdersVisible,
  });

  const referenceTimeMs = holdersQuery.dataUpdatedAt || Date.now();

  const columns = useMemo(() => {
    const baseCols = [
      columnHelper.display({
        id: "person",
        header: () => t("audit.detail.holder"),
        cell: ({ row }) => {
          const { person, level } = row.original;
          const subtitle =
            level === undefined
              ? person.login
              : [
                  person.login,
                  t("common.accessLevelValue", { level: accessLevelLabel(level, t) }),
                ].join(" · ");
          return (
            <div className="cell-cut">
              <PersonLink
                person={person}
                viewer={{ me, settings }}
                avatarSize={32}
                subtitle={subtitle}
                className="b"
                rowLink
              />
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "origin",
        header: () => t("resourceCard.holders.colOrigin"),
        cell: ({ row }) => <span>{t(getOriginLabelKey(row.original.origin))}</span>,
      }),
      columnHelper.display({
        id: "granted",
        header: () => t("resourceCard.holders.colGranted"),
        cell: ({ row }) => (
          <span className="mono">{formatUtcDate(row.original.validFrom, locale)}</span>
        ),
      }),
      columnHelper.display({
        id: "expires",
        header: () => t("resourceCard.holders.colExpires"),
        cell: ({ row }) => {
          const holder = row.original;
          if (!holder.expiresAt) {
            return <span className="mu">{t("common.noExpiry")}</span>;
          }
          const daysLeft = computeDaysLeft(holder.expiresAt, referenceTimeMs);
          const totalDays = computeTotalDays(holder.validFrom, holder.expiresAt);
          const ratio = daysLeft < 0 ? 0 : daysLeft / totalDays;
          const tone = daysLeft < 0 ? "err" : daysLeft < 14 ? "warn" : "default";
          const remainingText =
            daysLeft < 0
              ? t("myAccess.remaining.expired")
              : daysLeft === 0
                ? t("myAccess.remaining.todayUntil")
                : formatRelativeTime(daysLeft, "day", locale);
          const remainingLabel = t("myAccess.remaining.ofTotal", {
            remaining: remainingText,
            total: formatUnitDays(totalDays, locale),
          });
          const dateLabel = formatUtcDate(holder.expiresAt, locale);
          return (
            <div className="col gap-1">
              <TermBar
                dateLabel={dateLabel}
                remainingLabel={remainingLabel}
                ratio={ratio}
                tone={tone}
              />
              {holder.origin === "import" && holder.status === "active" && daysLeft >= 0 ? (
                <span className="sm mu">{t("status.autoRevokeOn", { date: dateLabel })}</span>
              ) : null}
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "status",
        header: () => t("resourceCard.holders.colStatus"),
        cell: ({ row }) => {
          const { status, lastRevokeError } = row.original;
          if (status === "pending") {
            return <StatusBadge label={t("status.granting")} tone="now" shape="progress" />;
          }
          if (status === "revoking") {
            return lastRevokeError ? (
              <StatusBadge
                label={t("status.notRevokedLabel")}
                reason={getReasonText(locale, "connector", lastRevokeError)}
                tone="err"
                shape="cross"
              />
            ) : (
              <StatusBadge label={t("status.revoking")} tone="now" shape="progress" />
            );
          }
          if (status === "failed") {
            return <StatusBadge label={t("status.notGranted")} tone="err" shape="cross" />;
          }
          if (status === "revoked") {
            return <StatusBadge label={t("status.revoked")} tone="muted" shape="circle" />;
          }
          return <StatusBadge label={t("status.active")} tone="default" shape="check" />;
        },
      }),
    ];

    if (canRevoke || canRetryRevoke) {
      baseCols.push(
        columnHelper.display({
          id: "actions",
          header: () => t("resourceCard.holders.colActions"),
          cell: ({ row }) => {
            const holder = row.original;
            if (canRetryRevoke && holder.status === "revoking") {
              return (
                <RetryRevokeButton
                  grantId={holder.grantId}
                  failed={Boolean(holder.lastRevokeError)}
                />
              );
            }
            if (!canRevoke || holder.status !== "active") {
              return null;
            }
            const isRevokePending = pendingRevokeGrantIds.has(holder.grantId);
            return (
              <span className="acts">
                {hasAlternateLevel(detail, holder.level) ? (
                  <Button variant="secondary" size="sm" onClick={() => setLevelTarget(holder)}>
                    {t("myAccess.level.action")}
                  </Button>
                ) : null}
                <Button
                  variant="danger"
                  size="sm"
                  disabled={isRevokePending}
                  onClick={() => {
                    if (!isRevokePending) setRevokeTarget(holder);
                  }}
                >
                  {t("resourceCard.action.revoke")}
                </Button>
              </span>
            );
          },
        }),
      );
    }

    return baseCols;
  }, [
    canRevoke,
    canRetryRevoke,
    detail,
    locale,
    me,
    pendingRevokeGrantIds,
    referenceTimeMs,
    settings,
    t,
  ]);

  const table = useTable({
    features: holdersTableFeatures,
    columns,
    data: items,
    getRowId: (row) => String(row.grantId),
  });

  const isVisibilityForbidden =
    !detail.holdersVisible ||
    (holdersQuery.error instanceof ApiError && holdersQuery.error.is("forbidden"));

  const visibilityTitle =
    accessVisibility === "admins"
      ? t("resourceCard.holders.hiddenAdmins")
      : t("resourceCard.holders.hiddenOwnersAdmins");

  const columnMeta: Record<string, { label?: string; priorityClass?: string }> = {
    origin: { label: t("resourceCard.holders.colOrigin"), priorityClass: "col-p-low" },
    granted: { label: t("resourceCard.holders.colGranted"), priorityClass: "col-p-low" },
    expires: { label: t("resourceCard.holders.colExpires"), priorityClass: "col-fit" },
    status: { label: t("resourceCard.holders.colStatus"), priorityClass: "col-fit" },
  };

  return (
    <>
      <Panel>
        <PanelHeader
          title={t("resourceCard.holders.title")}
          subtitle={
            detail.holdersVisible && holdersQuery.data ? String(detail.holdersCount) : undefined
          }
        />
        <PanelBody>
          {isVisibilityForbidden ? (
            <EmptyState
              variant="inline"
              title={visibilityTitle}
              description={t("resourceCard.holders.hiddenHint")}
            />
          ) : holdersQuery.isLoading ? (
            <SkeletonRows rows={4} />
          ) : holdersQuery.isError && !holdersQuery.data ? (
            <BlockErrorState
              description={getErrorDisplay(holdersQuery.error, locale).description}
              onRetry={() => void holdersQuery.refetch()}
            />
          ) : items.length === 0 ? (
            <EmptyState variant="inline" title={t("resourceCard.holders.empty")} />
          ) : (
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
                  {table.getCoreRowModel().rows.map((row) => (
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
                            className={cell.column.id === "person" ? "col-main" : cls}
                            data-label={meta?.label}
                          >
                            <table.FlexRender cell={cell} />
                            {cell.column.id === "person" ? (
                              <TableMeta
                                low={[
                                  t(getOriginLabelKey(row.original.origin)),
                                  t("common.grantedDate", {
                                    date: formatUtcDate(row.original.validFrom, locale),
                                  }),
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
          )}
        </PanelBody>
        {!isVisibilityForbidden && (items.length > 0 || canLoadMore) ? (
          <PanelFooter
            count={
              canLoadMore
                ? t("myAccess.footerCount", { shown: items.length, total: detail.holdersCount })
                : t("catalogAdmin.footerCount", { count: detail.holdersCount })
            }
            note={
              holdersQuery.isFetchNextPageError ? (
                <span className="err-tx">
                  {getErrorDisplay(holdersQuery.error, locale).description}
                </span>
              ) : undefined
            }
            actions={
              canLoadMore ? (
                <ShowMoreButton
                  hasMore={canLoadMore}
                  isFetchingNextPage={holdersQuery.isFetchingNextPage}
                  isFetchNextPageError={holdersQuery.isFetchNextPageError}
                  onLoadMore={() => void holdersQuery.fetchNextPage()}
                />
              ) : undefined
            }
          />
        ) : null}
      </Panel>

      {levelTarget ? (
        <ChangeGrantLevelDialog
          key={levelTarget.grantId}
          grant={{ id: levelTarget.grantId, entitlement: detail, level: levelTarget.level }}
          person={levelTarget.person}
          onClose={() => setLevelTarget(null)}
        />
      ) : null}

      <RevokeHolderDialog
        entitlementId={detail.id}
        resourceName={detail.name}
        systemName={detail.system.name}
        holder={revokeTarget}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
        onRevokeAccepted={handleRevokeAccepted}
      />
    </>
  );
}
