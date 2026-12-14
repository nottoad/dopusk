import type {
  AdminCatalogItem,
  AdminCatalogListQuery,
  AdminCatalogListResponse,
  ConnectorErrorReason,
} from "@dopusk/contract";
import { formatDate, selectPlural } from "@dopusk/i18n";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  EmptyState,
  FilterSelect,
  FiltersButton,
  FiltersDrawer,
  GroupHeader,
  GroupIcon,
  InfoDialog,
  MoreHorizontalIcon,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PillGroup,
  PopoverMenu,
  type PopoverMenuItem,
  SearchIcon,
  SelectField,
  SkeletonRows,
  StatusBadge,
  SystemMark,
  TableCheckbox,
  Tag,
  useToast,
} from "@dopusk/ui";
import { type InfiniteData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { useApplyWait } from "../../lib/useApplyWait";
import {
  adminCatalogQueryOptions,
  adminCatalogTagsQueryOptions,
  adminEntitlementQueryOptions,
  applyEntitlementMutationOptions,
  catalogApplicationsQueryOptions,
  catalogKeys,
  deleteEntitlementMutationOptions,
  effectiveSettingsQueryOptions,
  meQueryOptions,
  restoreEntitlementMutationOptions,
  retireEntitlementMutationOptions,
  systemsQueryOptions,
  updateEntitlementMutationOptions,
} from "../../services";
import { AssignApplicationDialog } from "../applications/AssignApplicationDialog";
import { type SystemSelection, systemFilterModel } from "../applications/applicationOptions";
import { CatalogItemSummary, type CatalogRowHeader } from "../catalog/CatalogItemSummary";
import { CatalogTagFieldset } from "../catalog/CatalogTagChips";
import { selectedCatalogTags, toggleCatalogTag } from "../catalog/catalogTags";
import {
  CATALOG_ADMIN_GROUP_MODE_STORAGE_KEY,
  CATALOG_GROUP_THRESHOLD,
  type CatalogGroupMode,
  groupCatalogRows,
  readStoredGroupMode,
  writeStoredGroupMode,
} from "../catalog/grouping";
import { SystemFilterField, SystemFilterSelect } from "../catalog/SystemFilter";
import { ModeListState } from "../governance/ModeListState";
import { OwnerNames } from "../lists/OwnerNames";
import { formatCountWithMore, ShowMoreButton } from "../lists/ShowMoreButton";
import { TableMeta } from "../lists/TableMeta";
import { useInfiniteList } from "../lists/useInfiniteList";
import { NoAccessState } from "../shell/StateScreens";
import { useJobPoll } from "../tasks/useJobPoll";
import { openItemsForRequests } from "./bulkOpen";
import {
  ApprovalClassBadge,
  ENTITLEMENT_APPLY_WAIT_LIMITS,
  formatTermSummary,
  getModeLabel,
  isApplyPending,
  isEntitlementApplyPending,
  renderEntitlementState,
} from "./CatalogAdminShared";

interface CatalogAdminFilters {
  q?: string;
  system?: string;
  tag?: string | string[];
  draft?: boolean;
  notRequestable?: boolean;
  noOwners?: boolean;
  noDescription?: boolean;
  noTags?: boolean;
  notApplied?: boolean;
  retired?: boolean;
  applicationId?: string;
}

export interface CatalogAdminListViewProps {
  filters: CatalogAdminFilters;
  onFiltersChange: (next: CatalogAdminFilters, replace?: boolean) => void;
  tabs?: ReactNode;
}

const QUICK_FILTER_KEYS = [
  "draft",
  "notRequestable",
  "noOwners",
  "noDescription",
  "noTags",
  "notApplied",
] as const;
type QuickFilterKey = "all" | (typeof QUICK_FILTER_KEYS)[number];

interface PendingDialogState {
  kind: "retire" | "restore" | "delete";
  item: AdminCatalogItem;
  revision: number;
  activeGrantsCount: number;
  pendingItemsCount: number;
  blocked?: boolean;
  error?: string;
}

const catalogTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof catalogTableFeatures, AdminCatalogItem>();

function getHeaderClass(columnId: string): string | undefined {
  switch (columnId) {
    case "externalObject":
      return "col-p-low catalog-admin-ext";
    case "classDuration":
      return "col-p-med";
    case "reconciliation":
      return "col-p-low";
    case "owners":
      return "col-p-med catalog-owners";
    case "resource":
      return "col-main";
    case "select":
    case "state":
      return "col-fit";
    case "actions":
      return "act col-fit";
    default:
      return undefined;
  }
}

function getCellClass(columnId: string): string | undefined {
  return getHeaderClass(columnId);
}

function ApplyTaskPoller({
  entitlementId,
  taskId,
  onDone,
  onFailed,
}: {
  entitlementId: number;
  taskId: number;
  onDone: (id: number) => void;
  onFailed: (id: number, errorCode: ConnectorErrorReason | null) => void;
}) {
  useJobPoll({
    taskId,
    invalidateQueryKeys: [catalogKeys.all],
    onSuccess: () => onDone(entitlementId),
    onError: (task) => onFailed(entitlementId, task?.error ?? "unknown"),
  });
  return null;
}

export function CatalogAdminListView({
  filters,
  onFiltersChange,
  tabs,
}: CatalogAdminListViewProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const meQuery = useQuery(meQueryOptions());
  const me = meQuery.data;
  const settings = useQuery(effectiveSettingsQueryOptions()).data;
  const isAdmin = me?.role === "admin";
  const canViewSection = Boolean(me && (me.role === "admin" || me.owns.length > 0));
  const tagsQuery = useQuery({
    ...adminCatalogTagsQueryOptions({
      system: filters.system,
      retired: filters.retired ? undefined : false,
    }),
    enabled: isAdmin,
  });
  const handleToggleTag = useCallback(
    (tag: string) => {
      const next = toggleCatalogTag(selectedCatalogTags(filters.tag), tag);
      onFiltersChange({ ...filters, tag: next, noTags: next ? undefined : filters.noTags });
    },
    [filters, onFiltersChange],
  );

  const apiQuery: AdminCatalogListQuery = useMemo(
    () => ({
      q: filters.q || undefined,
      system: filters.system || undefined,
      tag: filters.tag,
      noTags: filters.noTags,
      draft: filters.draft ? true : undefined,
      requestable: filters.notRequestable ? false : undefined,
      noOwners: filters.noOwners ? true : undefined,
      noDescription: filters.noDescription ? true : undefined,
      notApplied: filters.notApplied ? true : undefined,
      retired: filters.retired ? undefined : false,
      applicationId: filters.applicationId || undefined,
    }),
    [filters],
  );

  const prevPendingIdsRef = useRef<Set<number>>(new Set());
  const getCatalogItemKey = useCallback((item: AdminCatalogItem) => item.id, []);
  const applyWaitOptions = {
    isPending: (data: InfiniteData<AdminCatalogListResponse> | undefined) =>
      data?.pages.some((page) => page.items.some(isEntitlementApplyPending)) ?? false,
    ...ENTITLEMENT_APPLY_WAIT_LIMITS,
  };
  const applyRefetchInterval = useApplyWait(applyWaitOptions);
  const summaryRefetchInterval = useApplyWait(applyWaitOptions);

  const {
    query: catalogQuery,
    items,
    canLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) => adminCatalogQueryOptions(cursor ? { ...apiQuery, cursor } : apiQuery),
    getItemKey: getCatalogItemKey,
    enabled: canViewSection,
    refetchInterval: applyRefetchInterval,
  });

  const hasActiveFilters = Boolean(
    filters.q ||
      filters.system ||
      filters.tag?.length ||
      filters.noTags ||
      filters.draft ||
      filters.notRequestable ||
      filters.noOwners ||
      filters.noDescription ||
      filters.notApplied ||
      filters.retired ||
      filters.applicationId,
  );

  const summaryCatalog = useInfiniteList({
    getOptions: (cursor) => adminCatalogQueryOptions({ retired: false, cursor }),
    getItemKey: getCatalogItemKey,
    enabled: isAdmin && hasActiveFilters,
    refetchInterval: summaryRefetchInterval,
  });

  const systemsQuery = useQuery({
    ...systemsQueryOptions(),
    enabled: canViewSection,
  });
  const applications = useQuery({
    ...catalogApplicationsQueryOptions(),
    enabled: canViewSection,
  }).data?.items;

  const applyMutation = useMutation(applyEntitlementMutationOptions());
  const retireMutation = useMutation(retireEntitlementMutationOptions());
  const restoreMutation = useMutation(restoreEntitlementMutationOptions());
  const deleteMutation = useMutation(deleteEntitlementMutationOptions());
  const updateMutation = useMutation(updateEntitlementMutationOptions());

  const [selectedIds, setSelectedIds] = useState<ReadonlySet<number>>(new Set());
  const [bulkOpenDialog, setBulkOpenDialog] = useState(false);
  const [bulkRunning, setBulkRunning] = useState(false);
  const [bulkErrors, setBulkErrors] = useState<Record<number, string>>({});
  const [applyTaskIds, setApplyTaskIds] = useState<Record<number, number>>({});
  const [applyErrors, setApplyErrors] = useState<Record<number, ConnectorErrorReason | null>>({});
  const [dialog, setDialog] = useState<PendingDialogState | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [groupMode, setGroupMode] = useState<CatalogGroupMode>(() =>
    readStoredGroupMode(CATALOG_ADMIN_GROUP_MODE_STORAGE_KEY),
  );
  const handleGroupModeChange = useCallback((next: CatalogGroupMode) => {
    setGroupMode(next);
    writeStoredGroupMode(CATALOG_ADMIN_GROUP_MODE_STORAGE_KEY, next);
  }, []);

  const systems = systemsQuery.data?.items ?? [];

  // An administrator selects any current access item, also to link it to an application;
  // opening for requests applies to the closed items among them.
  const selectableItems = useMemo(
    () => (isAdmin ? items.filter((item) => !item.retired) : []),
    [isAdmin, items],
  );
  const selectedItems = useMemo(
    () => selectableItems.filter((item) => selectedIds.has(item.id)),
    [selectableItems, selectedIds],
  );
  const closedItems = selectedItems.filter((item) => !item.isRequestable);
  const withoutOwners = closedItems.filter((item) => item.owners.length === 0);
  const [assignTarget, setAssignTarget] = useState<{
    ids: number[];
    currentApplicationId?: string;
  } | null>(null);
  const allSelected = selectableItems.length > 0 && selectedItems.length === selectableItems.length;

  useEffect(() => {
    const nextPending = new Set<number>();
    let becameApplied = false;
    for (const item of items) {
      if (!item.retired && isApplyPending(item.applyState)) {
        nextPending.add(item.id);
      } else if (
        prevPendingIdsRef.current.has(item.id) &&
        !item.retired &&
        item.applyState === "applied" &&
        !applyTaskIds[item.id]
      ) {
        becameApplied = true;
      }
    }
    prevPendingIdsRef.current = nextPending;
    if (becameApplied) {
      toast.showSuccess(t("catalogAdmin.toast.applied"));
    }
  }, [applyTaskIds, items, t, toast]);

  const quickFilter = QUICK_FILTER_KEYS.find((key) => filters[key]) ?? "all";

  const handleQuickFilterChange = (next: QuickFilterKey) => {
    onFiltersChange({
      ...filters,
      draft: next === "draft" ? true : undefined,
      notRequestable: next === "notRequestable" ? true : undefined,
      noOwners: next === "noOwners" ? true : undefined,
      noDescription: next === "noDescription" ? true : undefined,
      noTags: next === "noTags" ? true : undefined,
      tag: next === "noTags" ? undefined : filters.tag,
      notApplied: next === "notApplied" ? true : undefined,
    });
  };

  const handleResetFilters = () => {
    onFiltersChange({});
  };

  const systemFilter = systemFilterModel({
    systems,
    applications,
    selection: { system: filters.system, applicationId: filters.applicationId },
    filterLabel: t("catalog.systemFilterLabel"),
    allLabel: t("catalogAdmin.filterAllSystems"),
    t,
  });
  const selectSystem = ({ system, applicationId }: SystemSelection) => {
    onFiltersChange({ ...filters, system, applicationId });
  };
  const stateOptions: { value: QuickFilterKey; label: string }[] = [
    { value: "all", label: t("catalogAdmin.filterAll") },
    { value: "draft", label: t("catalogAdmin.filterDrafts") },
    { value: "notRequestable", label: t("catalogAdmin.filterNotRequestable") },
    { value: "noOwners", label: t("catalogAdmin.filterNoOwners") },
    { value: "noDescription", label: t("catalogAdmin.filterNoDescription") },
    { value: "noTags", label: t("catalogAdmin.filterNoTags") },
    { value: "notApplied", label: t("catalogAdmin.filterNotApplied") },
  ];
  const groupModeOptions: { value: CatalogGroupMode; label: string }[] = [
    { value: "app", label: t("catalogAdmin.groupByApp") },
    { value: "system", label: t("catalogAdmin.groupBySystem") },
  ];
  const activeFilterCount =
    Number(systemFilter.value !== "") +
    Number(selectedCatalogTags(filters.tag).length > 0) +
    Number(quickFilter !== "all") +
    Number(Boolean(filters.retired));

  const handleRetryApply = (item: AdminCatalogItem) => {
    setApplyErrors((prev) => ({ ...prev, [item.id]: null }));
    applyMutation.mutate(item.id, {
      onSuccess: (accepted) => {
        setApplyTaskIds((prev) => ({ ...prev, [item.id]: accepted.taskId }));
      },
      onError: (err) => {
        const code =
          err instanceof ApiError && err.reason ? (err.reason as ConnectorErrorReason) : "unknown";
        setApplyErrors((prev) => ({ ...prev, [item.id]: code }));
      },
    });
  };

  const openLifecycleDialog = async (
    kind: "retire" | "restore" | "delete",
    item: AdminCatalogItem,
  ) => {
    if (kind === "restore") {
      setDialog({
        kind,
        item,
        revision: item.revision,
        activeGrantsCount: 0,
        pendingItemsCount: 0,
      });
      return;
    }

    try {
      const detail = await queryClient.fetchQuery(adminEntitlementQueryOptions(item.id));
      const activeGrantsCount = detail.activeGrantsCount ?? 0;
      const pendingItemsCount = detail.pendingItemsCount ?? 0;
      setDialog({
        kind,
        item,
        revision: detail.revision,
        activeGrantsCount,
        pendingItemsCount,
        blocked: kind === "delete" && (activeGrantsCount > 0 || pendingItemsCount > 0),
      });
    } catch (err) {
      setDialog({
        kind,
        item,
        revision: item.revision,
        activeGrantsCount: 0,
        pendingItemsCount: 0,
        blocked: kind === "delete",
        error: kind === "delete" ? getErrorDisplay(err, locale).description : undefined,
      });
    }
  };

  const handleConfirmDialog = () => {
    if (!dialog) return;
    const { kind, item, revision } = dialog;
    if (kind === "retire") {
      retireMutation.mutate(
        { id: item.id, body: { revision } },
        {
          onSuccess: (res) => {
            setDialog(null);
            void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
            toast.showSuccess(t("catalogAdmin.toast.retired", { count: res.cancelledItems }));
          },
          onError: (err) => {
            setDialog((prev) =>
              prev ? { ...prev, error: getErrorDisplay(err, locale).description } : null,
            );
          },
        },
      );
      return;
    }

    if (kind === "restore") {
      restoreMutation.mutate(
        { id: item.id, body: { revision } },
        {
          onSuccess: () => {
            setDialog(null);
            void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
            toast.showSuccess(t("catalogAdmin.toast.restored", { name: item.name }));
          },
          onError: (err) => {
            setDialog((prev) =>
              prev ? { ...prev, error: getErrorDisplay(err, locale).description } : null,
            );
          },
        },
      );
      return;
    }

    if (dialog.blocked || dialog.activeGrantsCount > 0 || dialog.pendingItemsCount > 0) {
      return;
    }

    deleteMutation.mutate(item.id, {
      onSuccess: () => {
        setDialog(null);
        void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
        toast.showSuccess(t("catalogAdmin.toast.deleted", { name: item.name }));
      },
      onError: (err) => {
        const message = getErrorDisplay(err, locale).description;
        setDialog((prev) => (prev ? { ...prev, error: message } : null));
      },
    });
  };

  const toggleSelected = (id: number, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const closeBulkDialog = () => {
    setBulkOpenDialog(false);
    setBulkErrors({});
  };

  const handleBulkOpen = async () => {
    setBulkRunning(true);
    setBulkErrors({});
    const result = await openItemsForRequests(closedItems, (item) =>
      updateMutation.mutateAsync({
        id: item.id,
        body: { isRequestable: true, revision: item.revision },
      }),
    );
    setBulkRunning(false);
    void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
    if (result.opened.length > 0) {
      toast.showSuccess(t("catalogAdmin.bulk.toastDone", { count: result.opened.length }));
    }
    setSelectedIds(new Set(result.failed.map((failure) => failure.id)));
    if (result.failed.length === 0) {
      closeBulkDialog();
      return;
    }
    setBulkErrors(
      Object.fromEntries(
        result.failed.map((failure) => [
          failure.id,
          getErrorDisplay(failure.error, locale).description,
        ]),
      ),
    );
  };

  const readyCount = summaryCatalog.items.filter(
    (item) =>
      !item.retired &&
      !applyTaskIds[item.id] &&
      (item.applyState === "applied" ||
        item.applyState === "imported" ||
        item.applyState === "not_needed"),
  ).length;
  const pendingCount = summaryCatalog.items.filter(
    (i) => !i.retired && (isApplyPending(i.applyState) || Boolean(applyTaskIds[i.id])),
  ).length;
  const failedCount = summaryCatalog.items.filter(
    (i) => !i.retired && i.applyState === "failed" && !applyTaskIds[i.id],
  ).length;

  const shouldGroup = items.length >= CATALOG_GROUP_THRESHOLD;
  const groupedItems = useMemo(() => {
    if (!shouldGroup) return [];
    return groupCatalogRows(items, (item) => item, { mode: groupMode });
  }, [shouldGroup, items, groupMode]);
  const rowHeaders = useMemo(() => {
    const kinds = new Map<number, CatalogRowHeader>();
    const applicationsByRow = new Map<number, string>();
    for (const group of groupedItems) {
      for (const item of group.rows) {
        kinds.set(item.id, group.groupKind);
        if (group.application) applicationsByRow.set(item.id, group.application.id);
      }
    }
    return { kinds, applicationsByRow };
  }, [groupedItems]);

  const columns = useMemo(() => {
    const baseCols = [
      ...(isAdmin
        ? [
            columnHelper.display({
              id: "select",
              header: () => null,
              cell: () => null,
            }),
          ]
        : []),
      columnHelper.display({
        id: "resource",
        header: () => t("catalogAdmin.colResource"),
        cell: ({ row }) => {
          const item = row.original;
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
                <CatalogItemSummary
                  item={item}
                  header={rowHeaders.kinds.get(item.id) ?? "none"}
                  groupApplicationId={rowHeaders.applicationsByRow.get(item.id)}
                  selectedTags={selectedCatalogTags(filters.tag)}
                  onToggleTag={handleToggleTag}
                  className="cell-cut catalog-admin-cut catalog-admin-name flex-1 min-w-0 gap-ui-4"
                  subtitleClassName="sm mu mono whitespace-normal wrap-anywhere"
                  badges={
                    !item.isRequestable ? <Tag>{t("common.notRequestableTag")}</Tag> : undefined
                  }
                >
                  <span
                    className="sm mu mono whitespace-normal wrap-anywhere catalog-admin-ext-line"
                    title={item.externalObject}
                  >
                    {item.externalObject}
                  </span>
                  <TableMeta
                    med={[
                      t(
                        item.approvalClass === "privileged"
                          ? "common.privileged"
                          : "common.standard",
                      ),
                      formatTermSummary(item.term, locale, t),
                      item.owners.length === 0
                        ? t("common.noOwnersShort")
                        : selectPlural(item.owners.length, locale, {
                            one: t("common.ownersOne", { count: item.owners.length }),
                            few: t("common.ownersFew", { count: item.owners.length }),
                            other: t("common.ownersOther", { count: item.owners.length }),
                          }),
                    ]}
                  />
                </CatalogItemSummary>
              </div>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "externalObject",
        header: () => t("catalogAdmin.colExternalObject"),
        cell: ({ row }) => (
          <div className="cell-cut catalog-admin-cut">
            <span
              className="mono whitespace-normal wrap-anywhere"
              title={row.original.externalObject}
            >
              {row.original.externalObject}
            </span>
          </div>
        ),
      }),
      columnHelper.display({
        id: "classDuration",
        header: () => t("catalogAdmin.colClassDuration"),
        cell: ({ row }) => {
          const item = row.original;
          return (
            <div className="col gap-ui-4">
              <div>
                <ApprovalClassBadge approvalClass={item.approvalClass} t={t} />
              </div>
              <span className="sm mu">{formatTermSummary(item.term, locale, t)}</span>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "owners",
        header: () => t("catalogAdmin.colOwners"),
        cell: ({ row }) => {
          const owners = row.original.owners;
          if (owners.length === 0) {
            return <Tag tone="warn">{t("catalogAdmin.noOwnersBadge")}</Tag>;
          }
          return (
            <OwnerNames owners={owners} resourceId={row.original.id} viewer={{ me, settings }} />
          );
        },
      }),
      columnHelper.display({
        id: "reconciliation",
        header: () => t("catalogAdmin.colReconciliation"),
        cell: ({ row }) => {
          const item = row.original;
          return (
            <div className="col">
              <span>{getModeLabel(item.reconcileMode, t)}</span>
              {item.effectiveMode !== item.reconcileMode ? (
                <span className="sm mu">
                  {t("catalogAdmin.effectiveMode", { mode: getModeLabel(item.effectiveMode, t) })}
                </span>
              ) : null}
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "state",
        header: () => t("catalogAdmin.colState"),
        cell: ({ row }) => {
          const item = row.original;
          // The dated label is wider than the column, so the date moves under it.
          if (item.retired && item.retiredAt) {
            return (
              <div className="col gap-ui-4">
                <StatusBadge
                  label={t("catalogAdmin.state.retiredNoDate")}
                  tone="muted"
                  shape="circle"
                />
                <span className="sm mu">{formatDate(item.retiredAt, locale, "shortMonth")}</span>
              </div>
            );
          }
          const isPolling = Boolean(applyTaskIds[item.id]);
          const pollError = applyErrors[item.id];
          if (isPolling && item.applyState !== "retrying") {
            return renderEntitlementState(
              { ...item, applyState: "pending", lastApplyError: undefined },
              locale,
              t,
            );
          }
          if (pollError && item.applyState === "failed") {
            return renderEntitlementState(
              { ...item, applyState: "failed", lastApplyError: pollError },
              locale,
              t,
            );
          }
          return renderEntitlementState(item, locale, t);
        },
      }),
    ];

    if (isAdmin) {
      baseCols.push(
        columnHelper.display({
          id: "actions",
          header: () => t("catalogAdmin.colActions"),
          cell: ({ row }) => {
            const item = row.original;
            const isPolling = Boolean(applyTaskIds[item.id]);
            const menuItems: PopoverMenuItem[] = [];

            if (item.applyState === "failed" && !item.retired) {
              menuItems.push({
                id: "edit",
                label: t("catalogAdmin.actionEdit"),
                onSelect: () => {
                  void navigate({ to: `/admin/catalog/${item.id}` as "/" });
                },
              });
            }

            menuItems.push({
              id: "card",
              label: t("catalogAdmin.actionOpenCard"),
              onSelect: () => {
                void navigate({ to: `/catalog/${item.id}` as "/" });
              },
            });

            if (item.retired) {
              menuItems.push({
                id: "edit",
                label: t("catalogAdmin.actionEdit"),
                onSelect: () => {
                  void navigate({ to: `/admin/catalog/${item.id}` as "/" });
                },
              });
            } else {
              menuItems.push({
                id: "retire",
                label: t("catalogAdmin.actionRetire"),
                onSelect: () => {
                  void openLifecycleDialog("retire", item);
                },
              });
            }

            if (!item.retired) {
              menuItems.push({
                id: "assignApplication",
                label: t("applications.actionAssign"),
                onSelect: () =>
                  setAssignTarget({ ids: [item.id], currentApplicationId: item.application?.id }),
              });
            }

            menuItems.push({
              id: "delete",
              label: t("catalogAdmin.actionDelete"),
              danger: true,
              onSelect: () => {
                void openLifecycleDialog("delete", item);
              },
            });

            return (
              <span>
                {item.applyState === "failed" && !item.retired ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    busy={isPolling}
                    busyLabel={t("common.sending")}
                    onClick={() => handleRetryApply(item)}
                  >
                    {t("common.retry")}
                  </Button>
                ) : item.retired ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void openLifecycleDialog("restore", item)}
                  >
                    {t("catalogAdmin.actionRestore")}
                  </Button>
                ) : (
                  <Link to={`/admin/catalog/${item.id}` as "/"} className="btn s">
                    {t("catalogAdmin.actionEdit")}
                  </Link>
                )}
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
    applyErrors,
    applyTaskIds,
    filters.tag,
    handleToggleTag,
    isAdmin,
    locale,
    me,
    navigate,
    rowHeaders,
    settings,
    t,
  ]);

  const table = useTable({
    features: catalogTableFeatures,
    columns,
    data: items,
  });

  const renderSelectHeader = () =>
    selectableItems.length > 0 ? (
      <TableCheckbox
        ariaLabel={t("catalogAdmin.bulk.selectAllAria")}
        checked={allSelected}
        indeterminate={selectedItems.length > 0 && !allSelected}
        onCheckedChange={(checked) =>
          setSelectedIds(checked ? new Set(selectableItems.map((item) => item.id)) : new Set())
        }
      />
    ) : null;

  const renderSelectCell = (item: AdminCatalogItem) => {
    if (item.retired) return null;
    return (
      <TableCheckbox
        ariaLabel={t("catalogAdmin.bulk.selectRowAria", { name: item.name })}
        checked={selectedIds.has(item.id)}
        onCheckedChange={(checked) => toggleSelected(item.id, checked)}
      />
    );
  };

  const isDialogBusy =
    retireMutation.isPending || restoreMutation.isPending || deleteMutation.isPending;

  const tableRows = table.getCoreRowModel().rows;

  const groupedRows = useMemo(() => {
    if (!shouldGroup) return [];
    const rowById = new Map(tableRows.map((row) => [row.original.id, row]));
    return groupedItems.map((group) => ({
      ...group,
      rows: group.rows.flatMap((item) => {
        const row = rowById.get(item.id);
        return row ? [row] : [];
      }),
    }));
  }, [shouldGroup, tableRows, groupedItems]);

  const columnLabels: Record<string, string | undefined> = {
    externalObject: t("catalogAdmin.colExternalObject"),
    classDuration: t("catalogAdmin.colClassDuration"),
    owners: t("catalogAdmin.colOwners"),
    requestable: t("catalogAdmin.colRequestable"),
    reconciliation: t("catalogAdmin.colReconciliation"),
    state: t("catalogAdmin.colState"),
  };

  if (me && !canViewSection) {
    return <NoAccessState requiredAccess="owner_or_admin" />;
  }

  if (catalogQuery.error instanceof ApiError && catalogQuery.error.is("forbidden")) {
    return (
      <NoAccessState
        requiredAccess="owner_or_admin"
        description={getErrorDisplay(catalogQuery.error, locale).description}
      />
    );
  }

  return (
    <div className="stack">
      <PageHead
        title={isAdmin ? t("catalogAdmin.title") : t("catalogAdmin.ownerTitle")}
        lead={!isAdmin ? t("catalogAdmin.ownerLead") : undefined}
        tabs={tabs}
        summary={
          meQuery.isLoading || (isAdmin && summaryCatalog.query.isLoading)
            ? { state: "loading", label: t("catalogAdmin.summaryUnit") }
            : !isAdmin || summaryCatalog.query.isError || summaryCatalog.items.length === 0
              ? { state: "unavailable", label: t("catalogAdmin.summaryUnit") }
              : {
                  state: "ready",
                  label: t("catalogAdmin.summaryUnit"),
                  figure: formatCountWithMore(
                    summaryCatalog.items.length,
                    summaryCatalog.canLoadMore,
                    t,
                  ),
                  unit: t("catalogAdmin.summaryUnit"),
                  tone: failedCount > 0 ? "err" : "default",
                  segments: summaryCatalog.canLoadMore
                    ? undefined
                    : [
                        { tone: "ink", value: readyCount, label: t("catalogAdmin.summaryReady") },
                        {
                          tone: "now",
                          value: pendingCount,
                          label: t("catalogAdmin.summaryPending"),
                        },
                        { tone: "err", value: failedCount, label: t("catalogAdmin.summaryFailed") },
                      ],
                }
        }
        actions={
          isAdmin ? (
            <>
              <Link to={"/admin/import" as "/"} className="btn s">
                {t("catalogAdmin.importGroups")}
              </Link>
              <Link to={"/admin/catalog/new" as "/"} className="btn p">
                {t("catalogAdmin.newResource")}
              </Link>
            </>
          ) : undefined
        }
      />

      <ModeListState query={catalogQuery} />

      {Object.entries(applyTaskIds).map(([idStr, taskId]) => (
        <ApplyTaskPoller
          key={`${idStr}-${taskId}`}
          entitlementId={Number(idStr)}
          taskId={taskId}
          onDone={(id) => {
            setApplyTaskIds((prev) => {
              const next = { ...prev };
              delete next[id];
              return next;
            });
            toast.showSuccess(t("catalogAdmin.toast.applied"));
          }}
          onFailed={(id, errorCode) => {
            setApplyTaskIds((prev) => {
              const next = { ...prev };
              delete next[id];
              return next;
            });
            setApplyErrors((prev) => ({ ...prev, [id]: errorCode }));
          }}
        />
      ))}

      <Panel>
        <PanelHeader tools>
          <div className="fld c fld-filter tb-q">
            <SearchIcon />
            <input
              type="search"
              value={filters.q ?? ""}
              aria-label={t("catalogAdmin.searchAria")}
              placeholder={t("catalogAdmin.searchPlaceholder")}
              onChange={(e) =>
                onFiltersChange({ ...filters, q: e.target.value || undefined }, true)
              }
            />
          </div>
          {systemFilter.shown ? (
            <SystemFilterSelect
              model={systemFilter}
              label={t("catalog.systemFilterLabel")}
              onSelect={selectSystem}
              className="tb-1"
            />
          ) : null}
          <FilterSelect
            label={t("catalogAdmin.colState")}
            options={stateOptions}
            value={quickFilter}
            onValueChange={handleQuickFilterChange}
            active={quickFilter !== "all"}
            className="tb-wide"
          />
          {hasActiveFilters ? (
            <Button
              variant="tertiary"
              size="sm"
              className="tb-x"
              aria-label={t("common.resetFilters")}
              onClick={handleResetFilters}
            >
              {t("common.reset")}
            </Button>
          ) : null}
          <FiltersButton
            label={t("common.filters")}
            activeCount={activeFilterCount}
            tiers={["wide", "compact", "mobile"]}
            onClick={() => setFiltersOpen(true)}
          />
          <span className="sp" />
          <FilterSelect
            ariaLabel={t("catalogAdmin.groupBy")}
            icon={<GroupIcon size={16} />}
            options={groupModeOptions}
            value={groupMode}
            onValueChange={handleGroupModeChange}
            className="tb-wide"
          />
        </PanelHeader>

        <FiltersDrawer
          open={filtersOpen}
          onOpenChange={setFiltersOpen}
          title={t("common.filters")}
          closeLabel={t("common.close")}
          applyLabel={t("common.showCount", {
            count: formatCountWithMore(items.length, canLoadMore, t),
          })}
          resetLabel={t("common.resetFilters")}
          onReset={handleResetFilters}
          canReset={hasActiveFilters}
        >
          {systemFilter.shown ? (
            <SystemFilterField
              id="catalog-admin-drawer-system"
              model={systemFilter}
              label={t("catalog.systemFilterLabel")}
              onSelect={selectSystem}
            />
          ) : null}
          <SelectField
            id="catalog-admin-drawer-state"
            label={t("catalogAdmin.colState")}
            options={stateOptions}
            value={quickFilter}
            onValueChange={handleQuickFilterChange}
          />
          <CatalogTagFieldset
            idPrefix="catalog-admin-drawer-tag"
            options={tagsQuery.data?.items}
            selected={selectedCatalogTags(filters.tag)}
            onToggle={handleToggleTag}
          />
          <Checkbox
            id="catalog-admin-show-retired"
            label={t("catalogAdmin.filterShowRetired")}
            checked={Boolean(filters.retired)}
            onCheckedChange={(checked) =>
              onFiltersChange({ ...filters, retired: checked ? true : undefined })
            }
          />
          <div className="col gap-ui-4">
            <span className="lab">{t("catalogAdmin.groupBy")}</span>
            <PillGroup
              label={t("catalogAdmin.groupBy")}
              options={groupModeOptions}
              value={groupMode}
              onValueChange={handleGroupModeChange}
            />
          </div>
        </FiltersDrawer>

        <PanelBody>
          {catalogQuery.isLoading ? (
            <SkeletonRows rows={4} />
          ) : catalogQuery.isError && !catalogQuery.data ? null : items.length === 0 &&
            hasActiveFilters ? (
            <EmptyState
              art="search"
              title={t("kit.state.searchTitle")}
              description={t("kit.state.searchBody")}
              action={
                <Button variant="secondary" size="sm" onClick={handleResetFilters}>
                  {t("common.resetFilters")}
                </Button>
              }
            />
          ) : items.length === 0 ? (
            <EmptyState
              art="empty"
              title={isAdmin ? t("catalogAdmin.emptyTitle") : t("catalogAdmin.ownerEmptyTitle")}
              description={isAdmin ? t("catalogAdmin.emptyBody") : t("catalogAdmin.ownerEmptyBody")}
              action={
                isAdmin ? (
                  <div className="acts">
                    <Link to={"/admin/catalog/new" as "/"} className="btn p">
                      {t("catalogAdmin.newResource")}
                    </Link>
                    <Link to={"/admin/import" as "/"} className="btn s">
                      {t("catalogAdmin.importGroups")}
                    </Link>
                  </div>
                ) : undefined
              }
            />
          ) : (
            <div className="tbl-scroll">
              <table className="tbl tbl-catalog-admin">
                <thead>
                  {table.getHeaderGroups().map((headerGroup) => (
                    <tr key={headerGroup.id}>
                      {headerGroup.headers.map((header) => (
                        <th key={header.id} className={getHeaderClass(header.column.id)}>
                          {header.isPlaceholder ? null : header.column.id === "select" ? (
                            renderSelectHeader()
                          ) : (
                            <table.FlexRender header={header} />
                          )}
                        </th>
                      ))}
                    </tr>
                  ))}
                </thead>
                <tbody>
                  {shouldGroup
                    ? groupedRows.map((group, gIdx) => (
                        <Fragment key={group.key}>
                          <tr className="grp-row catalog-grp-row">
                            <td colSpan={columns.length}>
                              <GroupHeader
                                title={group.title}
                                count={group.rows.length}
                                first={gIdx === 0}
                              />
                            </td>
                          </tr>
                          {group.rows.map((row) => (
                            <tr key={row.id}>
                              {row.getAllCells().map((cell) => (
                                <td
                                  key={cell.id}
                                  className={getCellClass(cell.column.id)}
                                  data-label={columnLabels[cell.column.id]}
                                >
                                  {cell.column.id === "select" ? (
                                    renderSelectCell(row.original)
                                  ) : (
                                    <table.FlexRender cell={cell} />
                                  )}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </Fragment>
                      ))
                    : tableRows.map((row) => (
                        <tr key={row.id}>
                          {row.getAllCells().map((cell) => (
                            <td
                              key={cell.id}
                              className={getCellClass(cell.column.id)}
                              data-label={columnLabels[cell.column.id]}
                            >
                              {cell.column.id === "select" ? (
                                renderSelectCell(row.original)
                              ) : (
                                <table.FlexRender cell={cell} />
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                </tbody>
              </table>
            </div>
          )}
        </PanelBody>

        {items.length > 0 || canLoadMore ? (
          <PanelFooter
            count={t("catalogAdmin.footerCount", {
              count: formatCountWithMore(items.length, canLoadMore, t),
            })}
            note={
              catalogQuery.isFetchNextPageError ? (
                <span className="err-tx">
                  {getErrorDisplay(catalogQuery.error, locale).description}
                </span>
              ) : (
                t("catalogAdmin.footerNote")
              )
            }
            actions={
              canLoadMore ? (
                <ShowMoreButton
                  hasMore={canLoadMore}
                  isFetchingNextPage={catalogQuery.isFetchingNextPage}
                  isFetchNextPageError={catalogQuery.isFetchNextPageError}
                  onLoadMore={() => void catalogQuery.fetchNextPage()}
                />
              ) : undefined
            }
          />
        ) : null}
      </Panel>

      {selectedItems.length > 0 ? (
        <section className="over bar" aria-label={t("catalogAdmin.bulk.barAria")}>
          <span className="b flex-1 min-w-0">
            {t("catalogAdmin.bulk.selected", { count: selectedItems.length })}
          </span>
          <div className="acts">
            <Button
              type="button"
              variant="tertiary"
              size="sm"
              onClick={() => setSelectedIds(new Set())}
            >
              {t("catalogAdmin.bulk.clear")}
            </Button>
            {closedItems.length > 0 ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={() => setBulkOpenDialog(true)}
              >
                {t("catalogAdmin.bulk.open", { count: closedItems.length })}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setAssignTarget({ ids: selectedItems.map((item) => item.id) })}
            >
              {t("applications.actionAssign")}
            </Button>
          </div>
        </section>
      ) : null}

      <AssignApplicationDialog
        entitlementIds={assignTarget?.ids ?? []}
        currentApplicationId={assignTarget?.currentApplicationId}
        onClose={() => setAssignTarget(null)}
      />

      <ConfirmDialog
        open={bulkOpenDialog}
        onOpenChange={(open) => {
          if (!open && !bulkRunning) closeBulkDialog();
        }}
        title={t("catalogAdmin.bulk.title", { count: closedItems.length })}
        description={t("catalogAdmin.bulk.body")}
        confirmLabel={t("catalogAdmin.bulk.confirm")}
        cancelLabel={t("common.back")}
        busy={bulkRunning}
        busyLabel={t("common.sending")}
        onConfirm={() => void handleBulkOpen()}
      >
        <div className="col gap-2">
          {withoutOwners.length > 0 ? (
            <>
              <span className="sm mu">
                {t("catalogAdmin.bulk.noOwners", { count: withoutOwners.length })}
              </span>
              <ul className="dialog-names sm">
                {withoutOwners.map((item) => (
                  <li key={item.id}>{item.name}</li>
                ))}
              </ul>
            </>
          ) : null}
          {Object.keys(bulkErrors).length > 0 ? (
            <div className="col gap-ui-4" role="alert">
              <span className="b">
                {t("catalogAdmin.bulk.partialFailure", { count: Object.keys(bulkErrors).length })}
              </span>
              {closedItems
                .filter((item) => bulkErrors[item.id] !== undefined)
                .map((item) => (
                  <span key={item.id} className="sm st err">
                    {item.name}: {bulkErrors[item.id]}
                  </span>
                ))}
            </div>
          ) : null}
        </div>
      </ConfirmDialog>

      {dialog ? (
        dialog.kind === "delete" &&
        (dialog.blocked || dialog.activeGrantsCount > 0 || dialog.pendingItemsCount > 0) ? (
          <InfoDialog
            open
            onOpenChange={(open) => {
              if (!open) setDialog(null);
            }}
            title={t("catalogAdmin.dialog.deleteTitle", { name: dialog.item.name })}
            description={t("catalogAdmin.form.deletionBlocked")}
            error={dialog.error}
            closeLabel={t("common.back")}
          />
        ) : (
          <ConfirmDialog
            open
            onOpenChange={(open) => {
              if (!open && !isDialogBusy) setDialog(null);
            }}
            title={
              dialog.kind === "retire"
                ? t("catalogAdmin.dialog.retireTitle", { name: dialog.item.name })
                : dialog.kind === "restore"
                  ? t("catalogAdmin.dialog.restoreTitle", { name: dialog.item.name })
                  : t("catalogAdmin.dialog.deleteTitle", { name: dialog.item.name })
            }
            description={
              dialog.kind === "retire"
                ? t("catalogAdmin.dialog.retireBody", {
                    pending: dialog.pendingItemsCount,
                    active: dialog.activeGrantsCount,
                  })
                : dialog.kind === "restore"
                  ? t("catalogAdmin.dialog.restoreBody")
                  : t("catalogAdmin.dialog.deleteBody")
            }
            confirmLabel={
              dialog.kind === "retire"
                ? t("catalogAdmin.dialog.retireConfirm")
                : dialog.kind === "restore"
                  ? t("catalogAdmin.dialog.restoreConfirm")
                  : t("catalogAdmin.dialog.deleteConfirm")
            }
            cancelLabel={dialog.kind === "restore" ? t("common.back") : t("common.keep")}
            intent={dialog.kind === "restore" ? "default" : "destructive"}
            busy={isDialogBusy}
            busyLabel={t("common.sending")}
            error={dialog.error}
            onConfirm={handleConfirmDialog}
          />
        )
      ) : null}
    </div>
  );
}
