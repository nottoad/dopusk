import type { ApprovalQueueItem, DecidedApprovalItem } from "@dopusk/contract";
import { formatDateTime } from "@dopusk/i18n";
import { StatusBadge, SystemMark, Tag } from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { useI18n } from "../../lib/i18n";
import { meQueryOptions, useEffectiveSettings } from "../../services";
import { PersonLink, ResourceLink } from "../links";
import { TableMeta } from "../lists/TableMeta";
import { formatRequestItemLevel } from "../requests/requestFormatters";
import { formatRequestNumber } from "./utils";

const decidedFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof decidedFeatures, DecidedApprovalItem>();

export interface DecidedTableProps {
  items: readonly DecidedApprovalItem[];
}

export function DecidedTable({ items }: DecidedTableProps) {
  const { t, locale } = useI18n();
  const { data: me } = useQuery(meQueryOptions());
  const { data: settings } = useEffectiveSettings();
  const viewer = { me, settings };

  function renderPeople({ author, beneficiary }: ApprovalQueueItem, avatarSize?: 24) {
    const recipient = <PersonLink person={beneficiary} viewer={viewer} avatarSize={avatarSize} />;
    if (!author.canOpenCard || author.id === beneficiary.id) return recipient;

    return (
      <span className="row flex-wrap gap-x-ui-8 gap-y-ui-4 min-w-0">
        <PersonLink person={author} viewer={viewer} avatarSize={avatarSize} />
        <span>{t("approvals.requestedForConnector")}</span>
        {recipient}
      </span>
    );
  }

  const columns = [
    columnHelper.display({
      id: "access",
      header: () => t("approvals.colAccess"),
      cell: ({ row }) => {
        const entry = row.original;
        const { entitlement, requestId } = entry.item;
        const subtitle = [
          entitlement.system.name,
          entitlement.code,
          formatRequestItemLevel(entry.item, t),
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <div className="cell-cut">
            <div className="row gap-ui-12 min-w-0">
              <SystemMark
                name={entitlement.system.name}
                code={entitlement.system.code}
                mark={entitlement.system.mark}
                iconAt={entitlement.system.iconAt}
                size={32}
              />
              <div className="col flex-1 min-w-0">
                <div className="row gap-ui-8 min-w-0">
                  <ResourceLink resource={entitlement} viewer={viewer} className="b" />
                  {entry.item.bundle ? (
                    <Tag tone="now">
                      {t("approvals.bundleTag", { name: entry.item.bundle.name })}
                    </Tag>
                  ) : null}
                  {entitlement.approvalClass === "privileged" ? (
                    <Tag>{t("common.privileged")}</Tag>
                  ) : null}
                </div>
                <div className="row sm mu gap-ui-8 min-w-0">
                  <span className="cut" title={subtitle}>
                    {subtitle}
                  </span>
                  <Link
                    to={`/requests/${requestId}` as "/"}
                    className="nom row-link"
                    aria-label={`${t("approvals.requestLinkAria")} ${formatRequestNumber(requestId)}`}
                  >
                    {locale === "ru" ? "№\u00a0" : "#"}
                    <span className="mono">{formatRequestNumber(requestId)}</span>
                  </Link>
                </div>
              </div>
            </div>
          </div>
        );
      },
    }),
    columnHelper.display({
      id: "recipient",
      header: () => t("approvals.colRecipient"),
      cell: ({ row }) => <div className="cell-cut">{renderPeople(row.original.item, 24)}</div>,
    }),
    columnHelper.display({
      id: "decision",
      header: () => t("approvals.colDecision"),
      cell: ({ row }) => {
        const { decision, item } = row.original;
        const comment = row.original.comment?.trim();
        return (
          <div className="col cell-wrap">
            {decision === "rejected" ? (
              <StatusBadge label={t("status.rejected")} tone="err" shape="cross" />
            ) : item.stepsTotal === 2 && item.step === 1 ? (
              <StatusBadge label={t("approvals.decidedAwaitingSecond")} tone="now" shape="clock" />
            ) : (
              <StatusBadge label={t("approvals.decidedGranting")} tone="default" shape="check" />
            )}
            {comment ? (
              <div className="cell-cut">
                <span className="sm mu cut" title={comment}>
                  {comment}
                </span>
              </div>
            ) : null}
          </div>
        );
      },
    }),
    columnHelper.display({
      id: "decidedAt",
      header: () => t("approvals.colTime"),
      cell: ({ row }) => (
        <span className="sm mu mono">{formatDateTime(row.original.decidedAt, locale)}</span>
      ),
    }),
  ];

  const table = useTable({
    features: decidedFeatures,
    columns,
    data: items as DecidedApprovalItem[],
    getRowId: (row) => `${row.item.itemId}-${row.decidedAt}`,
  });

  const columnMeta: Record<string, { label?: string; priorityClass?: string }> = {
    recipient: { label: t("approvals.colRecipient"), priorityClass: "col-p-med" },
    decision: { label: t("approvals.colDecision"), priorityClass: "col-fit" },
    decidedAt: { label: t("approvals.colTime"), priorityClass: "col-p-low" },
  };

  return (
    <div className="tbl-scroll">
      <table className="tbl r2">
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
                    className={cell.column.id === "access" ? "col-main" : meta?.priorityClass}
                    data-label={meta?.label}
                  >
                    <table.FlexRender cell={cell} />
                    {cell.column.id === "access" ? (
                      <TableMeta
                        low={[formatDateTime(row.original.decidedAt, locale)]}
                        med={[
                          row.original.item.beneficiary.canOpenCard
                            ? renderPeople(row.original.item)
                            : row.original.item.beneficiary.fullName,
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
