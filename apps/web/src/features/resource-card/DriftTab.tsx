import type { DriftItem } from "@dopusk/contract";
import { formatDateTime, getReasonText } from "@dopusk/i18n";
import {
  EmptyState,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SkeletonRows,
  StatusBadge,
  Tag,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { useCallback, useMemo } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { driftListQueryOptions, meQueryOptions } from "../../services";
import { getDriftLevelText, getNextRunText, getObjectDriftText } from "../drift/driftHelpers";
import { PersonLink } from "../links";
import { TableMeta } from "../lists/TableMeta";
import { BlockErrorState } from "../shell/StateScreens";

export interface DriftTabProps {
  entitlementId: number;
  isAdmin: boolean;
}

const driftTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof driftTableFeatures, DriftItem>();

export function DriftTab({ entitlementId, isAdmin }: DriftTabProps) {
  const { t, locale } = useI18n();
  const { data: me } = useQuery(meQueryOptions());
  const driftQuery = useQuery({
    ...driftListQueryOptions({ entitlement: entitlementId, open: true }),
    enabled: isAdmin,
  });

  const items = useMemo(
    () =>
      [...(driftQuery.data?.items ?? [])].sort(
        (a, b) => Number(b.kind === "object") - Number(a.kind === "object"),
      ),
    [driftQuery.data?.items],
  );

  const compactDetail = useCallback(
    (item: DriftItem) => {
      const object = item.kind === "object";
      const details = object
        ? getObjectDriftText(item, locale)
        : getDriftLevelText(item, locale, t);
      const status = item.lastError
        ? getReasonText(locale, "connector", item.lastError)
        : item.effectiveMode === "observe"
          ? t("resourceCard.drift.observeOnly")
          : item.effectiveMode === "enforce" && (object || !details)
            ? getNextRunText(item.kind, locale)
            : undefined;
      return [details, status].filter(Boolean).join(" · ") || "—";
    },
    [locale, t],
  );

  const columns = useMemo(
    () => [
      columnHelper.display({
        id: "kind",
        header: () => t("resourceCard.drift.colKind"),
        cell: ({ row }) => {
          const item = row.original;
          return (
            <StatusBadge
              label={getReasonText(locale, "drift", item.kind)}
              tone="warn"
              shape="clock"
            />
          );
        },
      }),
      columnHelper.display({
        id: "person",
        header: () => t("resourceCard.drift.colPerson"),
        cell: ({ row }) => {
          const { person, account, kind } = row.original;
          if (kind === "object") return null;
          if (person) {
            return (
              <div className="cell-cut">
                <PersonLink
                  person={person}
                  viewer={{ me }}
                  avatarSize={24}
                  showLogin
                  className="b"
                  rowLink
                />
              </div>
            );
          }
          const accountLabel = account?.login ?? account?.externalId ?? "";
          return (
            <div className="cell-cut">
              <div className="col gap-ui-4">
                <span className="mono cut" title={accountLabel || undefined}>
                  {accountLabel}
                </span>
                <div>
                  <Tag tone="warn">{t("resourceCard.drift.unlinkedAccount")}</Tag>
                </div>
              </div>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "details",
        header: () => t("resourceCard.drift.colDetails"),
        cell: ({ row }) => {
          const item = row.original;
          return (
            <span className={item.lastError ? "sm err-tx" : "sm mu"}>{compactDetail(item)}</span>
          );
        },
      }),
      columnHelper.display({
        id: "detected",
        header: () => t("resourceCard.drift.colDetected"),
        cell: ({ row }) => (
          <span className="mono">{formatDateTime(row.original.detectedAt, locale)}</span>
        ),
      }),
    ],
    [compactDetail, locale, me, t],
  );

  const table = useTable({
    features: driftTableFeatures,
    columns,
    data: items,
    getRowId: (row) => String(row.id),
  });

  const isForbidden = driftQuery.error instanceof ApiError && driftQuery.error.is("forbidden");
  const columnMeta: Record<string, { label?: string; priorityClass?: string }> = {
    kind: { label: t("resourceCard.drift.colKind") },
    details: { label: t("resourceCard.drift.colDetails"), priorityClass: "col-p-med" },
    detected: { label: t("resourceCard.drift.colDetected"), priorityClass: "col-p-low" },
  };

  return (
    <Panel>
      <PanelHeader
        title={t("resourceCard.drift.title")}
        subtitle={isAdmin && driftQuery.data ? String(items.length) : undefined}
        actions={
          isAdmin ? (
            <Link to={"/drift" as "/"} className="btn s">
              {t("resourceCard.action.openDrift")}
            </Link>
          ) : undefined
        }
      />
      <PanelBody>
        {!isAdmin || isForbidden ? (
          <EmptyState variant="inline" title={t("resourceCard.drift.ownersCaption")} />
        ) : driftQuery.isLoading ? (
          <SkeletonRows rows={3} />
        ) : driftQuery.isError ? (
          <BlockErrorState
            description={getErrorDisplay(driftQuery.error, locale).description}
            onRetry={() => void driftQuery.refetch()}
          />
        ) : items.length === 0 ? (
          <EmptyState variant="inline" title={t("resourceCard.drift.empty")} />
        ) : (
          <div className="tbl-scroll">
            <table className="tbl">
              <thead>
                {table.getHeaderGroups().map((headerGroup) => (
                  <tr key={headerGroup.id}>
                    {headerGroup.headers.map((header) => (
                      <th key={header.id} className={columnMeta[header.column.id]?.priorityClass}>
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
                      return (
                        <td
                          key={cell.id}
                          className={cell.column.id === "person" ? "col-main" : meta?.priorityClass}
                          data-label={meta?.label}
                        >
                          <table.FlexRender cell={cell} />
                          {cell.column.id === "person" ? (
                            <TableMeta
                              low={[formatDateTime(row.original.detectedAt, locale)]}
                              med={[compactDetail(row.original)]}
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
      {isAdmin && items.length > 0 ? (
        <PanelFooter count={t("catalogAdmin.footerCount", { count: items.length })} />
      ) : null}
    </Panel>
  );
}
