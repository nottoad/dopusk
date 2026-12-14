import type { CatalogBundle, CatalogItem } from "@dopusk/contract";
import { formatUnitDays, formatUtcDate, selectPlural } from "@dopusk/i18n";
import {
  Button,
  Checkbox,
  EmptyState,
  FilterSelect,
  FiltersButton,
  FiltersDrawer,
  GroupHeader,
  GroupIcon,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PillGroup,
  SearchIcon,
  SkeletonRows,
  StatusBadge,
  SystemMark,
  Tag,
  XIcon,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  canRequestForOthers,
  catalogApplicationsQueryOptions,
  catalogListQueryOptions,
  catalogTagsQueryOptions,
  effectiveSettingsQueryOptions,
  meQueryOptions,
  myServiceIdentitiesQueryOptions,
  personDetailQueryOptions,
  systemsQueryOptions,
} from "../../services";
import { type SystemSelection, systemFilterModel } from "../applications/applicationOptions";
import { CatalogBundlesSection } from "../bundles/CatalogBundlesSection";
import { OwnerNames } from "../lists/OwnerNames";
import { formatCountWithMore, ShowMoreButton } from "../lists/ShowMoreButton";
import { useInfiniteList } from "../lists/useInfiniteList";
import { isExpiringSoon } from "../my-access/grantDates";
import { allowedRequestLevels } from "../request-form/accessLevel";
import { BundleRequestDialog } from "../request-form/BundleRequestDialog";
import { BlockErrorState, LostConnectionBanner } from "../shell/StateScreens";
import { CartPanel, resolveCartItemStatus } from "./CartPanel";
import {
  CatalogItemSummary,
  type CatalogRowHeader,
  formatCatalogLocation,
} from "./CatalogItemSummary";
import { CatalogTagFieldset, CatalogTagFilter } from "./CatalogTagChips";
import { CoverageBadge } from "./CoverageBadge";
import { selectedCatalogTags, toggleCatalogTag } from "./catalogTags";
import { catalogItemToDraftItem, type DraftPerson, useRequestDraft } from "./draftStore";
import {
  CATALOG_GROUP_MODE_STORAGE_KEY,
  CATALOG_GROUP_THRESHOLD,
  type CatalogGroupMode,
  groupCatalogRows,
  readStoredGroupMode,
  writeStoredGroupMode,
} from "./grouping";
import { SystemFilterField, SystemFilterSelect } from "./SystemFilter";
import { useDraftReconcile } from "./useDraftReconcile";

export interface CatalogViewSearchState {
  q?: string;
  system?: string;
  tag?: string | string[];
  applicationId?: string;
  hideOwned?: boolean;
  for?: number;
  panel?: "cart";
  items?: number[];
}

interface CatalogPickerProps {
  selectedIds: ReadonlySet<number>;
  onToggleItem: (item: CatalogItem) => void;
}

export interface CatalogViewProps {
  search?: CatalogViewSearchState;
  onUpdateSearch?: (
    updater: (prev: CatalogViewSearchState) => CatalogViewSearchState,
    options?: { replace?: boolean },
  ) => void;
  onNavigateStep2?: () => void;
  picker?: CatalogPickerProps;
  tabs?: ReactNode;
}

const catalogTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof catalogTableFeatures, CatalogItem>();

function getCatalogCellClass(columnId: string): string | undefined {
  if (columnId === "anchor") return "tbl-anchor";
  if (columnId === "access") return "col-main";
  if (columnId === "owners") return "catalog-owners";
  if (columnId === "actions") return "act col-fit";
  return undefined;
}

function getCatalogColClass(columnId: string): string | undefined {
  switch (columnId) {
    case "anchor":
      return "tbl-anchor";
    case "owners":
      return "catalog-owners";
    case "access":
      return "col-main";
    case "actions":
      return "act col-fit";
    default:
      return undefined;
  }
}

export function CatalogView({
  search: controlledSearch,
  onUpdateSearch: controlledUpdateSearch,
  onNavigateStep2,
  picker,
  tabs,
}: CatalogViewProps) {
  const { t, locale } = useI18n();
  const meQuery = useQuery(meQueryOptions());
  const settingsQuery = useQuery(effectiveSettingsQueryOptions());
  const systemsQuery = useQuery(systemsQueryOptions());

  const [pickerSearch, setPickerSearch] = useState<CatalogViewSearchState>({});
  const search = picker ? pickerSearch : (controlledSearch ?? {});
  const onUpdateSearch = useCallback(
    (
      updater: (prev: CatalogViewSearchState) => CatalogViewSearchState,
      options?: { replace?: boolean },
    ) => {
      if (picker || !controlledUpdateSearch) {
        setPickerSearch(updater);
      } else {
        controlledUpdateSearch(updater, options);
      }
    },
    [picker, controlledUpdateSearch],
  );

  const me = meQuery.data;
  const userId = me?.person.id;
  const effectiveSettings = settingsQuery.data;
  const requestForOthers = canRequestForOthers(effectiveSettings, me);
  const myServiceIdentitiesQuery = useQuery({
    ...myServiceIdentitiesQueryOptions(),
    enabled: Boolean(me) && !picker,
  });
  const myActiveServiceIdentities = useMemo(
    () => (myServiceIdentitiesQuery.data?.items ?? []).filter((item) => item.status === "active"),
    [myServiceIdentitiesQuery.data],
  );
  const ownServiceIdentityIds = useMemo(
    () => new Set(myActiveServiceIdentities.map((item) => item.id)),
    [myActiveServiceIdentities],
  );
  const hasOwnServiceIdentities = myActiveServiceIdentities.length > 0;
  const canRequestForTarget = useCallback(
    (targetId: number | undefined) =>
      requestForOthers || (targetId !== undefined && ownServiceIdentityIds.has(targetId)),
    [ownServiceIdentityIds, requestForOthers],
  );
  const systems = systemsQuery.data?.items ?? [];
  const applications = useQuery(catalogApplicationsQueryOptions()).data?.items ?? [];
  const tagsQuery = useQuery(catalogTagsQueryOptions({ system: search.system }));
  const selectedTags = selectedCatalogTags(search.tag);
  const handleToggleTag = (tag: string) => {
    onUpdateSearch((prev) => ({
      ...prev,
      tag: toggleCatalogTag(selectedCatalogTags(prev.tag), tag),
    }));
  };

  const { draft, updateDraft } = useRequestDraft(userId);
  const [draftUserId, setDraftUserId] = useState(userId);
  // The draft hook restores storage in an effect when the signed-in user changes.
  useEffect(() => {
    setDraftUserId(userId);
  }, [userId]);
  const [recipientResetNotice, setRecipientResetNotice] = useState(false);
  const [requestingBundle, setRequestingBundle] = useState<CatalogBundle | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [searchInput, setSearchInput] = useState(search.q ?? "");
  const [groupMode, setGroupMode] = useState<CatalogGroupMode>(() =>
    readStoredGroupMode(CATALOG_GROUP_MODE_STORAGE_KEY),
  );
  const handleGroupModeChange = useCallback((next: CatalogGroupMode) => {
    setGroupMode(next);
    writeStoredGroupMode(CATALOG_GROUP_MODE_STORAGE_KEY, next);
  }, []);

  useEffect(() => {
    setSearchInput(search.q ?? "");
  }, [search.q]);

  useEffect(() => {
    const trimmed = searchInput.trim();
    const currentQ = search.q ?? "";
    if (trimmed === currentQ) return;
    const timer = window.setTimeout(() => {
      onUpdateSearch(
        (prev) => ({
          ...prev,
          q: trimmed || undefined,
        }),
        { replace: true },
      );
    }, 200);
    return () => window.clearTimeout(timer);
  }, [searchInput, search.q, onUpdateSearch]);

  const urlForPersonQuery = useQuery({
    ...personDetailQueryOptions(search.for ?? 1),
    enabled: Boolean(!picker && search.for && canRequestForTarget(search.for)),
  });
  const lastSyncedForRef = useRef<number | undefined>(undefined);

  // Sync ?for=<id> entry from a person's page into draft when permitted.
  useEffect(() => {
    if (picker || !me || draftUserId !== me.person.id || !effectiveSettings) return;
    if (!requestForOthers && myServiceIdentitiesQuery.isLoading) return;

    const canKeepCurrentRecipient =
      draft.recipient !== null && canRequestForTarget(draft.recipient.id);

    if (!requestForOthers && !hasOwnServiceIdentities) {
      if (draft.recipientMode === "other" || draft.recipient !== null) {
        setRecipientResetNotice(true);
        updateDraft((prev) => ({
          ...prev,
          recipientMode: "me",
          recipient: null,
        }));
      }
      if (search.for !== undefined) {
        onUpdateSearch((prev) => ({ ...prev, for: undefined }), { replace: true });
      }
      lastSyncedForRef.current = undefined;
      return;
    }

    if (
      !requestForOthers &&
      draft.recipientMode === "other" &&
      draft.recipient &&
      !canKeepCurrentRecipient
    ) {
      setRecipientResetNotice(true);
      updateDraft((prev) => ({
        ...prev,
        recipientMode: "me",
        recipient: null,
      }));
    }

    if (search.for !== undefined && !canRequestForTarget(search.for)) {
      onUpdateSearch((prev) => ({ ...prev, for: undefined }), { replace: true });
      lastSyncedForRef.current = undefined;
      return;
    }

    if (search.for === undefined) {
      lastSyncedForRef.current = undefined;
      return;
    }

    if (lastSyncedForRef.current === search.for) {
      return;
    }

    if (urlForPersonQuery.data && urlForPersonQuery.data.person.id === search.for) {
      const target = urlForPersonQuery.data.person;
      lastSyncedForRef.current = search.for;
      if (target.id === me.person.id) {
        if (draft.recipientMode !== "me") {
          updateDraft((prev) => ({
            ...prev,
            recipientMode: "me",
          }));
        }
      } else if (draft.recipientMode !== "other" || draft.recipient?.id !== target.id) {
        updateDraft((prev) => ({
          ...prev,
          recipientMode: "other",
          recipient: {
            id: target.id,
            login: target.login,
            fullName: target.fullName,
            kind: target.kind,
            status: target.status,
            title: target.title,
            team: target.team,
          },
        }));
      }
    }
  }, [
    me,
    effectiveSettings,
    requestForOthers,
    hasOwnServiceIdentities,
    myServiceIdentitiesQuery.isLoading,
    canRequestForTarget,
    search.for,
    urlForPersonQuery.data,
    draftUserId,
    draft.recipientMode,
    draft.recipient,
    updateDraft,
    onUpdateSearch,
  ]);

  const activeRecipient =
    !picker &&
    draft.recipientMode === "other" &&
    draft.recipient &&
    canRequestForTarget(draft.recipient.id)
      ? draft.recipient
      : null;
  const activeRecipientId = activeRecipient?.id;
  const activeRecipientName = activeRecipient?.fullName ?? me?.person.fullName;

  const listQueryParams = useMemo(
    () => ({
      q: search.q || undefined,
      system: search.system || undefined,
      tag: search.tag,
      applicationId: search.applicationId,
      for: activeRecipientId,
    }),
    [search.q, search.system, search.tag, search.applicationId, activeRecipientId],
  );

  const hasServerFilters = Boolean(
    listQueryParams.q || listQueryParams.system || search.tag?.length || search.applicationId,
  );
  const getCatalogItemKey = useCallback((item: CatalogItem) => item.id, []);
  const {
    query: catalogQuery,
    items: rawItems,
    canLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) => catalogListQueryOptions({ ...listQueryParams, cursor }),
    getItemKey: getCatalogItemKey,
    loadAll: Boolean(search.hideOwned),
  });
  const summaryCatalog = useInfiniteList({
    getOptions: (cursor) => catalogListQueryOptions({ for: activeRecipientId, cursor }),
    getItemKey: getCatalogItemKey,
    enabled: hasServerFilters,
  });

  const requestAgainIds = search.items;
  const draftRecipientId = draft.recipientMode === "me" ? userId : activeRecipientId;
  const requestAgainRecipientReady =
    userId !== undefined &&
    draftUserId === userId &&
    settingsQuery.isSuccess &&
    (requestForOthers || !myServiceIdentitiesQuery.isLoading) &&
    (!(requestForOthers || hasOwnServiceIdentities) ||
      (draftRecipientId !== undefined &&
        (search.for === undefined || search.for === draftRecipientId)));
  const canReconcile =
    !picker && (requestAgainIds?.length ? requestAgainRecipientReady : draft.items.length > 0);

  const {
    catalogItemsById,
    catalogLoaded: catalogReconciledLoaded,
    catalogError,
    retryCatalog,
  } = useDraftReconcile(activeRecipientId, canReconcile);

  const filteredItems = useMemo(() => {
    const currentItems = catalogQuery.isPlaceholderData
      ? rawItems.map((item) => ({ ...item, covered: undefined }))
      : rawItems;
    if (!search.hideOwned) return currentItems;
    return currentItems.filter((item) => !item.mine && !item.covered);
  }, [rawItems, catalogQuery.isPlaceholderData, search.hideOwned]);

  const cartItemIdsSet = useMemo(
    () => new Set(draft.items.map((item) => item.entitlementId)),
    [draft.items],
  );

  const handleAddToCart = (item: CatalogItem) => {
    updateDraft((prev) => {
      if (prev.items.some((existing) => existing.entitlementId === item.id)) {
        return prev;
      }
      return {
        ...prev,
        items: [...prev.items, catalogItemToDraftItem(item)],
      };
    });
  };

  // "Request again" arrives as ?items=<ids>: the items the recipient can still request join the draft,
  // then step 1 opens.
  const requestAgainKey = requestAgainIds?.join(",");
  const handledRequestAgainRef = useRef<string | undefined>(undefined);
  // Step 1 must not move on with the draft as it was before the refill.
  const requestAgainPending =
    Boolean(requestAgainKey) && handledRequestAgainRef.current !== requestAgainKey;
  const requestAgainRecipientQuery = !settingsQuery.isSuccess
    ? settingsQuery
    : search.for !== undefined && canRequestForTarget(search.for)
      ? urlForPersonQuery
      : undefined;
  const requestAgainRecipientError =
    requestAgainPending &&
    !requestAgainRecipientReady &&
    requestAgainRecipientQuery?.isError === true;

  useEffect(() => {
    if (!requestAgainIds?.length) {
      handledRequestAgainRef.current = undefined;
      return;
    }
    // The list rows carry the recipient's granted and pending markers.
    if (!me || handledRequestAgainRef.current === requestAgainKey || !catalogReconciledLoaded) {
      return;
    }
    handledRequestAgainRef.current = requestAgainKey;
    const additions = [...new Set(requestAgainIds)]
      .flatMap((id) => catalogItemsById.get(id) ?? [])
      // Same condition as the Add button in the list row.
      .filter(
        (item) =>
          !item.mine &&
          item.pendingItemId === undefined &&
          allowedRequestLevels(item)?.length !== 0,
      );
    if (additions.length > 0) {
      updateDraft((prev) => ({
        ...prev,
        items: [
          ...prev.items,
          ...additions
            .filter((item) => !prev.items.some((existing) => existing.entitlementId === item.id))
            .map(catalogItemToDraftItem),
        ],
      }));
    }
    onUpdateSearch((prev) => ({ ...prev, panel: "cart", items: undefined }), {
      replace: true,
    });
  }, [
    me,
    requestAgainIds,
    requestAgainKey,
    catalogReconciledLoaded,
    catalogItemsById,
    updateDraft,
    onUpdateSearch,
  ]);

  const handleRemoveFromCart = (entitlementId: number) => {
    updateDraft((prev) => ({
      ...prev,
      items: prev.items.filter((item) => item.entitlementId !== entitlementId),
    }));
  };

  const handleChangeRecipientMode = (mode: "me" | "other") => {
    setRecipientResetNotice(false);
    updateDraft((prev) => ({
      ...prev,
      recipientMode: mode,
    }));
    if (mode === "me" && search.for !== undefined) {
      onUpdateSearch((prev) => ({ ...prev, for: undefined }), { replace: true });
    } else if (mode === "other" && draft.recipient && search.for !== draft.recipient.id) {
      onUpdateSearch((prev) => ({ ...prev, for: draft.recipient?.id }), { replace: true });
    }
  };

  const handleSelectRecipient = (person: DraftPerson) => {
    setRecipientResetNotice(false);
    updateDraft((prev) => ({
      ...prev,
      recipientMode: "other",
      recipient: person,
    }));
    onUpdateSearch((prev) => ({ ...prev, for: person.id }), { replace: true });
  };

  const handleClearRecipient = () => {
    setRecipientResetNotice(false);
    updateDraft((prev) => ({
      ...prev,
      recipient: null,
    }));
    if (search.for !== undefined) {
      onUpdateSearch((prev) => ({ ...prev, for: undefined }), { replace: true });
    }
  };

  const formatDurationCell = (item: CatalogItem): string => {
    if (item.term.perpetual && item.term.maxDays === undefined) {
      return t("common.noExpiry");
    }
    if (item.term.defaultDays !== undefined && item.term.maxDays !== undefined) {
      return t("catalog.durationDefaultMax", {
        defaultDays: formatUnitDays(item.term.defaultDays, locale),
        maxDays: formatUnitDays(item.term.maxDays, locale),
      });
    }
    if (item.term.maxDays !== undefined) {
      return t("catalog.durationMaxOnly", {
        maxDays: formatUnitDays(item.term.maxDays, locale),
      });
    }
    if (item.term.defaultDays !== undefined) {
      return formatUnitDays(item.term.defaultDays, locale);
    }
    return t("common.noExpiry");
  };

  const renderActionCell = (item: CatalogItem) => (
    <span>
      {cartItemIdsSet.has(item.id) ? (
        <Button
          variant="secondary"
          size="sm"
          className="catalog-cart-btn"
          aria-label={t("catalog.removeFromRequestAria", { resource: item.name })}
          onClick={() => handleRemoveFromCart(item.id)}
        >
          {t("catalog.inRequestBtn")} <XIcon />
        </Button>
      ) : item.pendingRequestId !== undefined && item.pendingItemId !== undefined ? (
        <Link to="/requests/$id" params={{ id: String(item.pendingRequestId) }} className="btn t">
          {t("catalog.openRequest")}
        </Link>
      ) : item.mine &&
        item.pendingItemId === undefined &&
        draft.recipientMode === "me" &&
        (search.for === undefined || search.for === me?.person.id) &&
        isExpiringSoon(item.mine, Date.now()) ? (
        <Link to="/access" search={{ extend: item.mine.grantId }} className="btn s">
          {t("common.extend")}
        </Link>
      ) : item.mine ||
        item.pendingItemId !== undefined ||
        allowedRequestLevels(item)?.length === 0 ? null : (
        <Button
          variant="secondary"
          size="sm"
          className="catalog-cart-btn"
          aria-label={t("catalog.addToRequestAria", { resource: item.name })}
          aria-describedby={item.covered ? `catalog-coverage-${item.id}` : undefined}
          onClick={() => handleAddToCart(item)}
        >
          {t("catalog.addBtn")}
        </Button>
      )}
    </span>
  );
  // FlexRender uses the cell function as a component type. Keep it stable to retain button focus.
  const renderActionCellRef = useRef(renderActionCell);
  renderActionCellRef.current = renderActionCell;
  const actionColumn = useMemo(
    () =>
      columnHelper.display({
        id: "actions",
        header: () => t("catalog.colActions"),
        cell: ({ row }) => renderActionCellRef.current(row.original),
      }),
    [t],
  );

  const shouldGroup = filteredItems.length >= CATALOG_GROUP_THRESHOLD;
  const groupedItems = useMemo(() => {
    if (!shouldGroup) return [];
    return groupCatalogRows(filteredItems, (item) => item, { mode: groupMode });
  }, [shouldGroup, filteredItems, groupMode]);
  const rowHeaders = useMemo(() => {
    const map = new Map<number, CatalogRowHeader>();
    const applicationsByRow = new Map<number, string>();
    for (const group of groupedItems) {
      for (const item of group.rows) {
        map.set(item.id, group.groupKind);
        if (group.application) applicationsByRow.set(item.id, group.application.id);
      }
    }
    return { kindByRow: map, applicationByRow: applicationsByRow };
  }, [groupedItems]);
  const rowKind = rowHeaders.kindByRow;
  const rowApplication = rowHeaders.applicationByRow;

  const columns = [
    columnHelper.display({
      id: "anchor",
      header: () => "",
      cell: ({ row }) => {
        const item = row.original;
        return (
          <SystemMark
            name={item.system.name}
            code={item.system.code}
            mark={item.system.mark}
            iconAt={item.system.iconAt}
            size={32}
          />
        );
      },
    }),
    columnHelper.display({
      id: "access",
      header: () => t("catalog.colAccess"),
      cell: ({ row }) => {
        const item = row.original;
        const expiring = item.mine && isExpiringSoon(item.mine, Date.now());
        return (
          <div className="cell-cut">
            <CatalogItemSummary
              item={item}
              header={rowKind.get(item.id) ?? "none"}
              groupApplicationId={rowApplication.get(item.id)}
              selectedTags={selectedTags}
              onToggleTag={handleToggleTag}
              badges={
                <>
                  {item.approvalClass === "privileged" ? <Tag>{t("common.privileged")}</Tag> : null}
                  {item.approvalsRequired === 2 ? (
                    <span className="sm mu">{t("catalog.approvalsCount", { count: 2 })}</span>
                  ) : null}
                  {item.mine && item.pendingItemId !== undefined ? (
                    <StatusBadge label={t("status.extensionPending")} shape="clock" />
                  ) : item.mine && expiring && item.mine.expiresAt ? (
                    <StatusBadge
                      label={t("catalog.mine.expires", {
                        date: formatUtcDate(item.mine.expiresAt, locale),
                      })}
                      shape="clock"
                      tone="warn"
                    />
                  ) : item.mine ? (
                    <StatusBadge
                      label={
                        item.mine.expiresAt
                          ? t("catalog.alreadyGrantedUntil", {
                              date: formatUtcDate(item.mine.expiresAt, locale),
                            })
                          : t("common.alreadyGranted")
                      }
                      shape="check"
                    />
                  ) : item.pendingItemId !== undefined ? (
                    item.pendingRequestId !== undefined ? (
                      <Link to="/requests/$id" params={{ id: String(item.pendingRequestId) }}>
                        <StatusBadge label={t("status.pending")} shape="clock" />
                      </Link>
                    ) : (
                      <StatusBadge label={t("status.pending")} shape="clock" />
                    )
                  ) : item.covered ? (
                    <CoverageBadge covered={item.covered} id={`catalog-coverage-${item.id}`} />
                  ) : null}
                </>
              }
            >
              <span className="tbl-meta tbl-meta-med" aria-hidden="true" />
            </CatalogItemSummary>
          </div>
        );
      },
    }),
    columnHelper.display({
      id: "owners",
      header: () => t("catalog.colOwners"),
      cell: ({ row }) => {
        const owners = row.original.owners;
        if (owners.length === 0) {
          return <span className="sm mu">{t("catalog.ownersAdmins")}</span>;
        }
        return (
          <OwnerNames
            owners={owners}
            resourceId={row.original.id}
            viewer={{ me, settings: effectiveSettings }}
          />
        );
      },
    }),
    columnHelper.display({
      id: "duration",
      header: () => t("catalog.colDuration"),
      cell: ({ row }) => <span>{formatDurationCell(row.original)}</span>,
    }),
    actionColumn,
  ];

  const table = useTable({
    features: catalogTableFeatures,
    columns,
    data: filteredItems,
  });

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

  const hasActiveFilters = hasServerFilters || Boolean(search.hideOwned);
  const isCatalogEmpty =
    !catalogQuery.isLoading && !catalogQuery.isError && rawItems.length === 0 && !hasActiveFilters;
  const isFilterEmpty =
    !catalogQuery.isLoading &&
    !catalogQuery.isError &&
    filteredItems.length === 0 &&
    (hasActiveFilters || rawItems.length > 0);

  const resetAllFilters = () => {
    setSearchInput("");
    onUpdateSearch(
      (prev) => ({
        ...prev,
        q: undefined,
        system: undefined,
        tag: undefined,
        applicationId: undefined,
        hideOwned: undefined,
      }),
      { replace: true },
    );
  };

  const totalLoadedCount = summaryCatalog.items.length;
  const systemsCount = systems.length;
  const summaryUnit = selectPlural(totalLoadedCount, locale, {
    one: t("catalog.summaryUnitOne"),
    few: t("catalog.summaryUnitFew"),
    other: t("catalog.summaryUnitOther"),
  });
  const systemsCountText = selectPlural(systemsCount, locale, {
    one: t("catalog.summarySystemsOne", { count: systemsCount }),
    few: t("catalog.summarySystemsFew", { count: systemsCount }),
    other: t("catalog.summarySystemsOther", { count: systemsCount }),
  });

  const systemFilter = systemFilterModel({
    systems,
    applications,
    selection: { system: search.system, applicationId: search.applicationId },
    filterLabel: t("catalog.systemFilterLabel"),
    allLabel: t("catalog.systemFilterAll"),
    t,
  });
  const selectSystem = ({ system, applicationId }: SystemSelection) => {
    onUpdateSearch((prev) => ({ ...prev, system, applicationId }), { replace: true });
  };

  const selectionCount = draft.items.length;
  const sendableCount = catalogReconciledLoaded
    ? draft.items.filter(
        (item) => resolveCartItemStatus(item, catalogItemsById, true).kind === "ok",
      ).length
    : selectionCount;
  const canSeeOtherAccessLabels = Boolean(
    me &&
      effectiveSettings &&
      (effectiveSettings.accessVisibility === "all" ||
        (effectiveSettings.accessVisibility === "owners_admins" &&
          (me.role === "admin" || me.owns.length > 0)) ||
        (effectiveSettings.accessVisibility === "admins" && me.role === "admin")),
  );
  const showLabelsBar = Boolean(
    activeRecipient && (ownServiceIdentityIds.has(activeRecipient.id) || canSeeOtherAccessLabels),
  );

  const isForbidden = catalogQuery.error instanceof ApiError && catalogQuery.error.is("forbidden");

  const hideOwnedText =
    draft.recipientMode === "other" && draft.recipient
      ? t("catalog.hideOwnedOther", { person: draft.recipient.fullName })
      : t("catalog.hideOwnedSelf");
  const setHideOwned = (checked: boolean) => {
    onUpdateSearch((prev) => ({ ...prev, hideOwned: checked ? true : undefined }), {
      replace: true,
    });
  };
  const groupModeOptions: { value: CatalogGroupMode; label: string }[] = [
    { value: "app", label: t("catalog.groupByApp") },
    { value: "system", label: t("catalog.groupBySystem") },
  ];
  const activeFilterCount =
    Number(systemFilter.value !== "") +
    Number(selectedTags.length > 0) +
    Number(Boolean(search.hideOwned));

  const toolsHeader = (
    <>
      <PanelHeader tools>
        <div className="fld c fld-filter tb-q">
          <SearchIcon />
          <input
            type="search"
            value={searchInput}
            aria-label={t("catalog.searchAria")}
            placeholder={t("catalog.searchPlaceholder")}
            onChange={(e) => setSearchInput(e.target.value)}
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

        <CatalogTagFilter
          options={tagsQuery.data?.items}
          selected={selectedTags}
          onToggle={handleToggleTag}
          className="tb-wide"
        />

        {!picker ? (
          <span className="tb-wide" title={hideOwnedText}>
            <Checkbox
              id="catalog-hide-owned"
              label={t("catalog.hideOwnedShort")}
              checked={Boolean(search.hideOwned)}
              onCheckedChange={setHideOwned}
            />
          </span>
        ) : null}

        {hasActiveFilters ? (
          <Button
            variant="tertiary"
            size="sm"
            className="tb-x"
            aria-label={t("common.resetFilters")}
            onClick={resetAllFilters}
          >
            {t("common.reset")}
          </Button>
        ) : null}

        <FiltersButton
          label={t("common.filters")}
          activeCount={activeFilterCount}
          onClick={() => setFiltersOpen(true)}
        />

        <span className="sp" />

        {!picker ? (
          <FilterSelect
            ariaLabel={t("catalog.groupBy")}
            icon={<GroupIcon size={16} />}
            options={groupModeOptions}
            value={groupMode}
            onValueChange={handleGroupModeChange}
            className="tb-wide"
          />
        ) : null}
      </PanelHeader>

      <FiltersDrawer
        open={filtersOpen}
        onOpenChange={setFiltersOpen}
        title={t("common.filters")}
        closeLabel={t("common.close")}
        applyLabel={t("common.showCount", {
          count: formatCountWithMore(filteredItems.length, canLoadMore, t),
        })}
        resetLabel={t("common.resetFilters")}
        onReset={resetAllFilters}
        canReset={hasActiveFilters}
      >
        {systemFilter.shown ? (
          <SystemFilterField
            id="catalog-drawer-system"
            model={systemFilter}
            label={t("catalog.systemFilterLabel")}
            onSelect={selectSystem}
          />
        ) : null}
        <CatalogTagFieldset
          idPrefix="catalog-drawer-tag"
          options={tagsQuery.data?.items}
          selected={selectedTags}
          onToggle={handleToggleTag}
        />
        {!picker ? (
          <>
            <Checkbox
              id="catalog-drawer-hide-owned"
              label={hideOwnedText}
              checked={Boolean(search.hideOwned)}
              onCheckedChange={setHideOwned}
            />
            <div className="col gap-ui-4">
              <span className="lab">{t("catalog.groupBy")}</span>
              <PillGroup
                label={t("catalog.groupBy")}
                options={groupModeOptions}
                value={groupMode}
                onValueChange={handleGroupModeChange}
              />
            </div>
          </>
        ) : null}
      </FiltersDrawer>
    </>
  );

  const renderStatesOr = (content: ReactNode) => {
    if (catalogQuery.isLoading || (catalogQuery.isPlaceholderData && filteredItems.length === 0)) {
      return <SkeletonRows rows={6} />;
    }
    if (isForbidden) {
      return (
        <BlockErrorState
          title={t("state.noAccessTitle")}
          description={getErrorDisplay(catalogQuery.error, locale).description}
        />
      );
    }
    if (catalogQuery.isError && !catalogQuery.data) {
      return (
        <BlockErrorState
          description={getErrorDisplay(catalogQuery.error, locale).description}
          onRetry={() => void catalogQuery.refetch()}
        />
      );
    }
    if (isCatalogEmpty) {
      return (
        <EmptyState
          art="empty"
          title={t("catalog.emptyTitle")}
          description={t("catalog.emptyBody")}
          action={
            !picker && me?.role === "admin" ? (
              <Link to="/catalog" search={{ tab: "manage" }} className="btn s">
                {t("catalog.emptyAdminAction")}
              </Link>
            ) : undefined
          }
        />
      );
    }
    if (isFilterEmpty && search.hideOwned && canLoadMore && !catalogQuery.isFetchNextPageError) {
      return <p>{t("common.searchingMore")}</p>;
    }
    if (isFilterEmpty) {
      return (
        <EmptyState
          art="search"
          title={t("catalog.searchEmptyTitle")}
          description={t("catalog.searchEmptyBody")}
          action={
            <Button variant="secondary" size="sm" onClick={resetAllFilters}>
              {t("common.resetFilters")}
            </Button>
          }
        />
      );
    }
    return content;
  };

  const visibleCount = filteredItems.length;
  const footerCount = canLoadMore
    ? t("catalog.footerMore", { count: formatCountWithMore(visibleCount, canLoadMore, t) })
    : selectPlural(visibleCount, locale, {
        one: t("catalog.footerCountOne", { count: visibleCount }),
        few: t("catalog.footerCountFew", { count: visibleCount }),
        other: t("catalog.footerCountOther", { count: visibleCount }),
      });
  const footerNode =
    rawItems.length > 0 || canLoadMore ? (
      <PanelFooter
        count={footerCount}
        note={
          catalogQuery.isFetchNextPageError ? (
            <span className="err-tx">
              {getErrorDisplay(catalogQuery.error, locale).description}
            </span>
          ) : search.hideOwned && canLoadMore ? (
            t("common.searchingMore")
          ) : undefined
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
    ) : null;

  if (picker) {
    return (
      <div className="col">
        {toolsHeader}
        {catalogQuery.isFetching && !catalogQuery.isLoading ? (
          <div className="h-1 w-full bg-sunken" aria-hidden="true">
            <div className="h-full w-1/3 bg-accent" />
          </div>
        ) : null}
        <PanelBody>
          {renderStatesOr(
            <div className="col">
              {filteredItems.map((item) => {
                const inPicker = picker.selectedIds.has(item.id);
                const role = item.nameParts?.role;
                const locationText = formatCatalogLocation(item.location, t);
                const pickerSubtitle = `${item.system.name} · ${locationText ?? item.code}`;
                const pickerTitle =
                  locationText && item.code !== locationText
                    ? `${pickerSubtitle} · ${item.code}`
                    : pickerSubtitle;
                return (
                  <div key={item.id} className="li flex-wrap">
                    <SystemMark
                      name={item.system.name}
                      code={item.system.code}
                      mark={item.system.mark}
                      iconAt={item.system.iconAt}
                      size={32}
                    />
                    <div className="col min-w-0 flex-1 gap-ui-4">
                      <div className="row flex-wrap gap-2">
                        <span className="b cut" title={item.name}>
                          {item.name}
                        </span>
                        {role ? (
                          <Tag>
                            <span className="mono" title={role}>
                              {role}
                            </span>
                          </Tag>
                        ) : null}
                        {item.approvalClass === "privileged" ? (
                          <Tag>{t("common.privileged")}</Tag>
                        ) : null}
                      </div>
                      <span className="sm mu mono cut" title={pickerTitle}>
                        {pickerSubtitle}
                      </span>
                      <span className="sm mu">
                        {formatDurationCell(item)}
                        {item.approvalsRequired === 2
                          ? ` · ${t("catalog.approvalsCount", { count: 2 })}`
                          : ""}
                      </span>
                    </div>
                    {inPicker ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="catalog-cart-btn"
                        aria-label={t("catalog.removeFromRequestAria", { resource: item.name })}
                        onClick={() => picker.onToggleItem(item)}
                      >
                        {t("catalog.inRequestBtn")} <XIcon />
                      </Button>
                    ) : (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="catalog-cart-btn"
                        aria-label={t("catalog.addToRequestAria", { resource: item.name })}
                        onClick={() => picker.onToggleItem(item)}
                      >
                        {t("catalog.addBtn")}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>,
          )}
        </PanelBody>
        {footerNode}
      </div>
    );
  }

  const catalogColLabels: Record<string, string | undefined> = {
    owners: t("catalog.colOwners"),
    duration: t("catalog.colDuration"),
  };

  return (
    <div className="stack">
      <PageHead
        title={t("catalog.title")}
        lead={t("catalog.lead")}
        tabs={tabs}
        summary={
          summaryCatalog.query.isLoading
            ? { state: "loading", label: t("catalog.title") }
            : summaryCatalog.query.isError || totalLoadedCount === 0
              ? { state: "unavailable", label: t("catalog.title") }
              : {
                  state: "ready",
                  label: t("catalog.title"),
                  figure: formatCountWithMore(totalLoadedCount, summaryCatalog.canLoadMore, t),
                  unit: summaryUnit,
                  note: systemsCount > 0 && (
                    <div className="row gap-ui-8">
                      <div className="row shrink-0 gap-ui-4">
                        {systems.slice(0, 5).map((sys) => (
                          <SystemMark
                            key={sys.code}
                            name={sys.name}
                            code={sys.code}
                            mark={sys.mark}
                            iconAt={sys.iconAt}
                            size={24}
                          />
                        ))}
                      </div>
                      <span className="truncate" title={systemsCountText}>
                        {systemsCountText}
                      </span>
                    </div>
                  ),
                }
        }
        actions={
          <Button
            variant="secondary"
            size="sm"
            className="catalog-cart-btn"
            onClick={() =>
              onUpdateSearch((prev) => ({
                ...prev,
                panel: prev.panel === "cart" ? undefined : "cart",
              }))
            }
          >
            {selectionCount > 0
              ? t("catalog.openCart", { count: selectionCount })
              : t("catalog.openCartEmpty")}
          </Button>
        }
      />

      {catalogQuery.isError && catalogQuery.data ? (
        <LostConnectionBanner
          lastDataAt={catalogQuery.dataUpdatedAt}
          onRetry={() =>
            void (catalogQuery.isFetchNextPageError
              ? catalogQuery.fetchNextPage()
              : catalogQuery.refetch())
          }
        />
      ) : null}

      {!picker ? (
        <CatalogBundlesSection
          query={search.q}
          activeRecipientId={activeRecipientId}
          onRequestBundle={setRequestingBundle}
        />
      ) : null}

      <Panel>
        {showLabelsBar && draft.recipient ? (
          <div className="panel-h bg-sunken">
            <span className="sm">
              {t("catalog.labelsForBar", { person: draft.recipient.fullName })}
            </span>
            <span className="sp" />
            <Button variant="tertiary" size="sm" onClick={() => handleChangeRecipientMode("me")}>
              {t("common.reset")}
            </Button>
          </div>
        ) : null}

        {toolsHeader}

        {catalogQuery.isFetching && !catalogQuery.isLoading ? (
          <div className="h-1 w-full bg-sunken" aria-hidden="true">
            <div className="h-full w-1/3 bg-accent" />
          </div>
        ) : null}

        <PanelBody>
          {renderStatesOr(
            <div className="tbl-scroll">
              <table className="tbl r2">
                <thead>
                  {table.getHeaderGroups().map((headerGroup) => (
                    <tr key={headerGroup.id}>
                      {headerGroup.headers.map((header) => (
                        <th key={header.id} className={getCatalogColClass(header.column.id)}>
                          {header.isPlaceholder ? null : <table.FlexRender header={header} />}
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
                                  className={getCatalogCellClass(cell.column.id)}
                                  data-label={catalogColLabels[cell.column.id]}
                                >
                                  <table.FlexRender cell={cell} />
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
                              className={getCatalogCellClass(cell.column.id)}
                              data-label={catalogColLabels[cell.column.id]}
                            >
                              <table.FlexRender cell={cell} />
                            </td>
                          ))}
                        </tr>
                      ))}
                </tbody>
              </table>
            </div>,
          )}
        </PanelBody>

        {footerNode}
      </Panel>

      {selectionCount > 0 ? (
        <section
          className="over bar m-bar flex flex-wrap"
          aria-label={t("catalog.selection.barAria")}
          hidden={search.panel === "cart"}
        >
          <div className="col flex-1 app-mobile:basis-full app-mobile:flex-row app-mobile:flex-wrap app-mobile:items-baseline app-mobile:gap-x-ui-8">
            <span className="b" aria-live="polite">
              {t("catalog.selection.count", { count: selectionCount })}
            </span>
            <span className="sm mu">
              {activeRecipient
                ? t("catalog.selection.forPerson", { person: activeRecipient.fullName })
                : t("catalog.selection.forMe")}
            </span>
            {sendableCount < selectionCount ? (
              <span className="sm mu">
                {t("cart.summaryWillSend", { sendable: sendableCount, total: selectionCount })}
              </span>
            ) : null}
          </div>
          <div className="acts items-center app-mobile:basis-full">
            <Button
              variant="tertiary"
              size="md"
              className="app-mobile:px-ui-8"
              onClick={() => updateDraft((prev) => ({ ...prev, items: [] }))}
            >
              {t("common.clearSelection")}
            </Button>
            <Button
              variant="primary"
              size="lg"
              className="app-mobile:px-ui-16"
              onClick={() => onUpdateSearch((prev) => ({ ...prev, panel: "cart" }))}
            >
              {t("catalog.selection.proceed")}
            </Button>
          </div>
        </section>
      ) : null}

      {me ? (
        <CartPanel
          open={search.panel === "cart"}
          onClose={() => onUpdateSearch((prev) => ({ ...prev, panel: undefined }))}
          currentUser={me.person}
          isAdmin={me.role === "admin"}
          requestForOthersAllowed={requestForOthers}
          requestForOthersClosed={effectiveSettings?.requestForOthers === true && !requestForOthers}
          ownServiceIdentities={myActiveServiceIdentities}
          recipientResetNotice={recipientResetNotice}
          draft={draft}
          requestAgainPending={requestAgainPending}
          catalogItemsById={catalogItemsById}
          catalogLoaded={catalogReconciledLoaded && !requestAgainPending}
          catalogError={requestAgainRecipientError || catalogError}
          onRetryCatalog={() => {
            if (requestAgainRecipientError) {
              void requestAgainRecipientQuery?.refetch();
            } else {
              void retryCatalog();
            }
          }}
          onChangeRecipientMode={handleChangeRecipientMode}
          onSelectRecipient={handleSelectRecipient}
          onClearRecipient={handleClearRecipient}
          onRemoveItem={handleRemoveFromCart}
          onProceed={() => {
            if (activeRecipientName && onNavigateStep2) {
              onNavigateStep2();
            }
          }}
        />
      ) : null}

      {!picker && me ? (
        <BundleRequestDialog
          bundle={requestingBundle}
          currentUser={me.person}
          isAdmin={me.role === "admin"}
          requestForOthers={requestForOthers}
          effectiveSettings={effectiveSettings}
          initialRecipient={activeRecipient}
          onClose={() => setRequestingBundle(null)}
        />
      ) : null}
    </div>
  );
}
