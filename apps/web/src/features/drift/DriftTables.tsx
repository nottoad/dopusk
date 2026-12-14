import type {
  ConnectorErrorReason,
  DriftItem,
  ReconcileRun,
  ReconcileSummaryResponse,
} from "@dopusk/contract";
import { formatDateTime, formatNumber, type Locale } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import {
  Button,
  GroupHeader,
  MoreHorizontalIcon,
  PopoverMenu,
  type PopoverMenuItem,
  StatusBadge,
  SystemMark,
  Tag,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { Fragment, useMemo } from "react";
import { useI18n } from "../../lib/i18n";
import { meQueryOptions } from "../../services";
import { PersonLink } from "../links";
import { ActionHint } from "../lists/ActionHint";
import { TableMeta } from "../lists/TableMeta";
import {
  canAcceptLevelMismatch,
  getAccountDriftActionKey,
  getAccountLabel,
  getAccountNextRunKey,
  getAccountStateLabel,
  getAccountStateNote,
  getAccountStateTagTone,
  getClosedResolutionText,
  getConnectorActionHint,
  getDirectRoleDriftBreakdown,
  getDriftLevelText,
  getModeLabelKey,
  getNextRunText,
  getObjectDriftText,
  getOpenExtraCountForAccount,
  getOwnAccountActionKey,
  isDisabledUnlinkedAccount,
  shouldShowNextRunLabel,
} from "./driftHelpers";

const GROUP_THRESHOLD = 7;

const driftTableFeatures = tableFeatures({});
const driftColumnHelper = createColumnHelper<typeof driftTableFeatures, DriftItem>();
const runColumnHelper = createColumnHelper<typeof driftTableFeatures, ReconcileRun>();

export interface DriftItemsTableProps {
  mode: "open" | "closed";
  items: readonly DriftItem[];
  summary: ReconcileSummaryResponse | undefined;
  inFlightTasks: Readonly<Record<number, number>>;
  inFlightAccountTasks?: Readonly<Record<number, number>>;
  localErrors: Readonly<Record<number, ConnectorErrorReason | null>>;
  groupByKind?: boolean;
  onAccept: (item: DriftItem) => void;
  onEnforce: (item: DriftItem) => void;
  onEnforceAccount: (item: DriftItem) => void;
  onRemoveAccountAccess: (item: DriftItem) => void;
  onLink: (item: DriftItem) => void;
}

export function DriftItemsTable({
  mode,
  items,
  summary,
  inFlightTasks,
  inFlightAccountTasks,
  localErrors,
  groupByKind = true,
  onAccept,
  onEnforce,
  onEnforceAccount,
  onRemoveAccountAccess,
  onLink,
}: DriftItemsTableProps) {
  const { t, locale } = useI18n();
  const { data: me } = useQuery(meQueryOptions());

  const columns = useMemo(() => {
    const baseCols = [
      driftColumnHelper.display({
        id: "access",
        header: () => t("drift.col.access"),
        cell: ({ row }) => {
          const item = row.original;
          const entitlement = item.entitlement;
          const subtitle = entitlement
            ? `${item.system.name} · ${entitlement.code}`
            : item.system.name;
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
                  {entitlement ? (
                    <Link
                      to="/admin/catalog/$id"
                      params={{ id: String(entitlement.id) }}
                      className="b cut row-link"
                      title={entitlement.name}
                    >
                      {entitlement.name}
                    </Link>
                  ) : (
                    <span
                      className="b cut"
                      title={t(
                        item.kind === "direct_role"
                          ? "drift.kind.direct_role"
                          : "drift.kind.account",
                      )}
                    >
                      {t(
                        item.kind === "direct_role"
                          ? "drift.kind.direct_role"
                          : "drift.kind.account",
                      )}
                    </span>
                  )}
                  <span className="sm mu mono whitespace-normal wrap-anywhere" title={subtitle}>
                    {subtitle}
                  </span>
                </div>
              </div>
            </div>
          );
        },
      }),
      driftColumnHelper.display({
        id: "mode",
        header: () => t("drift.col.mode"),
        cell: ({ row }) => {
          const item = row.original;
          const isInProgress = Boolean(
            inFlightTasks[item.id] ||
              ((item.kind === "extra" || item.kind === "direct_role") &&
                item.account?.id !== undefined &&
                inFlightAccountTasks?.[item.account.id]),
          );
          const localErr = localErrors[item.id];
          const showNextRun =
            mode === "open" && !localErr && shouldShowNextRunLabel(item, summary, isInProgress);

          return (
            <div className="col gap-ui-4">
              <span>{t(getModeLabelKey(item.effectiveMode))}</span>
              <span className="sm mu">{t(`common.managedBy.${item.managedBy}`)}</span>
              {showNextRun ? (
                <span className="sm mu">
                  {item.kind === "account"
                    ? t(getAccountNextRunKey(item))
                    : getNextRunText(item.kind, locale)}
                </span>
              ) : mode === "open" &&
                (item.effectiveMode === "observe" ||
                  (item.kind === "account" && item.accountState?.supported === false)) &&
                !isInProgress ? (
                <span className="sm mu">{t("resourceCard.drift.observeOnly")}</span>
              ) : null}
            </div>
          );
        },
      }),
      driftColumnHelper.display({
        id: "account",
        header: () => t("drift.col.account"),
        cell: ({ row }) => {
          const item = row.original;
          if (item.kind === "object") return null;
          const accountLabel = getAccountLabel(item);
          const accountSub = item.account?.email ?? accountLabel;
          const accountState = item.account?.sourceState;
          const accountStateLabel = getAccountStateLabel(item, t);
          const showObserveHint =
            Boolean(accountState) &&
            item.kind === "extra" &&
            mode === "open" &&
            item.effectiveMode === "observe";
          return (
            <div className="cell-cut">
              {item.person ? (
                <div className="col items-start min-w-0 gap-1">
                  <PersonLink person={item.person} viewer={{ me }} avatarSize={24} className="b" />
                  <span className="sm mu mono cut ms-8 self-stretch" title={accountSub}>
                    {accountLabel}
                  </span>
                  {accountState && accountStateLabel ? (
                    <div className="ms-8 min-w-0 self-stretch">
                      <Tag tone={getAccountStateTagTone(accountState)}>{accountStateLabel}</Tag>
                    </div>
                  ) : null}
                  {showObserveHint ? (
                    <span className="sm mu ms-8">{t("drift.observeNoAutoRemove")}</span>
                  ) : null}
                </div>
              ) : (
                <div className="col gap-1">
                  <div className="row gap-ui-4 flex-wrap">
                    {accountState && accountStateLabel ? (
                      <Tag tone={getAccountStateTagTone(accountState)}>{accountStateLabel}</Tag>
                    ) : null}
                    <Tag tone="warn">{t("drift.unlinkedAccount")}</Tag>
                  </div>
                  <span className="sm mu mono cut" title={accountSub}>
                    {accountLabel}
                  </span>
                  {item.kind === "extra" && mode === "open" ? (
                    showObserveHint ? (
                      <span className="sm mu">{t("drift.observeNoAutoRemove")}</span>
                    ) : !accountState ? (
                      <span className="sm mu">{t("drift.unlinkedHint")}</span>
                    ) : null
                  ) : null}
                </div>
              )}
            </div>
          );
        },
      }),
      driftColumnHelper.display({
        id: "kind",
        header: () => t("drift.col.kind"),
        cell: ({ row }) => {
          const item = row.original;
          const effectiveError = item.lastError ?? localErrors[item.id] ?? null;
          const objectDetails = getObjectDriftText(item, locale);
          const directRoleBreakdown = getDirectRoleDriftBreakdown(item);
          const levelText = getDriftLevelText(item, locale, t);
          const accountStateNote = getAccountStateNote(item, t);
          const actionHint = effectiveError ? getConnectorActionHint(locale, effectiveError) : null;
          const isGroupIssue =
            effectiveError === "group_missing" || effectiveError === "role_missing";

          return (
            <div className="col min-w-0 gap-ui-4">
              <span className="b">
                {item.kind === "missing" && item.level
                  ? t("drift.kind.differentLevel")
                  : t(`drift.kind.${item.kind}`)}
              </span>
              {item.kind === "extra" ? (
                <span className="sm mu">{t("drift.note.noSuchAccess")}</span>
              ) : null}
              {item.kind === "missing" && item.heldBy && item.heldBy.length > 0 ? (
                <span className="sm mu">
                  {t("drift.missingHeldBy", {
                    bundles: item.heldBy.map((entry) => entry.bundle.name).join(", "),
                  })}
                </span>
              ) : null}
              {accountStateNote ? <span className="sm mu">{accountStateNote}</span> : null}
              {mode === "open" &&
              item.kind === "account" &&
              item.accountState?.supported === false ? (
                <span className="sm mu">
                  {t("drift.note.accountActionUnsupported", { system: item.system.name })}
                </span>
              ) : null}
              {levelText ? <span className="sm mu">{levelText}</span> : null}
              {objectDetails ? <span className="sm mu">{objectDetails}</span> : null}
              {directRoleBreakdown ? (
                <div className="col gap-ui-4 min-w-0">
                  {directRoleBreakdown.catalogRoles.length > 0 ? (
                    <span className="sm mu whitespace-normal wrap-anywhere">
                      {t("drift.directRoles.catalog", {
                        roles: directRoleBreakdown.catalogRoles.join(", "),
                      })}
                    </span>
                  ) : null}
                  {directRoleBreakdown.viaComposite.map((entry) => (
                    <span key={entry.directRole} className="sm mu whitespace-normal wrap-anywhere">
                      {t("drift.directRoles.viaComposite", {
                        role: entry.directRole,
                        catalogRoles: entry.catalogRoles.join(", "),
                      })}
                    </span>
                  ))}
                </div>
              ) : null}
              {effectiveError ? (
                <div className="col gap-ui-4">
                  <StatusBadge
                    tone="err"
                    shape="cross"
                    label={
                      item.kind === "missing"
                        ? t("status.notGranted")
                        : t("drift.status.notEnforced")
                    }
                    reason={getReasonText(locale, "connector", effectiveError)}
                  />
                  {actionHint ? <span className="sm mu">{actionHint}</span> : null}
                  {isGroupIssue && item.entitlement ? (
                    <Link
                      to="/admin/catalog/$id"
                      params={{ id: String(item.entitlement.id) }}
                      className="sm"
                    >
                      {t("drift.fixInCatalog")}
                    </Link>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        },
      }),
      driftColumnHelper.display({
        id: "detected",
        header: () => t("drift.col.detected"),
        cell: ({ row }) => {
          const item = row.original;
          return (
            <div className="col gap-ui-4">
              <span className="mono">{formatDateTime(item.detectedAt, locale)}</span>
              {mode === "closed" && item.resolvedAt ? (
                <span className="sm mu mono">
                  {t("drift.resolvedAt", { time: formatDateTime(item.resolvedAt, locale) })}
                </span>
              ) : null}
            </div>
          );
        },
      }),
    ];

    if (mode === "closed") {
      baseCols.push(
        driftColumnHelper.display({
          id: "resolution",
          header: () => t("drift.col.resolution"),
          cell: ({ row }) => {
            const item = row.original;
            const resolution = item.resolution ?? "enforced";
            const labelKey =
              resolution === "accepted"
                ? ("drift.resolution.accepted" as const)
                : resolution === "disappeared"
                  ? ("drift.resolution.disappeared" as const)
                  : ("drift.resolution.enforced" as const);
            return (
              <div className="col gap-ui-4">
                <StatusBadge
                  tone={resolution === "disappeared" ? "muted" : "default"}
                  shape={resolution === "disappeared" ? "circle" : "check"}
                  label={t(labelKey)}
                />
                {resolution !== "disappeared" ? (
                  <span className="sm mu">
                    {getClosedResolutionText(item, locale, resolution, t)}
                  </span>
                ) : null}
              </div>
            );
          },
        }),
      );
    } else {
      baseCols.push(
        driftColumnHelper.display({
          id: "actions",
          header: () => t("drift.col.actions"),
          cell: ({ row }) => {
            const item = row.original;
            if (item.isOwnAccount) {
              return (
                <span className="row gap-ui-4">
                  <Button variant="secondary" size="sm" disabled>
                    {t(getOwnAccountActionKey(item))}
                  </Button>
                  <ActionHint text={t("drift.ownAccountCaption")} align="end" />
                </span>
              );
            }
            if (
              inFlightTasks[item.id] ||
              ((item.kind === "extra" || item.kind === "direct_role") &&
                item.account?.id !== undefined &&
                inFlightAccountTasks?.[item.account.id])
            ) {
              return (
                <span>
                  <StatusBadge tone="now" shape="progress" label={t("drift.status.inProgress")} />
                </span>
              );
            }

            const hasError = Boolean(item.lastError ?? localErrors[item.id]);

            if (item.kind === "account") {
              const action = getAccountDriftActionKey(item);
              if (item.accountState?.supported === false) {
                return (
                  <span className="row gap-ui-4">
                    <Button variant="secondary" size="sm" disabled>
                      {t(action)}
                    </Button>
                    <ActionHint text={t("reason.auth.account_action_not_supported")} align="end" />
                  </span>
                );
              }
              return (
                <span>
                  <Button variant="secondary" size="sm" onClick={() => onEnforce(item)}>
                    {t(hasError ? "common.retry" : action)}
                  </Button>
                </span>
              );
            }

            if (item.kind !== "extra" && item.kind !== "direct_role") {
              const action =
                item.kind === "object" ? "drift.action.enforce" : "drift.action.grantAgain";
              return (
                <span>
                  <Button variant="secondary" size="sm" onClick={() => onEnforce(item)}>
                    {t(hasError ? "common.retry" : action)}
                  </Button>
                  {canAcceptLevelMismatch(item) ? (
                    <PopoverMenu
                      triggerVariant="icon"
                      trigger={<MoreHorizontalIcon />}
                      triggerLabel={t("common.moreActions")}
                      items={[
                        {
                          id: "accept",
                          label: t("drift.action.accept"),
                          onSelect: () => onAccept(item),
                        },
                      ]}
                    />
                  ) : null}
                </span>
              );
            }

            const openExtraCount = getOpenExtraCountForAccount(item, items);

            if (item.account?.sourceState) {
              const removeAllUnlinked = isDisabledUnlinkedAccount(item);
              const menuItems: PopoverMenuItem[] = [
                ...(!item.person && item.account.email?.trim()
                  ? [
                      {
                        id: "link",
                        label: t("drift.action.link"),
                        onSelect: () => onLink(item),
                      },
                    ]
                  : []),
                ...(item.kind === "extra" && item.person && item.person.status !== "disabled"
                  ? [
                      {
                        id: "accept",
                        label: t("drift.action.accept"),
                        onSelect: () => onAccept(item),
                      },
                    ]
                  : []),
                {
                  id: "enforce",
                  label: hasError ? t("common.retry") : t("drift.action.enforce"),
                  danger: true,
                  onSelect: () => onEnforce(item),
                },
              ];

              return (
                <span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      removeAllUnlinked ? onRemoveAccountAccess(item) : onEnforceAccount(item)
                    }
                  >
                    {removeAllUnlinked
                      ? t("drift.action.removeAllAccountAccess")
                      : t("drift.action.removeAllAccess", { count: openExtraCount })}
                  </Button>
                  <PopoverMenu
                    triggerVariant="icon"
                    trigger={<MoreHorizontalIcon />}
                    triggerLabel={t("common.moreActions")}
                    items={menuItems}
                  />
                </span>
              );
            }

            if (item.kind === "direct_role") {
              const menuItems: PopoverMenuItem[] = [
                ...(!item.person && item.account?.email?.trim()
                  ? [
                      {
                        id: "link",
                        label: t("drift.action.link"),
                        onSelect: () => onLink(item),
                      },
                    ]
                  : []),
                ...(item.account && openExtraCount > 0
                  ? [
                      {
                        id: "enforce-account",
                        label: t("drift.action.removeAllAccess", { count: openExtraCount }),
                        danger: true,
                        onSelect: () => onEnforceAccount(item),
                      },
                    ]
                  : []),
              ];

              return (
                <span>
                  <Button variant="secondary" size="sm" onClick={() => onEnforce(item)}>
                    {t(hasError ? "common.retry" : "drift.action.enforce")}
                  </Button>
                  {menuItems.length > 0 ? (
                    <PopoverMenu
                      triggerVariant="icon"
                      trigger={<MoreHorizontalIcon />}
                      triggerLabel={t("common.moreActions")}
                      items={menuItems}
                    />
                  ) : null}
                </span>
              );
            }

            if (!item.person) {
              const menuItems: PopoverMenuItem[] = [
                {
                  id: "accept",
                  label: t("drift.action.accept"),
                  disabled: true,
                  onSelect: () => {},
                },
                {
                  id: "enforce",
                  label: hasError ? t("common.retry") : t("drift.action.enforce"),
                  danger: true,
                  onSelect: () => onEnforce(item),
                },
                ...(item.account && openExtraCount > 0
                  ? [
                      {
                        id: "enforce-account",
                        label: t("drift.action.removeAllAccess", { count: openExtraCount }),
                        danger: true,
                        onSelect: () => onEnforceAccount(item),
                      },
                    ]
                  : []),
              ];

              return (
                <span>
                  {item.account ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => onLink(item)}
                      aria-label={t("drift.action.link")}
                    >
                      {t("common.linkShort")}
                    </Button>
                  ) : null}
                  <PopoverMenu
                    triggerVariant="icon"
                    trigger={<MoreHorizontalIcon />}
                    triggerLabel={t("common.moreActions")}
                    items={menuItems}
                  />
                </span>
              );
            }

            const menuItems: PopoverMenuItem[] = [
              {
                id: "enforce",
                label: hasError ? t("common.retry") : t("drift.action.enforce"),
                danger: true,
                onSelect: () => onEnforce(item),
              },
              ...(item.account && openExtraCount > 0
                ? [
                    {
                      id: "enforce-account",
                      label: t("drift.action.removeAllAccess", { count: openExtraCount }),
                      danger: true,
                      onSelect: () => onEnforceAccount(item),
                    },
                  ]
                : []),
            ];

            return (
              <span>
                <Button variant="secondary" size="sm" onClick={() => onAccept(item)}>
                  {t("drift.action.accept")}
                </Button>
                <PopoverMenu
                  triggerVariant="icon"
                  trigger={<MoreHorizontalIcon />}
                  triggerLabel={t("common.moreActions")}
                  items={menuItems}
                />
              </span>
            );
          },
        }),
      );
    }

    return baseCols;
  }, [
    inFlightAccountTasks,
    inFlightTasks,
    items,
    localErrors,
    locale,
    me,
    mode,
    onAccept,
    onEnforce,
    onEnforceAccount,
    onLink,
    onRemoveAccountAccess,
    summary,
    t,
  ]);

  const table = useTable({
    features: driftTableFeatures,
    columns,
    data: [...items],
    getRowId: (row) => String(row.id),
  });

  const rowMap = new Map(table.getCoreRowModel().rows.map((r) => [r.original.id, r]));

  const groups = useMemo(() => {
    const extra = items.filter((i) => i.kind === "extra");
    const missing = items.filter((i) => i.kind === "missing");
    const object = items.filter((i) => i.kind === "object");
    const account = items.filter((i) => i.kind === "account");
    const directRole = items.filter((i) => i.kind === "direct_role");
    return [
      { id: "extra", title: t("drift.filterExtra"), rows: extra },
      { id: "missing", title: t("drift.filterMissing"), rows: missing },
      { id: "object", title: t("drift.filterObject"), rows: object },
      { id: "account", title: t("drift.filterAccount"), rows: account },
      { id: "direct_role", title: t("drift.filterDirectRole"), rows: directRole },
    ].filter((g) => g.rows.length > 0);
  }, [items, t]);

  const showGroupHeaders = groupByKind && items.length >= GROUP_THRESHOLD && groups.length > 1;

  const driftColumnMeta: Record<string, { label?: string; priorityClass?: string }> = {
    mode: { label: t("drift.col.mode"), priorityClass: "col-p-low" },
    account: { label: t("drift.col.account") },
    kind: { label: t("drift.col.kind") },
    detected: { label: t("drift.col.detected"), priorityClass: "col-p-low" },
    resolution: { label: t("drift.col.resolution") },
  };

  const getDriftHeaderClass = (columnId: string) => {
    if (columnId === "actions") return "act col-fit";
    return driftColumnMeta[columnId]?.priorityClass;
  };

  const getDriftCellClass = (columnId: string) => {
    if (columnId === "actions") return "act col-fit";
    if (columnId === "access") return "col-main";
    return driftColumnMeta[columnId]?.priorityClass;
  };

  return (
    <div className="tbl-scroll">
      <table className="tbl">
        <thead>
          {table.getHeaderGroups().map((headerGroup) => (
            <tr key={headerGroup.id}>
              {headerGroup.headers.map((header) => (
                <th key={header.id} className={getDriftHeaderClass(header.column.id)}>
                  {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                </th>
              ))}
            </tr>
          ))}
        </thead>
        <tbody>
          {showGroupHeaders
            ? groups.map((group, gIdx) => (
                <Fragment key={group.id}>
                  <tr className="grp-row">
                    <td colSpan={columns.length}>
                      <GroupHeader
                        title={group.title}
                        count={group.rows.length}
                        first={gIdx === 0}
                      />
                    </td>
                  </tr>
                  {group.rows.map((item) => {
                    const tableRow = rowMap.get(item.id);
                    if (!tableRow) return null;
                    return (
                      <tr key={tableRow.id}>
                        {tableRow.getAllCells().map((cell) => (
                          <td
                            key={cell.id}
                            className={getDriftCellClass(cell.column.id)}
                            data-label={driftColumnMeta[cell.column.id]?.label}
                          >
                            <table.FlexRender cell={cell} />
                            {cell.column.id === "access" ? (
                              <TableMeta
                                low={[
                                  t(getModeLabelKey(tableRow.original.effectiveMode)),
                                  formatDateTime(tableRow.original.detectedAt, locale),
                                ]}
                              />
                            ) : null}
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </Fragment>
              ))
            : table.getCoreRowModel().rows.map((row) => (
                <tr key={row.id}>
                  {row.getAllCells().map((cell) => (
                    <td
                      key={cell.id}
                      className={getDriftCellClass(cell.column.id)}
                      data-label={driftColumnMeta[cell.column.id]?.label}
                    >
                      <table.FlexRender cell={cell} />
                      {cell.column.id === "access" ? (
                        <TableMeta
                          low={[
                            t(getModeLabelKey(row.original.effectiveMode)),
                            formatDateTime(row.original.detectedAt, locale),
                          ]}
                        />
                      ) : null}
                    </td>
                  ))}
                </tr>
              ))}
        </tbody>
      </table>
    </div>
  );
}

function renderRunMetric(value: number, locale: Locale) {
  return <span className="mono">{formatNumber(value, locale)}</span>;
}

export interface ReconcileRunsTableProps {
  runs: readonly ReconcileRun[];
}

export function ReconcileRunsTable({ runs }: ReconcileRunsTableProps) {
  const { t, locale } = useI18n();

  const columns = useMemo(
    () => [
      runColumnHelper.display({
        id: "system",
        header: () => t("drift.runs.colSystem"),
        cell: ({ row }) => {
          const run = row.original;
          return (
            <div className="cell-cut">
              <div className="row gap-ui-12 min-w-0">
                <SystemMark
                  name={run.system.name}
                  code={run.system.code}
                  mark={run.system.mark}
                  iconAt={run.system.iconAt}
                  size={32}
                />
                <div className="col min-w-0">
                  <Link
                    to="/systems/$code"
                    params={{ code: run.system.code }}
                    className="b cut row-link"
                  >
                    {run.system.name}
                  </Link>
                  <span className="sm mu mono">{formatDateTime(run.startedAt, locale)}</span>
                </div>
              </div>
            </div>
          );
        },
      }),
      runColumnHelper.display({
        id: "ceiling",
        header: () => t("drift.runs.colCeiling"),
        cell: ({ row }) => <span>{t(getModeLabelKey(row.original.ceiling))}</span>,
      }),
      runColumnHelper.display({
        id: "checked",
        header: () => t("drift.runs.colChecked"),
        cell: ({ row }) => renderRunMetric(row.original.entitlementsChecked, locale),
      }),
      runColumnHelper.display({
        id: "extra",
        header: () => t("drift.runs.colExtra"),
        cell: ({ row }) => renderRunMetric(row.original.extraFound, locale),
      }),
      runColumnHelper.display({
        id: "missing",
        header: () => t("drift.runs.colMissing"),
        cell: ({ row }) => renderRunMetric(row.original.missingFound, locale),
      }),
      runColumnHelper.display({
        id: "object",
        header: () => t("drift.runs.colObject"),
        cell: ({ row }) => renderRunMetric(row.original.objectFound, locale),
      }),
      runColumnHelper.display({
        id: "enforced",
        header: () => t("drift.runs.colEnforced"),
        cell: ({ row }) => renderRunMetric(row.original.enforced, locale),
      }),
      runColumnHelper.display({
        id: "status",
        header: () => t("drift.runs.colStatus"),
        cell: ({ row }) => {
          const run = row.original;
          if (run.status === "running") {
            return (
              <StatusBadge tone="now" shape="progress" label={t("drift.runs.statusRunning")} />
            );
          }
          if (run.status === "failed") {
            return (
              <StatusBadge
                tone="err"
                shape="cross"
                label={t("drift.runs.statusFailed")}
                reason={run.error}
              />
            );
          }
          return <StatusBadge tone="default" shape="check" label={t("drift.runs.statusDone")} />;
        },
      }),
    ],
    [locale, t],
  );

  const table = useTable({
    features: driftTableFeatures,
    columns,
    data: [...runs],
    getRowId: (row) => String(row.id),
  });

  const runColumnMeta: Record<string, { label?: string; className?: string }> = {
    ceiling: { label: t("drift.runs.colCeiling"), className: "col-p-low" },
    checked: { label: t("drift.runs.colChecked"), className: "num col-p-low" },
    extra: { label: t("drift.runs.colExtra"), className: "num col-fit" },
    missing: { label: t("drift.runs.colMissing"), className: "num col-fit" },
    object: { label: t("drift.runs.colObject"), className: "num col-fit" },
    enforced: { label: t("drift.runs.colEnforced"), className: "num col-p-low" },
    status: { label: t("drift.runs.colStatus"), className: "col-fit" },
  };

  return (
    <div className="tbl-scroll">
      <table className="tbl">
        <thead>
          {table.getHeaderGroups().map((headerGroup) => (
            <tr key={headerGroup.id}>
              {headerGroup.headers.map((header) => (
                <th key={header.id} className={runColumnMeta[header.column.id]?.className}>
                  {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                </th>
              ))}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getCoreRowModel().rows.map((row) => (
            <tr key={row.id}>
              {row.getAllCells().map((cell) => (
                <td
                  key={cell.id}
                  className={
                    cell.column.id === "system"
                      ? "col-main"
                      : runColumnMeta[cell.column.id]?.className
                  }
                  data-label={runColumnMeta[cell.column.id]?.label}
                >
                  <table.FlexRender cell={cell} />
                  {cell.column.id === "system" ? (
                    <TableMeta
                      low={[
                        t(getModeLabelKey(row.original.ceiling)),
                        t("common.checkedCount", {
                          count: formatNumber(row.original.entitlementsChecked, locale),
                        }),
                        t("common.enforcedCount", {
                          count: formatNumber(row.original.enforced, locale),
                        }),
                      ]}
                    />
                  ) : null}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
