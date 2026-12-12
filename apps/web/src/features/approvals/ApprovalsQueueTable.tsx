import type { ApprovalQueueItem, MeResponse } from "@dopusk/contract";
import { formatDate, formatUtcDate } from "@dopusk/i18n";
import {
  Button,
  MoreHorizontalIcon,
  PopoverMenu,
  SystemMark,
  TableCheckbox,
  Tag,
  TwoApprovals,
} from "@dopusk/ui";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { Fragment, useMemo } from "react";
import { useI18n } from "../../lib/i18n";
import { useEffectiveSettings } from "../../services";
import { PersonLink, ResourceLink } from "../links";
import { ActionHint } from "../lists/ActionHint";
import { TableMeta } from "../lists/TableMeta";
import { formatRequestItemLevel } from "../requests/requestFormatters";
import {
  formatElapsedDuration,
  formatRequestNumber,
  groupItemsByRequest,
  isOwnApprovalItem,
} from "./utils";

const queueFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof queueFeatures, ApprovalQueueItem>();

export interface ApprovalsQueueTableProps {
  items: readonly ApprovalQueueItem[];
  me?: MeResponse;
  selectedIds: ReadonlySet<number>;
  pendingItemIds: ReadonlySet<number>;
  bulkBusy: boolean;
  onToggleItem: (itemId: number, checked: boolean) => void;
  onToggleGroup: (itemIds: readonly number[], checked: boolean) => void;
  onToggleAll: (checked: boolean) => void;
  onApprove: (item: ApprovalQueueItem) => void;
  onReject: (item: ApprovalQueueItem) => void;
}

export function ApprovalsQueueTable({
  items,
  me,
  selectedIds,
  pendingItemIds,
  bulkBusy,
  onToggleItem,
  onToggleGroup,
  onToggleAll,
  onApprove,
  onReject,
}: ApprovalsQueueTableProps) {
  const { t, locale } = useI18n();
  const { data: settings } = useEffectiveSettings();

  const actionableItems = items.filter((item) => !isOwnApprovalItem(item, me));
  const selectedActionableCount = actionableItems.filter((item) =>
    selectedIds.has(item.itemId),
  ).length;
  const allSelected =
    actionableItems.length > 0 && selectedActionableCount === actionableItems.length;
  const someSelected = selectedActionableCount > 0 && !allSelected;
  const selectionMode = selectedIds.size > 0;

  const groups = useMemo(() => groupItemsByRequest(items, me), [items, me]);

  const columns = useMemo(
    () => [
      columnHelper.display({
        id: "select",
        header: () => (
          <TableCheckbox
            ariaLabel={t("approvals.selectAll")}
            checked={allSelected}
            indeterminate={someSelected}
            disabled={actionableItems.length === 0 || bulkBusy}
            onCheckedChange={onToggleAll}
          />
        ),
      }),
      columnHelper.display({
        id: "access",
        header: () => t("approvals.colAccess"),
        cell: ({ row }) => {
          const item = row.original;
          const own = isOwnApprovalItem(item, me);
          const { entitlement } = item;
          const subtitleParts = [entitlement.system.name, entitlement.code];
          if (item.kind === "extension") {
            subtitleParts.push(t("approvals.kindExtension"));
          }
          const levelLabel = formatRequestItemLevel(item, t);
          if (levelLabel) subtitleParts.push(levelLabel);
          const subtitle = subtitleParts.join(" · ");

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
                    <ResourceLink
                      resource={entitlement}
                      viewer={{ me, settings }}
                      variant="cell"
                      className={own ? "b mu" : "b"}
                    />
                    {entitlement.approvalClass === "privileged" ? (
                      <Tag>{t("common.privileged")}</Tag>
                    ) : null}
                  </div>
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
        id: "duration",
        header: () => t("approvals.colDuration"),
        cell: ({ row }) => {
          const item = row.original;
          const own = isOwnApprovalItem(item, me);
          if (!item.requestedUntil) {
            return <span className={own ? "mu" : undefined}>{t("common.noExpiry")}</span>;
          }
          return (
            <span className={own ? "sm mu" : undefined}>
              {t("approvals.untilPrefix")}
              {locale === "ru" ? "\u00a0" : " "}
              <span className="mono">{formatUtcDate(item.requestedUntil, locale, "short")}</span>
            </span>
          );
        },
      }),
      columnHelper.display({
        id: "approval",
        header: () => t("approvals.colApproval"),
        cell: ({ row }) => {
          const item = row.original;
          const own = isOwnApprovalItem(item, me);
          const waiting = formatElapsedDuration(item.requestCreatedAt, locale, t);
          return (
            <div className="col gap-ui-4">
              {item.stepsTotal === 2 ? (
                <div className="row gap-ui-8">
                  <TwoApprovals
                    ariaLabel={t("approvals.twoApprovalsAria", {
                      step: item.step,
                      total: item.stepsTotal,
                    })}
                    steps={
                      item.step === 2
                        ? [{ approved: true }, { approved: false }]
                        : [{ approved: false }, { approved: false }]
                    }
                  />
                  <span className={own ? "sm mu" : "sm"}>
                    {t("status.approvalStep", { step: item.step, total: item.stepsTotal })}
                  </span>
                </div>
              ) : null}
              <span className="sm mu">{t("approvals.waitingDuration", { duration: waiting })}</span>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "actions",
        header: () => t("approvals.colActions"),
        cell: ({ row }) => {
          const item = row.original;
          if (item.bundle) {
            return null;
          }
          const own = isOwnApprovalItem(item, me);
          if (own) {
            return (
              <span className="row gap-ui-4">
                <Button variant="secondary" size="sm" disabled>
                  {t("common.approve")}
                </Button>
                <ActionHint
                  align="end"
                  text={
                    item.entitlement.approvalClass === "privileged"
                      ? t("approvals.ownItemPrivileged")
                      : t("approvals.ownItemStandard")
                  }
                />
              </span>
            );
          }
          const isApproving = pendingItemIds.has(item.itemId);
          const disabled = selectionMode || bulkBusy || isApproving;

          return (
            <span className="gap-ui-8">
              <Button
                variant="secondary"
                size="sm"
                disabled={disabled && !isApproving}
                busy={isApproving}
                busyLabel={t("approvals.approving")}
                onClick={() => onApprove(item)}
              >
                {t("common.approve")}
              </Button>
              <PopoverMenu
                trigger={<MoreHorizontalIcon />}
                triggerClassName="btn t i"
                triggerLabel={`${t("common.moreActions")}: ${item.entitlement.name}`}
                items={[
                  {
                    id: "reject",
                    label: t("common.reject"),
                    disabled,
                    onSelect: () => onReject(item),
                  },
                ]}
              />
            </span>
          );
        },
      }),
    ],
    [
      t,
      locale,
      me,
      settings,
      allSelected,
      someSelected,
      actionableItems.length,
      bulkBusy,
      pendingItemIds,
      selectionMode,
      onToggleAll,
      onApprove,
      onReject,
    ],
  );

  const table = useTable({
    features: queueFeatures,
    columns,
    data: items as ApprovalQueueItem[],
    getRowId: (row) => String(row.itemId),
  });

  const rowsByItemId = new Map(
    table.getCoreRowModel().rows.map((row) => [row.original.itemId, row]),
  );

  const columnMeta: Record<string, { label?: string; priorityClass?: string }> = {
    duration: { label: t("approvals.colDuration"), priorityClass: "col-p-med" },
    approval: { label: t("approvals.colApproval"), priorityClass: "col-p-low" },
  };

  return (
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
          {groups.map((group) => {
            const isSelfRequest = group.author.id === group.beneficiary.id;
            const groupSelectedCount = group.selectableIds.filter((id) =>
              selectedIds.has(id),
            ).length;
            const groupAllSelected =
              group.selectableIds.length > 0 && groupSelectedCount === group.selectableIds.length;
            const groupSomeSelected = groupSelectedCount > 0 && !groupAllSelected;
            const isOwnGroup =
              group.hasOwn &&
              group.selectableIds.length === 0 &&
              me &&
              group.author.id === me.person.id;

            const requestNo = formatRequestNumber(group.requestId);
            const viewer = { me, settings };
            const author = (
              <PersonLink person={group.author} viewer={viewer} avatarSize={24} className="b" />
            );
            const bundleSelectableItems = group.bundle
              ? group.items.filter((i) => !isOwnApprovalItem(i, me))
              : [];
            const firstBundleTarget = bundleSelectableItems[0];
            const bundleAnyPending = bundleSelectableItems.some((i) =>
              pendingItemIds.has(i.itemId),
            );
            const bundleActionsDisabled = selectionMode || bulkBusy || bundleAnyPending;

            return (
              <Fragment key={group.requestId}>
                <tr className="grp-row">
                  <td colSpan={columns.length}>
                    <div className="grp req first">
                      <div className="gr-top">
                        {group.selectableIds.length > 0 ? (
                          <TableCheckbox
                            ariaLabel={t("approvals.selectRequest")}
                            checked={groupAllSelected}
                            indeterminate={groupSomeSelected}
                            disabled={bulkBusy || bundleAnyPending}
                            onCheckedChange={(checked) =>
                              onToggleGroup(group.selectableIds, checked)
                            }
                          />
                        ) : null}
                        {isSelfRequest ? (
                          <div className="row flex-1 min-w-0 flex-wrap gap-x-ui-8 gap-y-ui-4 b">
                            {author}
                            {isOwnGroup ? <> · {t("approvals.thisIsYou")}</> : null}
                            {group.bundle ? (
                              <Tag tone="now">
                                {t("approvals.bundleTag", { name: group.bundle.name })}
                              </Tag>
                            ) : null}
                          </div>
                        ) : (
                          <div className="row flex-1 min-w-0 flex-wrap gap-x-ui-8 gap-y-ui-4">
                            {author}
                            <span>{t("approvals.requestedForConnector")}</span>
                            <PersonLink
                              person={group.beneficiary}
                              viewer={viewer}
                              avatarSize={24}
                              className="b"
                            />
                            {isOwnGroup ? (
                              <span className="sm mu">· {t("approvals.thisIsYou")}</span>
                            ) : null}
                            {group.bundle ? (
                              <Tag tone="now">
                                {t("approvals.bundleTag", { name: group.bundle.name })}
                              </Tag>
                            ) : null}
                          </div>
                        )}
                        <div className="row whitespace-nowrap gap-ui-8 flex-none">
                          {group.bundle && firstBundleTarget ? (
                            <>
                              <ActionHint
                                align="end"
                                text={t("approvals.bundleDecideHint", {
                                  items: bundleSelectableItems
                                    .map((i) => i.entitlement.name)
                                    .join(", "),
                                })}
                              />
                              <Button
                                variant="tertiary"
                                size="sm"
                                disabled={bundleActionsDisabled}
                                onClick={() => onReject(firstBundleTarget)}
                              >
                                {t("common.reject")}
                              </Button>
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={bundleActionsDisabled && !bundleAnyPending}
                                busy={bundleAnyPending}
                                busyLabel={t("approvals.approving")}
                                onClick={() => onApprove(firstBundleTarget)}
                              >
                                {t("approvals.bundleApproveBtn")}
                              </Button>
                            </>
                          ) : null}
                          <Link
                            to={`/requests/${group.requestId}` as "/"}
                            className="nom underline"
                            aria-label={`${t("approvals.requestLinkAria")} ${requestNo}`}
                          >
                            {locale === "ru" ? "№\u00a0" : "#"}
                            <span className="mono">{requestNo}</span>
                          </Link>
                          <span className="sm mu mono">
                            {formatDate(group.requestCreatedAt, locale, "short")}
                          </span>
                        </div>
                      </div>
                      {group.justification.trim().length > 0 ? (
                        <div className="gr-note">{group.justification}</div>
                      ) : null}
                    </div>
                  </td>
                </tr>
                {group.items.map((item) => {
                  const tableRow = rowsByItemId.get(item.itemId);
                  if (!tableRow) return null;
                  const own = isOwnApprovalItem(item, me);
                  const selectable =
                    !own && !bulkBusy && !pendingItemIds.has(item.itemId) && !bundleAnyPending;
                  const toggleSelection = () =>
                    item.bundle
                      ? onToggleGroup(
                          group.selectableIds,
                          !group.selectableIds.every((id) => selectedIds.has(id)),
                        )
                      : onToggleItem(item.itemId, !selectedIds.has(item.itemId));
                  return (
                    <tr
                      key={tableRow.id}
                      data-item-id={item.itemId}
                      tabIndex={-1}
                      className={own ? "mu" : selectable ? "cursor-pointer" : undefined}
                      onClick={(event) => {
                        const { target, currentTarget } = event;
                        if (
                          !selectable ||
                          event.defaultPrevented ||
                          !(target instanceof Element) ||
                          !currentTarget.contains(target) ||
                          target.closest('a, button, input, [role="checkbox"]')
                        ) {
                          return;
                        }
                        currentTarget
                          .querySelector<HTMLElement>('[role="checkbox"]')
                          ?.focus({ preventScroll: true });
                        toggleSelection();
                      }}
                      onKeyDown={(event) => {
                        if (!selectable || event.defaultPrevented) return;
                        const { target, currentTarget, key } = event;
                        const rowFocused = target === currentTarget;
                        const checkboxFocused =
                          target instanceof Element && target.matches('[role="checkbox"]');
                        if (
                          (key === "Enter" && (rowFocused || checkboxFocused)) ||
                          (key === " " && rowFocused)
                        ) {
                          event.preventDefault();
                          if (!event.repeat) toggleSelection();
                        }
                      }}
                    >
                      {tableRow.getAllCells().map((cell) => {
                        const meta = columnMeta[cell.column.id];
                        const cls =
                          cell.column.id === "actions" && !own
                            ? "act col-fit"
                            : meta?.priorityClass
                              ? meta.priorityClass
                              : undefined;
                        return (
                          <td
                            key={cell.id}
                            className={cell.column.id === "access" ? "col-main" : cls}
                            data-label={meta?.label}
                          >
                            {cell.column.id === "select" ? (
                              own ? null : (
                                <TableCheckbox
                                  ariaLabel={t("approvals.selectItem", {
                                    resource: item.entitlement.name,
                                  })}
                                  checked={selectedIds.has(item.itemId)}
                                  disabled={!selectable}
                                  onCheckedChange={(checked) =>
                                    item.bundle
                                      ? onToggleGroup(group.selectableIds, checked)
                                      : onToggleItem(item.itemId, checked)
                                  }
                                />
                              )
                            ) : (
                              <table.FlexRender cell={cell} />
                            )}
                            {cell.column.id === "access" ? (
                              <TableMeta
                                low={[
                                  ...(tableRow.original.stepsTotal === 2
                                    ? [
                                        t("status.approvalStep", {
                                          step: tableRow.original.step,
                                          total: tableRow.original.stepsTotal,
                                        }),
                                      ]
                                    : []),
                                  t("approvals.waitingDuration", {
                                    duration: formatElapsedDuration(
                                      tableRow.original.requestCreatedAt,
                                      locale,
                                      t,
                                    ),
                                  }),
                                ]}
                                med={[
                                  tableRow.original.requestedUntil
                                    ? `${t("approvals.untilPrefix")} ${formatUtcDate(tableRow.original.requestedUntil, locale, "short")}`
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
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
