import type {
  ConnectorErrorReason,
  ImportGroupPreviewItem,
  ImportGroupSkipReason,
  ImportGroupSuggestionReason,
  ImportGroupsApplyResponse,
  ImportMemberOrphan,
  ImportMembersApplyResponse,
  OutboxStatus,
} from "@dopusk/contract";
import { formatUnitDays, getReasonText, type Locale } from "@dopusk/i18n";
import {
  Avatar,
  Button,
  CheckIcon,
  EmptyState,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  StatusBadge,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { type ReactElement, type Ref, useMemo } from "react";
import { useI18n } from "../../lib/i18n";
import { meQueryOptions } from "../../services";
import { PersonLink, ResourceLink } from "../links";
import { TableMeta } from "../lists/TableMeta";

export type ImportGroupState = ImportGroupPreviewItem["state"];
type ImportOrphanReason = ImportMemberOrphan["reason"];

export type TranslateFn = ReturnType<typeof useI18n>["t"];

export type ImportStep = "groups" | "members" | "summary";
export type ImportGroupStateFilter = "all" | ImportGroupState;

export interface ImportSearchParams {
  step: ImportStep;
  system?: string;
  q?: string;
  state: ImportGroupStateFilter;
  entitlement?: number[];
  returnTo?: "setup";
}

export interface WizardReportState {
  systemCode: string;
  systemName: string;
  groupsReport?: ImportGroupsApplyResponse;
  membersReport?: ImportMembersApplyResponse;
  entitlementNames: Record<number, string>;
}

export function isGroupSelectable(
  group: Pick<ImportGroupPreviewItem, "state" | "skipReason">,
): boolean {
  return group.state !== "excluded" && group.skipReason === undefined;
}

export function renderGroupState(state: ImportGroupState, t: TranslateFn) {
  switch (state) {
    case "new":
      return (
        <StatusBadge label={t("catalogImport.step1.stateNew")} tone="default" shape="circle" />
      );
    case "exists":
      return (
        <StatusBadge label={t("catalogImport.step1.stateExists")} tone="default" shape="check" />
      );
    case "excluded":
      return (
        <StatusBadge label={t("catalogImport.step1.stateExcluded")} tone="muted" shape="cross" />
      );
  }
}

export function renderGroupSkipReason(reason: ImportGroupSkipReason, t: TranslateFn) {
  switch (reason) {
    case "forbidden_role":
      return <span className="sm text-warn">{t("catalogImport.skipReason.forbidden_role")}</span>;
  }
}

export function renderGroupSuggestionReason(reason: ImportGroupSuggestionReason, t: TranslateFn) {
  switch (reason) {
    case "owner_only":
      return <span className="sm mu">{t("catalogImport.suggestionReason.owner_only")}</span>;
  }
}

function renderOrphanReason(reason: ImportOrphanReason, t: TranslateFn): ReactElement {
  return (
    <StatusBadge
      label={t(orphanReasonKeys[reason])}
      tone="warn"
      shape={reason === "disabled" || reason === "idp_account_disabled" ? "cross" : "circle"}
    />
  );
}

const orphanReasonKeys = {
  disabled: "catalogImport.orphanReason.disabled",
  no_email: "catalogImport.orphanReason.no_email",
  unlinked_account: "catalogImport.orphanReason.unlinked_account",
  level_not_allowed: "catalogImport.orphanReason.level_not_allowed",
  external_member: "catalogImport.orphanReason.external_member",
  possible_duplicate: "catalogImport.orphanReason.possible_duplicate",
  idp_account_missing: "catalogImport.orphanReason.idp_account_missing",
  idp_account_disabled: "catalogImport.orphanReason.idp_account_disabled",
  idp_account_ambiguous: "catalogImport.orphanReason.idp_account_ambiguous",
  idp_account_linked: "catalogImport.orphanReason.idp_account_linked",
} as const;

function orphansNote(orphans: readonly ImportMemberOrphan[], t: TranslateFn): string {
  const reasons = new Set(orphans.map(({ reason }) => reason));
  const hasDuplicates = reasons.delete("possible_duplicate");
  let hasIdentityRefusals = false;
  for (const reason of reasons) {
    if (reason.startsWith("idp_account_")) {
      hasIdentityRefusals = reasons.delete(reason);
    }
  }
  return [
    hasIdentityRefusals ? t("catalogImport.step2.identityOrphansNote") : null,
    reasons.has("unlinked_account")
      ? t("catalogImport.step2.kubernetesOrphansNote")
      : reasons.size > 0
        ? t("catalogImport.step2.orphansNote")
        : null,
    hasDuplicates ? t("catalogImport.step2.duplicatesNote") : null,
  ]
    .filter((note): note is string => note !== null)
    .join(" ");
}

export function formatGrantDuration(
  grant: { perpetual: boolean; defaultDays?: number },
  locale: Locale,
  t: TranslateFn,
): string {
  if (grant.perpetual || !grant.defaultDays) {
    return t("common.noExpiry");
  }
  return formatUnitDays(grant.defaultDays, locale);
}

export function normalizeSnapshotAt(
  value: string | Date | null | undefined,
): string | null | undefined {
  return value instanceof Date ? value.toISOString() : value;
}

export function buildMembersReportCsv(report: ImportMembersApplyResponse): string {
  const lines = [
    "entitlementId,created,skipped",
    ...report.byEntitlement.map((item) => `${item.entitlementId},${item.created},${item.skipped}`),
  ];
  return `${lines.join("\n")}\n`;
}

export function TableCheckbox({
  checked,
  disabled = false,
  ariaLabel,
  mobileLabel,
  inputRef,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  ariaLabel: string;
  mobileLabel?: string;
  inputRef?: Ref<HTMLInputElement>;
  onToggle: () => void;
}) {
  return (
    <label className="opt gap-ui-8" style={{ cursor: disabled ? "default" : "pointer" }}>
      <span
        style={{
          position: "relative",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <input
          ref={inputRef}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-label={ariaLabel}
          onChange={onToggle}
          className={checked ? "cb on appearance-none m-0" : "cb appearance-none m-0"}
          style={{
            cursor: disabled ? "default" : "pointer",
            ...(disabled
              ? {
                  background: "var(--sunken)",
                  borderColor: "var(--line)",
                  color: "var(--faint)",
                }
              : undefined),
          }}
        />
        {checked ? (
          <span
            aria-hidden="true"
            className="absolute inset-0 inline-flex items-center justify-center pointer-events-none"
            style={{ color: disabled ? "var(--faint)" : "var(--onaccent)" }}
          >
            <CheckIcon size={12} />
          </span>
        ) : null}
      </span>
      {mobileLabel ? <span className="m-inline sm mu">{mobileLabel}</span> : null}
    </label>
  );
}

export function NumericCell({ value }: { label?: string; value: string }) {
  return <span className="mono">{value}</span>;
}

export function SnapshotRefreshStatus({
  status,
  errorCode,
  onRetry,
  retrying = false,
}: {
  status: OutboxStatus | null | undefined;
  errorCode?: ConnectorErrorReason | null;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  const { t, locale } = useI18n();

  if (!status || status === "done") {
    return null;
  }

  if (status === "queued") {
    return (
      <StatusBadge label={t("catalogImport.refresh.inProgress")} tone="now" shape="progress" />
    );
  }

  return (
    <div className="row gap-ui-8 flex-wrap">
      <StatusBadge label={t("catalogImport.refresh.failed")} tone="err" shape="cross" />
      <span className="sm mu">{getReasonText(locale, "connector", errorCode ?? "unknown")}</span>
      {onRetry ? (
        <Button
          variant="secondary"
          size="sm"
          busy={retrying}
          busyLabel={t("common.sending")}
          onClick={onRetry}
        >
          {t("common.retry")}
        </Button>
      ) : null}
    </div>
  );
}

const orphansTableFeatures = tableFeatures({});
const orphanColHelper = createColumnHelper<typeof orphansTableFeatures, ImportMemberOrphan>();

export function OrphansPanel({
  orphans,
  entitlementNames,
  t,
}: {
  orphans: readonly ImportMemberOrphan[];
  entitlementNames: Readonly<Record<number, string>>;
  t: TranslateFn;
}) {
  const { data: me } = useQuery(meQueryOptions());
  const columns = useMemo(
    () => [
      orphanColHelper.display({
        id: "account",
        header: () => t("catalogImport.step2.colAccount"),
        cell: ({ row }) => {
          const orphan = row.original;
          const displayLabel = orphan.login ?? orphan.externalId;
          return (
            <div className="cell-cut">
              <div className="row gap-ui-12 min-w-0">
                <Avatar seed={displayLabel} kind="external" size={24} />
                <div className="col flex-1 min-w-0">
                  <span className="mono cut" title={displayLabel}>
                    {displayLabel}
                  </span>
                  {orphan.login ? (
                    <span className="sm mu mono cut" title={orphan.externalId}>
                      {orphan.externalId}
                    </span>
                  ) : null}
                  {orphan.candidate ? (
                    <span className="sm mu">
                      {t("catalogImport.step2.matchedPerson")}{" "}
                      <PersonLink person={orphan.candidate} viewer={{ me }} variant="inline" />
                    </span>
                  ) : null}
                </div>
              </div>
            </div>
          );
        },
      }),
      orphanColHelper.display({
        id: "resource",
        header: () => t("catalogImport.step2.colResource"),
        cell: ({ row }) => {
          const id = row.original.entitlementId;
          const name = entitlementNames[id] ?? `#${id}`;
          return (
            <div className="cell-cut">
              <ResourceLink resource={{ id, name }} viewer={{ me }} />
            </div>
          );
        },
      }),
      orphanColHelper.display({
        id: "reason",
        header: () => t("catalogImport.step2.colReason"),
        cell: ({ row }) => renderOrphanReason(row.original.reason, t),
      }),
    ],
    [entitlementNames, me, t],
  );

  const table = useTable({
    features: orphansTableFeatures,
    columns,
    data: orphans as ImportMemberOrphan[],
  });

  return (
    <Panel>
      <PanelHeader
        title={t("catalogImport.step2.orphansTitle")}
        subtitle={String(orphans.length)}
      />
      <PanelBody>
        {orphans.length === 0 ? (
          <EmptyState variant="inline" title={t("catalogImport.step2.orphansEmpty")} />
        ) : (
          <div className="tbl-scroll">
            <table className="tbl">
              <thead>
                {table.getHeaderGroups().map((headerGroup) => (
                  <tr key={headerGroup.id}>
                    {headerGroup.headers.map((header) => (
                      <th
                        key={header.id}
                        className={header.column.id === "reason" ? "col-p-med" : undefined}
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
                      const cls = colId === "reason" ? "col-p-med" : undefined;
                      const label =
                        colId === "resource"
                          ? t("catalogImport.step2.colResource")
                          : colId === "reason"
                            ? t("catalogImport.step2.colReason")
                            : undefined;
                      return (
                        <td
                          key={cell.id}
                          className={colId === "account" ? "col-main" : cls}
                          data-label={label}
                        >
                          <table.FlexRender cell={cell} />
                          {colId === "account" ? (
                            <TableMeta
                              med={[
                                `${t("catalogImport.step2.colReason")}: ${t(orphanReasonKeys[row.original.reason])}`,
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
      {orphans.length > 0 ? <PanelFooter note={orphansNote(orphans, t)} /> : null}
    </Panel>
  );
}
