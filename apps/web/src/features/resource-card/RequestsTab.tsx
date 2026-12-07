import type { RequestListItem, RequestStatus } from "@dopusk/contract";
import { formatDateTime } from "@dopusk/i18n";
import {
  EmptyState,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SkeletonRows,
  StatusBadge,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { useMemo } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { meQueryOptions, requestsListQueryOptions, useEffectiveSettings } from "../../services";
import { PersonLink } from "../links";
import { TableMeta } from "../lists/TableMeta";
import { BlockErrorState } from "../shell/StateScreens";

export interface RequestsTabProps {
  entitlementId: number;
}

const requestsTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof requestsTableFeatures, RequestListItem>();

function renderRequestStatus(status: RequestStatus, t: ReturnType<typeof useI18n>["t"]) {
  switch (status) {
    case "pending":
      return <StatusBadge label={t("status.pending")} tone="now" shape="clock" />;
    case "in_progress":
      return <StatusBadge label={t("status.granting")} tone="now" shape="progress" />;
    case "completed":
      return <StatusBadge label={t("status.granted")} tone="default" shape="check" />;
    case "rejected":
      return <StatusBadge label={t("status.rejected")} tone="err" shape="cross" />;
    case "cancelled":
      return <StatusBadge label={t("status.cancelled")} tone="muted" shape="cross" />;
    case "failed":
      return <StatusBadge label={t("status.notGranted")} tone="err" shape="cross" />;
  }
}

export function RequestsTab({ entitlementId }: RequestsTabProps) {
  const { t, locale } = useI18n();
  const { data: me } = useQuery(meQueryOptions());
  const { data: settings } = useEffectiveSettings();
  const requestsQuery = useQuery(
    requestsListQueryOptions({
      entitlement: entitlementId,
      status: "pending",
      scope: "all",
    }),
  );

  const items = requestsQuery.data?.items ?? [];

  const columns = useMemo(
    () => [
      columnHelper.display({
        id: "number",
        header: () => t("resourceCard.requests.colNumber"),
        cell: ({ row }) => {
          const req = row.original;
          const formattedNum = String(req.id).padStart(4, "0");
          return (
            <Link to={`/requests/${req.id}` as "/"} className="nom b row-link">
              {t("resourceCard.requests.numberPrefix")}
              <span className="mono">{formattedNum}</span>
            </Link>
          );
        },
      }),
      columnHelper.display({
        id: "recipient",
        header: () => t("resourceCard.requests.colRecipient"),
        cell: ({ row }) => {
          const { beneficiary } = row.original;
          return (
            <div className="cell-cut">
              <PersonLink
                person={beneficiary}
                viewer={{ me, settings }}
                avatarSize={24}
                showLogin
                className="b justify-self-start"
              />
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "author",
        header: () => t("resourceCard.requests.colAuthor"),
        cell: ({ row }) => {
          const { author, beneficiary } = row.original;
          if (author.id === beneficiary.id) {
            return <span className="mu">{t("resourceCard.requests.forSelf")}</span>;
          }
          return (
            <div className="cell-cut">
              <PersonLink
                person={author}
                viewer={{ me, settings }}
                className="justify-self-start"
              />
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "status",
        header: () => t("resourceCard.requests.colStatus"),
        cell: ({ row }) => renderRequestStatus(row.original.status, t),
      }),
      columnHelper.display({
        id: "created",
        header: () => t("resourceCard.requests.colCreated"),
        cell: ({ row }) => (
          <span className="mono">{formatDateTime(row.original.createdAt, locale)}</span>
        ),
      }),
    ],
    [locale, me, settings, t],
  );

  const table = useTable({
    features: requestsTableFeatures,
    columns,
    data: items,
    getRowId: (row) => String(row.id),
  });

  const columnMeta: Record<string, { label?: string; priorityClass?: string }> = {
    recipient: { label: t("resourceCard.requests.colRecipient") },
    author: { label: t("resourceCard.requests.colAuthor"), priorityClass: "col-p-low" },
    status: { label: t("resourceCard.requests.colStatus"), priorityClass: "col-fit" },
    created: { label: t("resourceCard.requests.colCreated"), priorityClass: "col-p-med" },
  };

  return (
    <Panel>
      <PanelHeader
        title={t("resourceCard.requests.title")}
        subtitle={requestsQuery.data ? String(items.length) : undefined}
      />
      <PanelBody>
        {requestsQuery.isLoading ? (
          <SkeletonRows rows={3} />
        ) : requestsQuery.isError ? (
          <BlockErrorState
            description={getErrorDisplay(requestsQuery.error, locale).description}
            onRetry={() => void requestsQuery.refetch()}
          />
        ) : items.length === 0 ? (
          <EmptyState variant="inline" title={t("resourceCard.requests.empty")} />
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
                          className={
                            cell.column.id === "recipient" ? "col-main" : meta?.priorityClass
                          }
                          data-label={meta?.label}
                        >
                          <table.FlexRender cell={cell} />
                          {cell.column.id === "recipient" ? (
                            <TableMeta
                              low={[
                                t("common.requestedByName", { name: row.original.author.fullName }),
                              ]}
                              med={[
                                t("common.createdDate", {
                                  date: formatDateTime(row.original.createdAt, locale),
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
      {items.length > 0 ? (
        <PanelFooter count={t("catalogAdmin.footerCount", { count: items.length })} />
      ) : null}
    </Panel>
  );
}
