import type { ImportMembersApplyResponse } from "@dopusk/contract";
import { formatNumber } from "@dopusk/i18n";
import { Button, EmptyState, Panel, PanelBody, PanelHeader, StatusBadge, Tag } from "@dopusk/ui";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { useMemo } from "react";
import { useI18n } from "../../lib/i18n";
import { TableMeta } from "../lists/TableMeta";
import {
  buildMembersReportCsv,
  NumericCell,
  OrphansPanel,
  type WizardReportState,
} from "./CatalogImportShared";

type ResourceReportRow = ImportMembersApplyResponse["byEntitlement"][number];

const reportTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof reportTableFeatures, ResourceReportRow>();

export interface CatalogImportSummaryStepProps {
  report: WizardReportState | null;
  returnToSetup: boolean;
  onStartOver: () => void;
}

export function CatalogImportSummaryStep({
  report,
  returnToSetup,
  onStartOver,
}: CatalogImportSummaryStepProps) {
  const { t, locale } = useI18n();

  const groupsReport = report?.groupsReport;
  const membersReport = report?.membersReport;
  const entitlementNames = report?.entitlementNames ?? {};

  const emptySet = useMemo(
    () => new Set(membersReport?.emptyEntitlements ?? []),
    [membersReport?.emptyEntitlements],
  );

  const columns = useMemo(
    () => [
      columnHelper.display({
        id: "resource",
        header: () => t("catalogImport.step2.colResource"),
        cell: ({ row }) => {
          const id = row.original.entitlementId;
          const name = entitlementNames[id] ?? `#${id}`;
          return (
            <div className="cell-cut">
              <Link
                to="/admin/catalog/$id"
                params={{ id: String(id) }}
                className="b cut row-link"
                title={name}
              >
                {name}
              </Link>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "created",
        header: () => t("catalogImport.summary.colCreated"),
        cell: ({ row }) => (
          <NumericCell
            label={t("catalogImport.summary.colCreated")}
            value={formatNumber(row.original.created, locale)}
          />
        ),
      }),
      columnHelper.display({
        id: "skipped",
        header: () => t("catalogImport.summary.colSkipped"),
        cell: ({ row }) => (
          <NumericCell
            label={t("catalogImport.summary.colSkipped")}
            value={formatNumber(row.original.skipped, locale)}
          />
        ),
      }),
      columnHelper.display({
        id: "status",
        header: () => t("catalogImport.summary.colStatus"),
        cell: ({ row }) =>
          emptySet.has(row.original.entitlementId) ? (
            <Tag tone="warn">{t("catalogImport.summary.emptyResourceTag")}</Tag>
          ) : (
            <StatusBadge
              label={t("catalogImport.summary.importedStatus")}
              tone="default"
              shape="check"
            />
          ),
      }),
    ],
    [emptySet, entitlementNames, locale, t],
  );

  const table = useTable({
    features: reportTableFeatures,
    columns,
    data: membersReport?.byEntitlement ?? [],
  });

  if (!report || (!groupsReport && !membersReport)) {
    return (
      <Panel>
        <EmptyState
          art="empty"
          title={t("catalogImport.summary.staleSessionTitle")}
          description={t("catalogImport.summary.staleSessionBody")}
          action={
            <div className="acts">
              <Button variant="primary" size="sm" onClick={onStartOver}>
                {t("catalogImport.summary.newImport")}
              </Button>
              <Link to="/catalog" search={{ tab: "manage", draft: true }} className="btn s">
                {t("kit.state.doneAction")}
              </Link>
            </div>
          }
        />
      </Panel>
    );
  }

  const doneDescription =
    groupsReport && membersReport
      ? t("catalogImport.summary.doneBodyBoth", {
          drafts: groupsReport.created,
          grants: membersReport.created,
        })
      : groupsReport
        ? t("catalogImport.summary.doneBodyGroupsOnly", {
            drafts: groupsReport.created,
            skipped: groupsReport.skipped,
          })
        : t("catalogImport.summary.doneBodyMembersOnly", {
            grants: membersReport?.created ?? 0,
            skipped: membersReport?.skipped ?? 0,
          });

  const handleDownloadCsv = () => {
    if (!membersReport) return;
    const csvContent = buildMembersReportCsv(membersReport);
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `catalog-import-${report.systemCode}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      <Panel>
        <EmptyState
          art="done"
          title={t("kit.state.doneTitle")}
          description={doneDescription}
          action={
            <div className="acts">
              {returnToSetup ? (
                <Link to="/admin/setup" search={{ step: "import" }} className="btn p">
                  {t("catalogImport.summary.backToSetup")}
                </Link>
              ) : null}
              <Link
                to="/catalog"
                search={{ tab: "manage", draft: true }}
                className={returnToSetup ? "btn s" : "btn p"}
              >
                {t("kit.state.doneAction")}
              </Link>
              {membersReport ? (
                <Button variant="secondary" size="sm" onClick={handleDownloadCsv}>
                  {t("catalogImport.summary.downloadCsv")}
                </Button>
              ) : null}
              <Button variant="tertiary" size="sm" onClick={onStartOver}>
                {t("catalogImport.summary.newImport")}
              </Button>
            </div>
          }
        />
      </Panel>

      <Panel>
        <PanelHeader title={t("catalogImport.summary.reportTitle")} subtitle={report.systemName} />
        <PanelBody pad>
          <dl className="dl">
            {groupsReport ? (
              <>
                <div>
                  <dt>{t("catalogImport.summary.draftsCreated")}</dt>
                  <dd className="b mono">{formatNumber(groupsReport.created, locale)}</dd>
                </div>
                <div>
                  <dt>{t("catalogImport.summary.groupsSkipped")}</dt>
                  <dd className="b mono">{formatNumber(groupsReport.skipped, locale)}</dd>
                </div>
                <div>
                  <dt>{t("catalogImport.summary.disappeared")}</dt>
                  <dd className="b mono">
                    {formatNumber(groupsReport.disappeared.length, locale)}
                  </dd>
                  {groupsReport.disappeared.length > 0 ? (
                    <dd className="sm mu mono">{groupsReport.disappeared.join(", ")}</dd>
                  ) : null}
                </div>
              </>
            ) : null}
            {membersReport ? (
              <>
                <div>
                  <dt>{t("catalogImport.summary.grantsCreated")}</dt>
                  <dd className="b mono">{formatNumber(membersReport.created, locale)}</dd>
                </div>
                <div>
                  <dt>{t("catalogImport.summary.grantsSkipped")}</dt>
                  <dd className="b mono">{formatNumber(membersReport.skipped, locale)}</dd>
                </div>
                <div>
                  <dt>{t("catalogImport.summary.orphansCount")}</dt>
                  <dd className="b mono">{formatNumber(membersReport.orphans.length, locale)}</dd>
                </div>
                <div>
                  <dt>{t("catalogImport.summary.emptyEntitlements")}</dt>
                  <dd className="b mono">
                    {formatNumber(membersReport.emptyEntitlements.length, locale)}
                  </dd>
                </div>
              </>
            ) : null}
          </dl>
        </PanelBody>
      </Panel>

      {membersReport && membersReport.byEntitlement.length > 0 ? (
        <Panel>
          <PanelHeader title={t("catalogImport.summary.byResourceTitle")} />
          <PanelBody>
            <div className="tbl-scroll">
              <table className="tbl">
                <thead>
                  {table.getHeaderGroups().map((headerGroup) => (
                    <tr key={headerGroup.id}>
                      {headerGroup.headers.map((header) => (
                        <th
                          key={header.id}
                          className={
                            header.id === "created"
                              ? "num col-p-med"
                              : header.id === "skipped"
                                ? "num col-p-med"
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
                  {table.getCoreRowModel().rows.map((row) => (
                    <tr key={row.id}>
                      {row.getAllCells().map((cell) => {
                        const colId = cell.column.id;
                        const cls =
                          colId === "created"
                            ? "num col-p-med"
                            : colId === "skipped"
                              ? "num col-p-med"
                              : undefined;
                        const label =
                          colId === "created"
                            ? t("catalogImport.summary.colCreated")
                            : colId === "skipped"
                              ? t("catalogImport.summary.colSkipped")
                              : colId === "status"
                                ? t("catalogImport.summary.colStatus")
                                : undefined;
                        return (
                          <td
                            key={cell.id}
                            className={colId === "resource" ? "col-main" : cls}
                            data-label={label}
                          >
                            <table.FlexRender cell={cell} />
                            {colId === "resource" ? (
                              <TableMeta
                                med={[
                                  t("common.createdCount", {
                                    count: formatNumber(row.original.created, locale),
                                  }),
                                  t("common.skippedCount", {
                                    count: formatNumber(row.original.skipped, locale),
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
          </PanelBody>
        </Panel>
      ) : null}

      {membersReport && membersReport.orphans.length > 0 ? (
        <OrphansPanel orphans={membersReport.orphans} entitlementNames={entitlementNames} t={t} />
      ) : null}
    </>
  );
}
